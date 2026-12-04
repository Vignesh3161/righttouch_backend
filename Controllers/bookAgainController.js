import mongoose from "mongoose";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Service from "../Schemas/Service.js";
import { resolveUserLocation } from "../Utils/resolveUserLocation.js";
import { resolveCommissionSnapshot } from "../Utils/commission.js";
import { paiseToRupees, toPaise, isPayableTotalPaise } from "../Utils/money.js";
import { failLegacy } from "../Utils/apiResponse.js";
import { matchAndBroadcastBooking } from "../Utils/technicianMatching.js";
import { toBookingCreatedDTO } from "../Utils/socketDTO.js";
import {
  resolveScheduleInput,
  resolveServiceZoneAvailability,
  buildServiceBookingDoc,
  broadcastCreatedBooking,
  resolveBookingIdempotencyKey,
  findBookingByIdempotencyKey,
  findBookingByIdempotencyKeyWithRetry,
  isDuplicateKeyError,
} from "../Utils/bookingService.js";
import { validateScheduledAtUtc } from "../Utils/slots.js";
import { refreshSlotConfigIfStale } from "../Utils/slotConfig.js";
import { getGstConfig, refreshGstConfigIfStale } from "../Utils/gstConfig.js";
import { getScheduledPoolConfig } from "../Utils/scheduledPoolConfig.js";
import { prepareScheduledBooking } from "../Services/slotCapacityService.js";
import {
  checkInstantAvailability,
  buildInstantUnavailableResponse,
} from "../Services/instantAvailabilityService.js";
import { assertCustomerCanBook } from "../Services/strikeService.js";

const toFiniteNumber = (val) => {
  if (val === null || val === undefined || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
};

const sendRebookReplay = (res, booking, previousBooking, latestBaseAmount) =>
  res.status(200).json({
    success: true,
    message: "Booking already recreated",
    result: {
      newBooking: booking,
      previousBookingId: previousBooking._id,
      broadcastCount: 0,
      addressLabel: booking?.addressSnapshot?.label ?? null,
      deduped: true,
      pricingSummary: {
        originalBaseAmount: previousBooking.baseAmount,
        newBaseAmount: latestBaseAmount,
        priceChanged: previousBooking.baseAmount !== latestBaseAmount,
      },
    },
  });

/**
 * @route   GET /api/user/booking/completed-services
 * @desc    Get all previously completed & paid services for customer, with optional grouping
 * @access  Private (Customer only)
 */
export const getCompletedServices = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({
        success: false,
        message: "Customer access only",
        result: {},
      });
    }

    if (!req.user.userId || !mongoose.Types.ObjectId.isValid(req.user.userId)) {
      return res.status(401).json({
        success: false,
        message: "Invalid token user",
        result: {},
      });
    }

    const customerId = new mongoose.Types.ObjectId(req.user.userId);

    // Query parameters
    const groupBy = (req.query.groupBy || "service").toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const matchQuery = {
      customerId: customerId,
      status: "completed",
      paymentStatus: "paid",
    };

    if (groupBy === "service" || groupBy === "true") {
      // 📊 Grouped Aggregation Pipeline: Group repeated bookings by serviceId
      const aggregationPipeline = [
        { $match: matchQuery },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$serviceId",
            totalBookingsCount: { $sum: 1 },
            lastBookedAt: { $first: "$createdAt" },
            lastBookingId: { $first: "$_id" },
            lastBaseAmount: { $first: "$baseAmount" },
            lastAddressSnapshot: { $first: "$addressSnapshot" },
            lastBookingType: { $first: "$bookingType" },
          },
        },
        {
          $lookup: {
            from: "services",
            localField: "_id",
            foreignField: "_id",
            as: "serviceDetails",
          },
        },
        { $unwind: { path: "$serviceDetails", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "categories",
            localField: "serviceDetails.categoryId",
            foreignField: "_id",
            as: "categoryDetails",
          },
        },
        { $unwind: { path: "$categoryDetails", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            serviceId: "$_id",
            serviceName: { $ifNull: ["$serviceDetails.serviceName", "Unknown Service"] },
            serviceImages: { $ifNull: ["$serviceDetails.serviceImages", []] },
            serviceType: { $ifNull: ["$serviceDetails.serviceType", "Repair"] },
            description: { $ifNull: ["$serviceDetails.description", ""] },
            currentPrice: {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$serviceDetails.discountedPrice", null] },
                    { $gt: ["$serviceDetails.discountedPrice", 0] },
                  ],
                },
                then: "$serviceDetails.discountedPrice",
                else: { $ifNull: ["$serviceDetails.serviceCost", "$lastBaseAmount"] },
              },
            },
            originalPrice: { $ifNull: ["$serviceDetails.serviceCost", 0] },
            discountPercentage: { $ifNull: ["$serviceDetails.serviceDiscountPercentage", 0] },
            isAvailable: { $ifNull: ["$serviceDetails.isActive", false] },
            category: {
              categoryId: "$categoryDetails._id",
              categoryName: "$categoryDetails.categoryName",
              categoryImage: "$categoryDetails.image",
            },
            totalBookingsCount: 1,
            lastBookedAt: 1,
            lastBookingId: 1,
            lastBaseAmount: 1,
            lastAddressSnapshot: 1,
            lastBookingType: 1,
          },
        },
        { $sort: { lastBookedAt: -1 } },
        {
          $facet: {
            metadata: [{ $count: "total" }],
            data: [{ $skip: skip }, { $limit: limit }],
          },
        },
      ];

      const aggregationResult = await ServiceBooking.aggregate(aggregationPipeline);
      const metadata = aggregationResult[0]?.metadata[0] || { total: 0 };
      const servicesData = aggregationResult[0]?.data || [];

      return res.status(200).json({
        success: true,
        message: "Completed services retrieved successfully",
        result: {
          grouped: true,
          totalUniqueServices: metadata.total,
          page,
          limit,
          totalPages: Math.ceil(metadata.total / limit) || 1,
          services: servicesData,
        },
      });
    } else {
      // 📋 Non-grouped option: List individual past completed bookings with live service details
      const totalBookings = await ServiceBooking.countDocuments(matchQuery);
      const bookings = await ServiceBooking.find(matchQuery)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate({
          path: "serviceId",
          select: "serviceName serviceImages serviceCost discountedPrice serviceDiscountPercentage isActive categoryId",
          populate: { path: "categoryId", select: "categoryName image" },
        })
        .lean();

      const formattedBookings = bookings.map((b) => {
        const service = b.serviceId || {};
        const currentPrice =
          service.discountedPrice && service.discountedPrice > 0
            ? service.discountedPrice
            : service.serviceCost || b.baseAmount;

        return {
          bookingId: b._id,
          serviceId: service._id || b.serviceId,
          serviceName: service.serviceName || "Unknown Service",
          serviceImages: service.serviceImages || [],
          currentPrice,
          previousPrice: b.baseAmount,
          isAvailable: service.isActive ?? false,
          category: service.categoryId
            ? {
                categoryId: service.categoryId._id,
                categoryName: service.categoryId.categoryName,
                categoryImage: service.categoryId.image,
              }
            : null,
          bookedAt: b.createdAt,
          bookingType: b.bookingType,
          addressSnapshot: b.addressSnapshot,
        };
      });

      return res.status(200).json({
        success: true,
        message: "Completed bookings retrieved successfully",
        result: {
          grouped: false,
          totalBookings,
          page,
          limit,
          totalPages: Math.ceil(totalBookings / limit) || 1,
          bookings: formattedBookings,
        },
      });
    }
  } catch (error) {
    console.error("❌ getCompletedServices Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to retrieve completed services",
      result: { error: error.message },
    });
  }
};

/**
 * @route   POST /api/user/booking/book-again
 * @desc    Recreate a booking from a previous completed booking with latest pricing & availability
 * @access  Private (Customer only)
 */
export const rebookService = async (req, res) => {
  try {
    await refreshSlotConfigIfStale();

    // 🔒 Security Check 1: Role Verification
    if (req.user?.role !== "Customer") {
      return res.status(403).json({
        success: false,
        message: "Customer access only",
        result: {},
      });
    }

    if (!req.user.userId || !mongoose.Types.ObjectId.isValid(req.user.userId)) {
      return res.status(401).json({
        success: false,
        message: "Invalid token user",
        result: {},
      });
    }

    const customerId = req.user.userId;
    await assertCustomerCanBook(customerId);
    // Accept the canonical field plus the ids the history endpoints actually
    // return (grouped → lastBookingId, list → bookingId). Endpoint and success
    // response are unchanged; this only tolerates the client's field name.
    const rawPreviousBookingId =
      req.body?.previousBookingId ??
      req.body?.bookingId ??
      req.body?.lastBookingId ??
      req.body?.previousBooking ??
      req.body?.id;
    const previousBookingId =
      typeof rawPreviousBookingId === "string" ? rawPreviousBookingId.trim() : rawPreviousBookingId;

    // 🔒 Input Validation
    if (!previousBookingId || !mongoose.Types.ObjectId.isValid(previousBookingId)) {
      return res.status(400).json({
        success: false,
        message: "Valid previousBookingId is required",
        result: {},
      });
    }

    // 🔒 Security Check 2: Fetch & verify ownership of previous booking
    const previousBooking = await ServiceBooking.findById(previousBookingId);

    if (!previousBooking) {
      return res.status(404).json({
        success: false,
        message: "Previous booking record not found",
        result: {},
      });
    }

    if (previousBooking.customerId.toString() !== customerId.toString()) {
      return res.status(403).json({
        success: false,
        message: "Access denied: You can only rebook from your own previous bookings",
        result: {},
      });
    }

    if (previousBooking.status !== "completed" || previousBooking.paymentStatus !== "paid") {
      return res.status(400).json({
        success: false,
        message: "Only completed and paid bookings can be rebooked",
        result: {
          status: previousBooking.status,
          paymentStatus: previousBooking.paymentStatus,
        },
      });
    }

    // 🔍 Revalidate Service & Live Pricing
    const service = await Service.findById(previousBooking.serviceId);
    if (!service || !service.isActive) {
      return res.status(400).json({
        success: false,
        message: "This service is currently unavailable or inactive for rebooking",
        result: {},
      });
    }

    // Calculate Latest Price & Commission Structure
    const { resolveServiceSellingPricePaise, resolveServiceSellingPriceRupees } = await import("../Utils/priceBreakdown.js");
    const unitPricePaise = resolveServiceSellingPricePaise(service);
    const mrpPaise = Math.max(0, Math.round((Number(service.serviceCost) || 0) * 100));
    const discountPaise = Math.max(mrpPaise - unitPricePaise, 0);
    const latestBaseAmount = resolveServiceSellingPriceRupees(service);

    if (typeof latestBaseAmount !== "number" || Number.isNaN(latestBaseAmount) || latestBaseAmount < 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid live service price",
        result: {},
      });
    }

    // 💰 SERVER-SIDE SPLIT — commission on service amount only; GST separate;
    // tip (optional) passes through 100% to the technician.
    await refreshGstConfigIfStale();
    const gstConfig = getGstConfig();
    const gstPercentage = gstConfig.gstPercentage;
    const snapshot = await resolveCommissionSnapshot({
      booking: {
        servicePricePaise: unitPricePaise,
        mrpAmountPaise: mrpPaise,
        discountAmountPaise: discountPaise,
        itemType: "service",
      },
      service,
      tipAmountRupees: toFiniteNumber(req.body?.tipAmount) || 0,
      gstPercentage,
      gstConfig,
    });
    const commissionPct = snapshot.commissionPercentage;
    const commissionAmt = paiseToRupees(snapshot.commissionAmountPaise);
    const techAmt = paiseToRupees(snapshot.technicianAmountPaise);

    // ⏰ Determine Booking Type & Schedule Timing (timezone-safe, shared utility)
    const bookingTypeInput = req.body?.bookingType || previousBooking.bookingType;
    const isScheduled = bookingTypeInput === "scheduled" || bookingTypeInput === "schedule";

    let schedule;
    if (isScheduled) {
      const { scheduledDate, scheduledTime, scheduledAt } = req.body;

      if (scheduledDate && scheduledTime) {
        schedule = resolveScheduleInput({ bookingType: "scheduled", scheduledDate, scheduledTime });
      } else if (scheduledAt) {
        const check = validateScheduledAtUtc(new Date(scheduledAt));
        schedule = check.valid
          ? {
              bookingType: "schedule",
              scheduledAt: check.scheduledAt,
              timezone: check.timezone,
              scheduledDateLocal: check.scheduledDateLocal,
              scheduledTimeLocal: check.scheduledTimeLocal,
            }
          : { bookingType: "schedule", error: check.error };
      } else {
        return res.status(400).json({
          success: false,
          message: "scheduledDate (YYYY-MM-DD) and scheduledTime (HH:MM) are required for scheduled rebooking",
          result: {},
        });
      }

      if (schedule.error) {
        return res.status(400).json({
          success: false,
          message: schedule.error,
          result: {},
        });
      }
    } else {
      schedule = { bookingType: "instant", scheduledAt: null, timezone: null, scheduledDateLocal: null, scheduledTimeLocal: null };
    }

    // 📍 Location Resolution (Use body overrides if provided, else fallback to previous booking address)
    const overrideAddressId = typeof req.body?.addressId === "string" ? req.body.addressId.trim() : req.body?.addressId;
    const overrideLat = req.body?.latitude !== undefined ? toFiniteNumber(req.body.latitude) : toFiniteNumber(req.body?.location?.latitude);
    const overrideLng = req.body?.longitude !== undefined ? toFiniteNumber(req.body.longitude) : toFiniteNumber(req.body?.location?.longitude);

    let resolvedLocation;

    if (overrideAddressId || (overrideLat !== null && overrideLng !== null)) {
      resolvedLocation = await resolveUserLocation({
        locationType: req.body.locationType || (overrideAddressId ? "ADDRESS" : "GPS"),
        addressId: overrideAddressId,
        latitude: overrideLat,
        longitude: overrideLng,
        userId: customerId,
      });
    } else if (previousBooking.addressId) {
      resolvedLocation = await resolveUserLocation({
        locationType: "ADDRESS",
        addressId: previousBooking.addressId.toString(),
        userId: customerId,
      });
    } else if (previousBooking.addressSnapshot?.latitude && previousBooking.addressSnapshot?.longitude) {
      resolvedLocation = await resolveUserLocation({
        locationType: "GPS",
        latitude: previousBooking.addressSnapshot.latitude,
        longitude: previousBooking.addressSnapshot.longitude,
        userId: customerId,
      });
    } else {
      return res.status(400).json({
        success: false,
        message: "No valid address or location coordinates found for rebooking",
        result: {},
      });
    }

    if (!resolvedLocation?.success) {
      return res.status(resolvedLocation?.statusCode || 400).json({
        success: false,
        message: resolvedLocation?.message || "Location resolution failed",
        result: {},
      });
    }

    // 🏷 Address label — saved addresses carry their own label (home/work/
    // other) as source of truth; for GPS/pinned locations the client may pass
    // `addressLabel` (e.g. "home"). Invalid values are ignored, never a 400,
    // so existing clients are unaffected. Legacy "office" is normalized to "work".
    let rawLabel = typeof req.body?.addressLabel === "string" ? req.body.addressLabel.trim().toLowerCase() : null;
    if (rawLabel === "office") rawLabel = "work";
    const validLabels = new Set(["home", "work", "other", "address", "current_location"]);
    if (rawLabel && validLabels.has(rawLabel) && !resolvedLocation.addressId) {
      resolvedLocation.addressSnapshot = {
        ...(resolvedLocation.addressSnapshot || {}),
        label: rawLabel,
      };
    }

    // 🏘 ZONE AVAILABILITY — zone-restricted services need an active mapping
    const zoneCheck = await resolveServiceZoneAvailability({
      service,
      latitude: resolvedLocation.latitude,
      longitude: resolvedLocation.longitude,
    });
    if (!zoneCheck.ok) {
      return res.status(400).json({
        success: false,
        message: zoneCheck.error,
        code: zoneCheck.code || "SERVICE_NOT_AVAILABLE",
        result: { reason: zoneCheck.reason },
      });
    }

    // ⚡ Instant re-book needs live supply before creating a new booking.
    if (schedule.bookingType !== "schedule") {
      const instantAvailability = await checkInstantAvailability({
        serviceId: service._id,
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
        cityZoneId: zoneCheck.zoneId,
      });
      if (!instantAvailability.available) {
        const unavailable = buildInstantUnavailableResponse({
          serviceId: service._id,
          serviceName: service.serviceName,
          availability: instantAvailability,
        });
        return res.status(409).json({
          success: false,
          message: unavailable.message,
          code: unavailable.code,
          result: unavailable.result,
        });
      }
    }

    const radiusInput = toFiniteNumber(req.body?.radius) ?? previousBooking.radius ?? 500;
    const faultProblemInput = typeof req.body?.faultProblem === "string" ? req.body.faultProblem.trim() : previousBooking.faultProblem || null;

    // 🆕 Build brand-new booking via the SHARED creation pipeline
    // (immutable snapshot, server-side pricing, outbox row, canonical statuses).
    // Pass the live discounted base so the stored booking matches the price
    // shown in history/pricingSummary (builder defaults to serviceCost).
    const doc = await buildServiceBookingDoc({
      service,
      resolvedLocation,
      schedule,
      tipAmountRupees: toFiniteNumber(req.body?.tipAmount) || 0,
      gstPercentage,
      gstConfig,
      customerId,
      faultProblem: faultProblemInput,
      cityZoneId: zoneCheck.zoneId,
      districtId: zoneCheck.districtId,
      baseAmountOverride: latestBaseAmount,
      scheduledPoolConfig: schedule.bookingType === "schedule"
        ? await getScheduledPoolConfig()
        : null,
    });
    doc.radius = radiusInput;

    // 💸 Fail fast: online payments require a total of ₹0 (free) or at least ₹1.
    const docTotalPaise = toPaise(doc.financialSnapshot?.totalAmountPaise);
    if (!isPayableTotalPaise(docTotalPaise)) {
      return res.status(400).json({
        success: false,
        message: `Minimum payable amount is ₹1 (booking total is ₹${(docTotalPaise / 100).toFixed(2)})`,
        result: {},
      });
    }

    const idempotencyKey = resolveBookingIdempotencyKey({
      req,
      scope: "booking-rebook",
      customerId: String(customerId),
      fingerprint: {
        previousBookingId: String(previousBookingId),
        serviceId: String(service._id),
        bookingType: schedule.bookingType,
        scheduledAt: schedule.scheduledAt ? schedule.scheduledAt.toISOString() : null,
        addressId: resolvedLocation.addressId ? String(resolvedLocation.addressId) : null,
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
        faultProblem: faultProblemInput || null,
        tipAmount: toFiniteNumber(req.body?.tipAmount) || 0,
        radius: radiusInput,
      },
    });
    if (idempotencyKey) {
      const existing = await findBookingByIdempotencyKey(idempotencyKey);
      if (existing) {
        return sendRebookReplay(res, existing, previousBooking, latestBaseAmount);
      }
      doc.idempotencyKey = idempotencyKey;
    }

    const session = await mongoose.startSession();
    let newBooking;
    let preparedBooking = null;
    try {
      session.startTransaction();
      preparedBooking = await prepareScheduledBooking({
        doc,
        session,
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
      });
      newBooking = preparedBooking.booking;
      await session.commitTransaction();
    } catch (txError) {
      await session.abortTransaction();
      if (preparedBooking?.releaseCapacity) {
        await preparedBooking.releaseCapacity().catch(() => {});
      }
      const txMessage = String(txError?.message || "");
      const retryableConflict =
        txError?.code === 112 ||
        txError?.errorLabels?.includes("TransientTransactionError") ||
        /WriteConflict|TransientTransactionError/i.test(txMessage);
      if (idempotencyKey && (isDuplicateKeyError(txError) || retryableConflict)) {
        const existing = await findBookingByIdempotencyKeyWithRetry(idempotencyKey);
        if (existing) {
          return sendRebookReplay(res, existing, previousBooking, latestBaseAmount);
        }
        if (retryableConflict) {
          // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
          return failLegacy(
            res,
            409,
            "Booking creation is already in progress. Please retry.",
            { reason: "duplicate_booking_request" },
            { reason: "duplicate_booking_request" }
          );
        }
      }
      throw txError;
    } finally {
      session.endSession();
    }

    // 🚀 Socket.IO Emission — room-scoped DTO ONLY (Socket Analysis B1.1).
    if (req.io) {
      req.io.to("admin_dashboard").emit("new_booking", toBookingCreatedDTO(newBooking));
    }

    // 🚀 Technician Broadcast Trigger (only after commit; outbox retries)
    const broadcastResult = await broadcastCreatedBooking(newBooking._id, req.io);

    const message = isScheduled
      ? `Rebooked successfully! Scheduled for ${schedule.scheduledAt.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true })}`
      : (broadcastResult.count > 0 ? "Booking recreated & broadcasted to nearby technicians" : "Booking recreated (no technicians available in range)");

    return res.status(201).json({
      success: true,
      message,
      result: {
        newBooking,
        previousBookingId,
        broadcastCount: broadcastResult.count ?? 0,
        addressLabel: newBooking?.addressSnapshot?.label ?? null,
        pricingSummary: {
          originalBaseAmount: previousBooking.baseAmount,
          newBaseAmount: latestBaseAmount,
          priceChanged: previousBooking.baseAmount !== latestBaseAmount,
        },
      },
    });
  } catch (error) {
    console.error("❌ rebookService Error:", error);
    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to rebook service",
      result: { error: error.message },
    });
  }
};
