import ServiceBooking from "../Schemas/ServiceBooking.js";
import User from "../Schemas/User.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import SlotHold from "../Schemas/SlotHold.js";
import Service from "../Schemas/Service.js";
import Address from "../Schemas/Address.js";
import mongoose from "mongoose";
import { broadcastJobToTechnicians } from "../Utils/sendNotification.js";
import { notifyCustomerJobAccepted, emitJobsChanged } from "../Utils/sendNotification.js";
import { broadcastPendingJobsToTechnician, findEligibleTechniciansForService, loadCommittedQueues, evaluateJobFeasibility } from "../Utils/technicianMatching.js";
import { findNearbyTechnicians } from "../Utils/findNearbyTechnicians.js";
import { settleBookingEarningsIfEligible } from "../Utils/settlement.js";
import { matchAndBroadcastBooking } from "../Utils/technicianMatching.js";
import { resolveUserLocation } from "../Utils/resolveUserLocation.js";
import { resolveZoneFromCoordinates } from "../Utils/resolveZoneFromCoordinates.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import BookingOutbox from "../Schemas/BookingOutbox.js";
import DispatchOutbox from "../Schemas/DispatchOutbox.js";
import { checkTechnicianActivation } from "../Utils/technicianActivation.js";
import { canTransition, normalizeBookingStatus } from "../Utils/bookingStatus.js";
import { resolveCommissionSnapshot } from "../Utils/commission.js";
import { paiseToRupees, percentageOf, rupeesToPaise, splitInclusiveGst, toPaise, isPayableTotalPaise } from "../Utils/money.js";
import { computeCancellationQuote } from "../Utils/cancellationPolicy.js";
import { settleCancellationPayment } from "../Utils/cancellationSettlement.js";
import { failLegacy } from "../Utils/apiResponse.js";
import { toBookingCreatedDTO, toBookingCancelledDTO } from "../Utils/socketDTO.js";
import { buildJobScheduleFields } from "../Utils/jobPayload.js";
import { coerceTipAmountPaise } from "../Utils/tip.js";
import { assertCustomerCanBook } from "../Services/strikeService.js";
import { notifyCustomerOfRebroadcast } from "../Utils/sendReminder.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import {
  emitBookingStatusToCustomer,
  haversineKm,
  estimateEtaMinutes,
  bookingStatusLabel,
} from "../Utils/customerRealtime.js";
import { computeBookingSlaState, buildSlaMongoClauses } from "../Utils/bookingSla.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";
import { parseObjectIdParam } from "../Utils/safeQuery.js";
import {
  resolveScheduleInput,
  resolveServiceZoneAvailability,
  buildServiceBookingDoc,
  createBookingAndOutbox,
  broadcastCreatedBooking,
  computeAutoCancelAt,
  resolveBookingIdempotencyKey,
  findBookingByIdempotencyKey,
  findBookingByIdempotencyKeyWithRetry,
  isDuplicateKeyError,
} from "../Utils/bookingService.js";
import { writeAuditLog } from "../Utils/audit.js";
import {
  BUSINESS_TIMEZONE,
  getBookingSchedulePayload,
  getScheduleDaysCount,
  getSlotForTime,
  startOfBusinessDayUtc,
} from "../Utils/slots.js";
import { notify } from "../Services/notificationService.js";
import { refreshSlotConfigIfStale } from "../Utils/slotConfig.js";
import { getGstConfig, refreshGstConfigIfStale } from "../Utils/gstConfig.js";
import { getScheduledPoolConfig, buildScheduledPoolState } from "../Utils/scheduledPoolConfig.js";
import { buildPriceBreakdownFromSnapshot, resolveServiceSellingPricePaise } from "../Utils/priceBreakdown.js";
import { buildScheduledJobCalendar, resolveCalendarRange } from "../Utils/jobScheduleView.js";
import {
  computeDispatchEligibleAt,
  RESCHEDULE_CUTOFF_MINUTES,
  SCHEDULED_REDISPATCH_WINDOW_MINUTES,
  INSTANT_REDISPATCH_WINDOW_MINUTES,
  ARRIVAL_GEOFENCE_ENFORCED,
  ARRIVAL_GEOFENCE_METERS,
  ARRIVAL_GPS_MAX_AGE_SECONDS,
  MAX_RESCHEDULES_PER_BOOKING,
} from "../Utils/schedulingConfig.js";
import { checkTechnicianEligibility, getTechnicianOrigin } from "../Services/technicianEligibilityService.js";
import { getSlotAvailability, assertServiceFitsSlot } from "../Services/slotAvailabilityService.js";
import { checkInstantAvailability } from "../Services/instantAvailabilityService.js";
import {
  prepareScheduledBooking,
  releaseScheduledSlot,
  acquireSlotCapacity,
  releaseSlotCapacity,
  getActiveHoldForBooking,
  revertConfirmedCapacityToHeld,
} from "../Services/slotCapacityService.js";
import { containsRegex } from "../Utils/safeQuery.js";
import { getReacceptPenaltyPercent } from "./adminSettingsController.js";
import {
  requestCompletionOtp as requestCompletionOtpService,
  resendCompletionOtp as resendCompletionOtpService,
  verifyCompletionOtp as verifyCompletionOtpService,
  getCompletionStatus as getCompletionStatusService,
  completionAccessError,
} from "../Services/completionVerificationService.js";
import { closeActiveChallengesForBooking } from "../Utils/completionOtp.js";
import { evaluateReacceptEligibility } from "../Utils/bookingReaccept.js";
import { haversineMeters } from "../Utils/feasibility.js";
import { getCallLogForNoShow } from "../Services/callLogService.js";
import { computeTechnicianCancelPenalty } from "../Services/technicianCancelPenaltyPolicy.js";
import {
  CUSTOMER_NO_SHOW_WAIT_MINUTES,
  CUSTOMER_NO_SHOW_RESPONSE_MINUTES,
  CUSTOMER_NO_SHOW_GEOFENCE_METERS,
  CUSTOMER_NO_SHOW_COMPENSATION_ENABLED,
  CUSTOMER_NO_SHOW_COMPENSATION_PERCENT,
  CUSTOMER_NO_SHOW_MIN_COMPENSATION_PAISE,
} from "../Utils/schedulingConfig.js";

const DISPATCH_LOCK_MS = 10000;

const REACCEPT_REJECT_MESSAGES = {
  not_cancelled: "Only cancelled jobs can be re-accepted",
  not_technician_cancelled: "Only jobs cancelled by you can be re-accepted",
  reaccept_disabled: "This cancellation is not eligible for re-acceptance",
  reaccept_window_expired: "The re-accept window has expired",
  scheduled_time_passed: "This scheduled slot has already passed",
  missing_cancellation_time: "The cancellation time is unavailable",
  missing_scheduled_at: "This scheduled booking has no valid slot",
};

const sendScheduleReplay = (res, booking) =>
  res.status(200).json({
    success: true,
    message: "Booking already created",
    result: {
      bookingId: booking._id,
      bookingType: booking.bookingType === "schedule" ? "scheduled" : "instant",
      status: booking.status,
      scheduledAt: booking.scheduledAt,
      scheduledDateLocal: booking.scheduledDateLocal,
      scheduledTimeLocal: booking.scheduledTimeLocal,
      timezone: booking.timezone,
      broadcastCount: 0,
      deduped: true,
    },
  });

/**
 * Post-commit completion side effects — the EXISTING completion behavior,
 * byte-for-byte in outcome: idempotent settlement attempt, customer push +
 * socket, rebroadcast of pending jobs to this technician. Called ONLY from
 * the OTP-verified completion path (verifyCompletionOtp below). Kept as a
 * single function so completion can never notify/settle twice.
 */
export const fireBookingCompletedSideEffects = async (booking, technicianProfileId, io) => {
  // Post-completion side effects must never turn a successful OTP
  // verification into an error response.
  try {
    // If payment is already verified, credit technician wallet (idempotent)
    await settleBookingEarningsIfEligible(booking._id);
  } catch (settleErr) {
    console.error("settleBookingEarningsIfEligible error:", settleErr.message);
  }

  // Increment completed jobs count on technician profile
  const targetTechId = technicianProfileId || booking.technicianId;
  if (targetTechId) {
    try {
      await TechnicianProfile.updateOne(
        { _id: targetTechId },
        { $inc: { totalJobsCompleted: 1 } }
      );
    } catch (techErr) {
      console.error("Increment totalJobsCompleted error:", techErr.message);
    }
  }

  // Notify customer — service is complete (payment was captured before OTP).
  if (booking.customerId) {
    try {
      const { sendAppNotification } = await import("../Services/unifiedNotificationService.js");
      await sendAppNotification({
        userId: booking.customerId.toString(),
        recipientType: "customer",
        type: "BOOKING_COMPLETED",
        title: "Service Completed",
        message: "Your service is complete. Thank you!",
        bookingId: booking._id,
        metadata: { socketEvent: "booking:completed", stage: "service_completed" },
        priority: "high",
        category: "booking",
        io,
      });
    } catch (notifyErr) {
      console.error("notifyCustomerCompleted error:", notifyErr.message);
    }
    if (io) {
      io.to(`customer_${booking.customerId}`).emit("booking_completed", {
        bookingId: booking._id,
        message: "Service completed successfully",
        type: "BOOKING_COMPLETED",
      });
    }
    try {
      const technicianForEvent = targetTechId
        ? await TechnicianProfile.findById(targetTechId)
            .select("userId profileImage rating")
            .populate({ path: "userId", select: "fname lname mobileNumber" })
            .lean()
        : null;
      emitBookingStatusToCustomer({
        io,
        booking,
        status: "completed",
        technician: technicianForEvent,
      });
    } catch (emitErr) {
      console.error("completion customer emit error:", emitErr.message);
    }
    emitAdminDashboardEvent(SOCKET_EVENTS.BOOKING_COMPLETED, {
      bookingId: String(booking._id),
      districtId: booking.districtId ? String(booking.districtId) : null,
      status: "completed",
    });
  }

  // Re-broadcast pending jobs to this technician only
  try {
    const busyStartTime = booking.assignedAt || booking.createdAt || null;
    await broadcastPendingJobsToTechnician(technicianProfileId, io, busyStartTime);
  } catch (broadcastErr) {
    console.error("broadcastPendingJobsToTechnician error:", broadcastErr.message);
  }
};

const toNumber = value => {
  const num = Number(value);
  return Number.isNaN(num) ? NaN : num;
};


const toFiniteNumber = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const createBooking = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only", result: {} });
    }
    if (!req.user.userId || !mongoose.Types.ObjectId.isValid(req.user.userId)) {
      return res.status(401).json({ success: false, message: "Invalid token user", result: {} });
    }
    const customerId = req.user.userId;
    await assertCustomerCanBook(customerId);

    const { serviceId, baseAmount } = req.body;
    const radiusInput = toFiniteNumber(req.body?.radius);
    const addressId = typeof req.body?.addressId === "string" ? req.body.addressId.trim() : req.body?.addressId;
    const addressLineInput = typeof req.body?.addressLine === "string" ? req.body.addressLine.trim() : "";

    const latInput =
      req.body?.latitude !== undefined
        ? toFiniteNumber(req.body.latitude)
        : toFiniteNumber(req.body?.location?.latitude);
    const lngInput =
      req.body?.longitude !== undefined
        ? toFiniteNumber(req.body.longitude)
        : toFiniteNumber(req.body?.location?.longitude);
    const hasCoords = latInput !== null && lngInput !== null;

    // ─── Booking type & scheduled time ───────────────────────────────
    const schedule = resolveScheduleInput(req.body);
    if (schedule.error) {
      return res.status(400).json({ success: false, message: schedule.error, code: schedule.errorCode || "INVALID_SCHEDULE", result: {} });
    }
    const bookingType = schedule.bookingType === "schedule" ? "scheduled" : "instant";
    const finalScheduledAt = schedule.scheduledAt || null;

    if (!serviceId || (!req.body?.address && !addressId && !addressLineInput && !hasCoords)) {
      return res.status(400).json({
        success: false,
        message: "All fields required",
        result: {},
      });
    }

    if (!mongoose.Types.ObjectId.isValid(serviceId)) {
      return res.status(400).json({ success: false, message: "Invalid serviceId format", result: {} });
    }

    if (baseAmount !== undefined && baseAmount !== null) {
      const baseAmountNum = toNumber(baseAmount);
      if (Number.isNaN(baseAmountNum) || baseAmountNum < 0) {
        return res.status(400).json({ success: false, message: "baseAmount must be a non-negative number", result: {} });
      }
    }

    const service = await Service.findById(serviceId);
    if (!service || !service.isActive) {
      return res.status(404).json({ success: false, message: "Service not found or inactive", result: {} });
    }

    const resolvedLocation = await resolveUserLocation({
      locationType: req.body.locationType,
      addressId: req.body.addressId,
      latitude: req.body.latitude,
      longitude: req.body.longitude,
      userId: customerId,
    });

    if (!resolvedLocation.success) {
      return res.status(resolvedLocation.statusCode).json({
        success: false,
        message: resolvedLocation.message,
        result: {},
      });
    }

    // 🏘 ZONE RESOLUTION — FINAL RULE: every booking needs coordinates that
    // resolve to District + active Zone + enabled service. No coords → block.
    let resolvedZoneId = null;
    let resolvedDistrictId = null;
    if (resolvedLocation.latitude && resolvedLocation.longitude) {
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
      resolvedZoneId = zoneCheck.zoneId;
      resolvedDistrictId = zoneCheck.districtId;
    } else {
      return res.status(400).json({
        success: false,
        message: "Service unavailable in this area. This service is currently not available at the selected address.",
        code: "SERVICE_NOT_AVAILABLE",
        result: { reason: "LOCATION_REQUIRED" },
      });
    }

    // 💰 SERVER-SIDE SPLIT — commission on service amount only; GST separate;
    // tip (optional) passes through 100% to the technician.
    // The client can NEVER influence money fields: authoritative selling price
    // (after catalog discount) is derived server-side from the Service document.
    const tipResult = coerceTipAmountPaise(req.body || {});
    if (!tipResult.ok) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TIP",
        message: tipResult.error,
        result: {},
      });
    }

    await refreshGstConfigIfStale();
    const gstConfig = getGstConfig();
    const gstPercentage = gstConfig.gstPercentage;
    const unitPricePaise = resolveServiceSellingPricePaise(service);
    const mrpPaise = Math.max(0, Math.round((Number(service.serviceCost) || 0) * 100));
    const discountPaise = Math.max(mrpPaise - unitPricePaise, 0);

    const snapshot = await resolveCommissionSnapshot({
      booking: {
        servicePricePaise: unitPricePaise,
        mrpAmountPaise: mrpPaise,
        discountAmountPaise: discountPaise,
        itemType: "service",
      },
      service,
      tipAmountPaise: tipResult.tipAmountPaise,
      gstPercentage,
      gstConfig,
    });
    const commissionPct = snapshot.commissionPercentage;
    const commissionAmt = paiseToRupees(snapshot.commissionAmountPaise);
    const techAmt = paiseToRupees(snapshot.technicianAmountPaise);

    // 💸 Fail fast: online payments require a total of ₹0 (free) or at least ₹1.
    const snapshotTotalPaise = toPaise(snapshot.totalAmountPaise);
    if (!isPayableTotalPaise(snapshotTotalPaise)) {
      return res.status(400).json({
        success: false,
        message: `Minimum payable amount is ₹1 (booking total is ₹${(snapshotTotalPaise / 100).toFixed(2)})`,
        result: {},
      });
    }

    // Determine initial status (Production Atomic Flow)
    const now = new Date();
    const poolConfig = bookingType === "scheduled"
      ? await getScheduledPoolConfig()
      : null;
    const poolState = bookingType === "scheduled" && finalScheduledAt
      ? buildScheduledPoolState({
          enabled: poolConfig?.enabled === true,
          scheduledAt: finalScheduledAt,
          escalationLeadMinutes: poolConfig?.escalationLeadMinutes,
          now,
        })
      : { enabled: false };
    const pooled = poolState.enabled === true;
    let autoCancelAt = null;

    if (bookingType === "scheduled" && finalScheduledAt) {
      // Scheduled: Expire 5 hours BEFORE the slot (not after creation).
      // Pooled bookings have no auto-cancel deadline and expire only at
      // scheduledAt via the dedicated pool watchdog.
      autoCancelAt = pooled
        ? null
        : new Date(finalScheduledAt.getTime() - 5 * 60 * 60 * 1000);
      // Safety: if the slot is less than 5h from now, expire immediately
      if (autoCancelAt && autoCancelAt <= now) {
        autoCancelAt = new Date(now.getTime() + 5 * 60 * 1000);
      }
    } else {
      // Instant: Expire 1 hour after creation
      autoCancelAt = new Date(now.getTime() + 1 * 60 * 60 * 1000);
    }

    const initialStatus = "pending";

    const bookingDoc = {
      customerId,
      serviceId,
      bookingType: bookingType === "scheduled" ? "schedule" : "instant", // Align with schema enum
      baseAmount: paiseToRupees(snapshot.baseAmountPaise),
      financialSnapshot: snapshot,
      locationType: resolvedLocation.locationType,
      addressSnapshot: resolvedLocation.addressSnapshot,
      address: resolvedLocation.addressSnapshot.addressLine || "Pinned Location",
      commissionPercentage: commissionPct,
      commissionAmount: commissionAmt,
      technicianAmount: techAmt,
      gstPercentage: snapshot.gstPercentage,
      gstAmount: paiseToRupees(snapshot.gstAmountPaise),
      tipAmount: paiseToRupees(snapshot.tipAmountPaise),
      scheduledAt: finalScheduledAt,
      slotKey: schedule.slotKey || null,
      slotValue: schedule.slotValue || null,
      slotLabel: schedule.slotLabel || null,
      slotStartAt: schedule.slotStartAt || null,
      slotEndAt: schedule.slotEndAt || null,
      estimatedDurationMinutes: service.durationMinutes || 60,
      dispatchEligibleAt: pooled
        ? null
        : computeDispatchEligibleAt(
            bookingType === "scheduled" ? "schedule" : "instant",
            finalScheduledAt,
            now
          ),
      scheduledPool: poolState,
      customerStatusLabel: pooled
        ? "Awaiting scheduled job pool claim"
        : bookingType === "scheduled"
          ? "Awaiting technician"
          : null,
      timezone: schedule.timezone || null,
      scheduledDateLocal: schedule.scheduledDateLocal || null,
      scheduledTimeLocal: schedule.scheduledTimeLocal || null,
      status: initialStatus,
      radius: radiusInput ?? 500,
      faultProblem: typeof req.body?.faultProblem === "string" ? req.body.faultProblem.trim() : null,
      location: {
        type: "Point",
        coordinates: [resolvedLocation.longitude, resolvedLocation.latitude],
      },
      broadcastStartedAt: pooled ? null : now,
      autoCancelAt: autoCancelAt,
      retryCount: 0,
      technicianRejectCount: 0,
      districtId: resolvedDistrictId,
      cityZoneId: resolvedZoneId,
    };

    if (resolvedLocation.addressId) {
      bookingDoc.addressId = resolvedLocation.addressId;
    }

    let booking;
    let preparedCapacity = null;
    if (bookingDoc.bookingType === "schedule") {
      assertServiceFitsSlot(service.durationMinutes || 60);
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const prepared = await prepareScheduledBooking({
            doc: bookingDoc,
            session,
            latitude: resolvedLocation.latitude,
            longitude: resolvedLocation.longitude,
          });
          booking = prepared.booking;
          preparedCapacity = prepared;
        });
      } catch (error) {
        if (preparedCapacity?.releaseCapacity) await preparedCapacity.releaseCapacity();
        throw error;
      } finally {
        await session.endSession();
      }
    } else {
      booking = await ServiceBooking.create(bookingDoc);
    }

    console.log(`\n======================================================================`);
    console.log(`📦 [CUSTOMER BOOKING CREATED]`);
    console.log(`   🆔 Booking ID: ${booking._id}`);
    console.log(`   🛠 Service: ${service.serviceName || serviceId} (ID: ${serviceId})`);
    console.log(`   📍 Customer GPS: [${resolvedLocation.longitude}, ${resolvedLocation.latitude}]`);
    console.log(`   🏢 District ID: ${resolvedDistrictId || "N/A"} | Zone ID: ${resolvedZoneId || "N/A"}`);
    console.log(`   🎯 Matching Radius: 10 KM (10,000 meters)`);
    console.log(`   📅 Type: ${bookingDoc.bookingType} | Initial Status: ${initialStatus}`);
    console.log(`======================================================================`);

    // 🚀 Socket.IO Emission — room-scoped DTO ONLY (Socket Analysis B1.1).
    // The raw booking doc must NEVER be broadcast globally: it contains
    // customer PII (phone, exact address, amounts).
    if (req.io) {
      req.io.to("admin_dashboard").emit("new_booking", toBookingCreatedDTO(booking));
    }

    // 🚀 Immediate Broadcast for searching status
    const broadcastResult = await matchAndBroadcastBooking(booking._id, req.io);

    const schedMsg = bookingType === "scheduled"
      ? `Booking placed for ${schedule.slotLabel || finalScheduledAt.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true })}. ${pooled ? "Added to the scheduled job pool." : "Awaiting technician confirmation."}`
      : (broadcastResult.count > 0 ? "Booking created & broadcasted" : "Booking created (no technicians available yet)");

    return res.status(201).json({
      success: true,
      message: schedMsg,
      result: {
        booking: stripSensitiveFinancials(booking),
        broadcastCount: broadcastResult.count ?? 0,
        status: initialStatus,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      code: error.code || undefined,
      result: { error: error.message },
    });
  }
};

/* ================= STORE BOOKING SCHEDULE (DEDICATED) ================= */
export const storeBookingSchedule = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only", result: {} });
    }
    await assertCustomerCanBook(req.user.userId);

    await refreshSlotConfigIfStale();

    const { serviceId, faultProblem, addressId, locationType, latitude, longitude } = req.body;

    // ─── Schedule resolution (timezone-safe, same utility as GET /slots) ──
    const schedule = resolveScheduleInput(req.body);
    if (schedule.error) {
      return res.status(400).json({ success: false, message: schedule.error, code: schedule.errorCode || "INVALID_SCHEDULE", result: {} });
    }

    if (!serviceId) {
      return res.status(400).json({ success: false, message: "serviceId is required", result: {} });
    }

    if (!mongoose.Types.ObjectId.isValid(serviceId)) {
      return res.status(400).json({ success: false, message: "Invalid serviceId", result: {} });
    }

    const service = await Service.findById(serviceId);
    if (!service) {
      return res.status(404).json({ success: false, message: "Service not found", result: {} });
    }
    if (!service.isActive) {
      return res.status(400).json({ success: false, message: "Service is not active", result: {} });
    }

    const resolvedLocation = await resolveUserLocation({
      locationType: locationType || (addressId ? "saved" : "gps"),
      addressId: addressId,
      latitude: latitude,
      longitude: longitude,
      userId: req.user.userId,
    });

    if (!resolvedLocation.success) {
      return res.status(resolvedLocation.statusCode).json({
        success: false,
        message: resolvedLocation.message,
        result: {},
      });
    }

    // ─── Zone availability (zone-restricted services need an active mapping) ─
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

    // ─── Build immutable financial snapshot + booking doc (server-side) ────
    const tipResult = coerceTipAmountPaise(req.body || {});
    if (!tipResult.ok) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TIP",
        message: tipResult.error,
        result: {},
      });
    }

    const poolConfig = schedule.bookingType === "schedule"
      ? await getScheduledPoolConfig()
      : null;
    await refreshGstConfigIfStale();
    const gstConfig = getGstConfig();
    const doc = await buildServiceBookingDoc({
      service,
      resolvedLocation,
      schedule,
      tipAmountPaise: tipResult.tipAmountPaise,
      gstPercentage: gstConfig.gstPercentage,
      gstConfig,
      customerId: req.user.userId,
      faultProblem: faultProblem || null,
      cityZoneId: zoneCheck.zoneId,
      districtId: zoneCheck.districtId,
      scheduledPoolConfig: poolConfig,
    });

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
      scope: "booking-schedule",
      customerId: String(req.user.userId),
      fingerprint: {
        serviceId: String(serviceId),
        bookingType: schedule.bookingType,
        scheduledAt: schedule.scheduledAt ? schedule.scheduledAt.toISOString() : null,
        addressId: addressId ? String(addressId) : null,
        locationType: locationType || null,
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
        faultProblem: faultProblem || null,
        tipAmountPaise: tipResult.tipAmountPaise,
      },
    });
    if (idempotencyKey) {
      const existing = await findBookingByIdempotencyKey(idempotencyKey);
      if (existing) return sendScheduleReplay(res, existing);
      doc.idempotencyKey = idempotencyKey;
    }

    // ─── Booking + outbox in one transaction ──────────────────────────────
    const session = await mongoose.startSession();
    let prepared = null;
    try {
      session.startTransaction();
      prepared = await prepareScheduledBooking({
        doc,
        session,
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
      });
      const { booking } = prepared;
      await session.commitTransaction();

      // Broadcast ONLY after commit (inline fast path; outbox worker retries)
      const broadcastResult = await broadcastCreatedBooking(booking._id, req.io);

      const dispDate = schedule.scheduledAt
        ? schedule.scheduledAt.toLocaleString("en-IN", {
            day: "2-digit", month: "short", year: "numeric",
            hour: "2-digit", minute: "2-digit", hour12: true,
          })
        : null;

      return res.status(201).json({
        success: true,
        message: schedule.bookingType === "schedule"
          ? `Booking placed for ${schedule.slotLabel || dispDate}. ${doc.scheduledPool?.enabled ? "Added to the scheduled job pool." : "Awaiting technician confirmation."}`
          : "Booking created and broadcasted successfully",
        result: {
          bookingId: booking._id,
          bookingType: schedule.bookingType === "schedule" ? "scheduled" : "instant",
          status: "pending",
          scheduledAt: booking.scheduledAt,
          scheduledDateLocal: booking.scheduledDateLocal,
          scheduledTimeLocal: booking.scheduledTimeLocal,
          timezone: booking.timezone,
          slotKey: booking.slotKey,
          slotLabel: booking.slotLabel,
          broadcastCount: broadcastResult.count ?? 0,
          serviceTotalPaise: toPaise(booking.financialSnapshot?.serviceSellingPricePaise),
          baseAmountPaise: toPaise(booking.financialSnapshot?.baseAmountPaise),
          gstAmountPaise: toPaise(booking.financialSnapshot?.gstAmountPaise),
          tipAmountPaise: toPaise(booking.financialSnapshot?.tipAmountPaise),
          totalAmountPaise: toPaise(booking.financialSnapshot?.totalAmountPaise),
          priceBreakdown: buildPriceBreakdownFromSnapshot(booking.financialSnapshot || {}, {
            variant: "customer",
          }),
        },
      });
    } catch (txError) {
      await session.abortTransaction();
      if (prepared?.releaseCapacity) await prepared.releaseCapacity();
      const txMessage = String(txError?.message || "");
      const retryableConflict =
        txError?.code === 112 ||
        txError?.errorLabels?.includes("TransientTransactionError") ||
        /WriteConflict|TransientTransactionError/i.test(txMessage);
      if (idempotencyKey && (isDuplicateKeyError(txError) || retryableConflict)) {
        const existing = await findBookingByIdempotencyKeyWithRetry(idempotencyKey);
        if (existing) return sendScheduleReplay(res, existing);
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

  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error.message,
      code: error.code || undefined,
      result: { error: error.message },
    });
  }
};



/* ================= RESCHEDULE (UNASSIGNED SCHEDULED BOOKING) ================= */
export const rescheduleBooking = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await refreshSlotConfigIfStale();

    const { id } = req.params;
    const { scheduledDate, scheduledTime, reason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking id", result: {} });
    }

    const booking = await ServiceBooking.findOne({
      _id: id,
      customerId: req.user.userId,
    });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    }

    if (booking.bookingType !== "schedule" || !booking.scheduledAt) {
      return res.status(400).json({
        success: false,
        message: "Only scheduled bookings can be rescheduled",
        result: {},
      });
    }

    if (booking.technicianId || !["pending", "broadcasted"].includes(normalizeBookingStatus(booking.status))) {
      return res.status(409).json({
        success: false,
        message: "This booking is already assigned or closed. Please cancel and rebook.",
        result: {},
      });
    }

    const now = new Date();
    const cutoffMs = RESCHEDULE_CUTOFF_MINUTES * 60 * 1000;
    if (booking.scheduledAt.getTime() - now.getTime() < cutoffMs) {
      return res.status(409).json({
        success: false,
        message: `Reschedules are closed within ${RESCHEDULE_CUTOFF_MINUTES} minutes of the appointment. Please cancel and rebook.`,
        result: {},
      });
    }

    const schedule = resolveScheduleInput(
      { bookingType: "scheduled", scheduledDate, scheduledTime },
      { now }
    );
    if (schedule.error) {
      return res.status(400).json({ success: false, message: schedule.error, code: schedule.errorCode || "INVALID_SCHEDULE", result: {} });
    }

    if (schedule.scheduledAt.getTime() === booking.scheduledAt.getTime()) {
      return res.status(400).json({
        success: false,
        message: "New slot must be different from the current slot",
        result: {},
      });
    }

    if ((booking.rescheduleCount || 0) >= MAX_RESCHEDULES_PER_BOOKING) {
      return res.status(409).json({
        success: false,
        message: `This booking has reached the maximum of ${MAX_RESCHEDULES_PER_BOOKING} reschedules. Please cancel and rebook.`,
        code: "RESCHEDULE_LIMIT_REACHED",
        result: {},
      });
    }

    const oldHold = await getActiveHoldForBooking(booking._id);
    const newCapacity = await acquireSlotCapacity({
      slotKey: schedule.slotKey,
      serviceId: booking.serviceId,
      districtId: booking.districtId,
      cityZoneId: booking.cityZoneId,
      latitude: null,
      longitude: null,
    });
    if (!newCapacity.ok) {
      return res.status(newCapacity.code === "NO_ELIGIBLE_TECHNICIAN" ? 409 : 409).json({
        success: false,
        message: newCapacity.code === "NO_ELIGIBLE_TECHNICIAN"
          ? "No technician is available for the selected slot"
          : "The selected slot is full. Please choose another slot.",
        code: newCapacity.code,
        result: {},
      });
    }

    const oldScheduledAt = booking.scheduledAt;
    const newScheduledAt = schedule.scheduledAt;
    const pooled = booking.scheduledPool?.enabled === true;
    const poolConfig = pooled ? await getScheduledPoolConfig() : null;
    const poolState = pooled
      ? buildScheduledPoolState({
          enabled: true,
          scheduledAt: newScheduledAt,
          escalationLeadMinutes: poolConfig?.escalationLeadMinutes,
          now,
        })
      : null;
    const autoCancelAt = pooled ? null : computeAutoCancelAt("schedule", newScheduledAt, now);
    const dispatchEligibleAt = pooled
      ? null
      : computeDispatchEligibleAt("schedule", newScheduledAt, now);
    const rescheduleCount = (booking.rescheduleCount || 0) + 1;
    let transactionCommitted = false;

    try {
      await session.withTransaction(async () => {
      const updated = await ServiceBooking.findOneAndUpdate(
        {
          _id: booking._id,
          customerId: req.user.userId,
          bookingType: "schedule",
          status: { $in: ["pending", "broadcasted", "SEARCHING"] },
          technicianId: null,
          scheduledAt: oldScheduledAt,
        },
        {
          $set: {
            status: "pending",
            scheduledAt: newScheduledAt,
            slotKey: schedule.slotKey,
            slotValue: schedule.slotValue,
            slotLabel: schedule.slotLabel,
            slotStartAt: schedule.slotStartAt,
            slotEndAt: schedule.slotEndAt,
            timezone: schedule.timezone,
            scheduledDateLocal: schedule.scheduledDateLocal,
            scheduledTimeLocal: schedule.scheduledTimeLocal,
            customerStatusLabel: "Awaiting technician",
            originalScheduledAt: booking.originalScheduledAt || oldScheduledAt,
            rescheduleStatus: "accepted",
            rescheduleRequestedAt: now,
            rescheduleRequestedBy: "customer",
            rescheduleReason: reason || null,
            rescheduleRespondBy: null,
            rescheduleCount,
            autoCancelAt,
            dispatchEligibleAt,
            ...(poolState ? { scheduledPool: poolState } : {}),
            broadcastedAt: null,
            broadcastStartedAt: pooled ? null : now,
            assignmentStatus: "unassigned",
            lastRebroadcastAt: null,
            enforcementAlertAt: null,
            noShowAt: null,
            matchingLeaseUntil: null,
            matchingLeaseOwner: null,
            "remindersSent.h24": false,
            "remindersSent.h1": false,
            "remindersSent.min15": false,
            "remindersSent.enforceOTW": false,
            "remindersSent.escalate25": false,
            "remindersSent.escalate15": false,
            "remindersSent.escalate10": false,
          },
          $inc: { version: 1 },
        },
        { returnDocument: "after", session }
      );

      if (!updated) {
        const error = new Error("Booking changed concurrently. Please refresh and retry.");
        error.statusCode = 409;
        throw error;
      }

      await JobBroadcast.updateMany(
        { bookingId: booking._id, status: { $in: ["sent", "expired", "rejected"] } },
        {
          $set: {
            status: "expired",
            expiredAt: now,
            expiredReason: "rescheduled",
            lastPushedAt: null,
            lastPushedVersion: null,
          },
        },
        { session }
      );

      await TechnicianBookingOffer.updateMany(
        { bookingId: booking._id, decision: "offered" },
        { $set: { decision: "superseded", respondedAt: now } },
        { session }
      );

      await DispatchOutbox.updateMany(
        { bookingId: booking._id, kind: "job_new", status: { $in: ["pending", "inflight"] } },
        {
          $set: {
            status: "done",
            completedAt: now,
            lastError: "superseded_by_reschedule",
          },
        },
        { session }
      );

      await writeAuditLog({
        actor: req.user.userId,
        actorRole: "Customer",
        action: "BOOKING_RESCHEDULED",
        targetType: "ServiceBooking",
        targetId: booking._id,
        before: { scheduledAt: oldScheduledAt },
        after: { scheduledAt: newScheduledAt, rescheduleCount },
        reason: reason || null,
        session,
      });

      await SlotHold.updateOne(
        { bookingId: booking._id, active: true },
        {
          $set: {
            slotKey: schedule.slotKey,
            slotStartAt: schedule.slotStartAt,
            slotEndAt: schedule.slotEndAt,
            capacityKeys: newCapacity.capacityKeys,
            expiresAt: pooled ? newScheduledAt : autoCancelAt,
          },
        },
        { session }
      );
    });
      transactionCommitted = true;
    } finally {
      if (transactionCommitted) {
        if (oldHold?.capacityKeys?.length) {
          await releaseSlotCapacity(oldHold.capacityKeys, { confirmed: oldHold.status === "confirmed" });
        }
      } else {
        await releaseSlotCapacity(newCapacity.capacityKeys);
      }
    }

    const updatedBooking = await ServiceBooking.findById(booking._id);

    if (req.io) {
      const payload = {
        bookingId: updatedBooking._id,
        scheduledAt: updatedBooking.scheduledAt,
        scheduledDateLocal: updatedBooking.scheduledDateLocal,
        scheduledTimeLocal: updatedBooking.scheduledTimeLocal,
        slotKey: updatedBooking.slotKey,
        slotLabel: updatedBooking.slotLabel,
        timezone: updatedBooking.timezone,
      };
      req.io.to(`customer_${req.user.userId}`).emit("booking_rescheduled", payload);
      req.io.to("admin_dashboard").emit("booking_rescheduled", payload);
    }

    matchAndBroadcastBooking(updatedBooking._id, req.io).catch((err) =>
      console.error("Re-broadcast after reschedule failed:", err.message)
    );

    return res.status(200).json({
      success: true,
      message: "Booking rescheduled successfully",
      result: {
        bookingId: updatedBooking._id,
        scheduledAt: updatedBooking.scheduledAt,
        scheduledDateLocal: updatedBooking.scheduledDateLocal,
        scheduledTimeLocal: updatedBooking.scheduledTimeLocal,
        slotKey: updatedBooking.slotKey,
        slotLabel: updatedBooking.slotLabel,
        timezone: updatedBooking.timezone,
        rescheduleCount: updatedBooking.rescheduleCount,
      },
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    console.error("rescheduleBooking Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: {},
    });
  } finally {
    session.endSession();
  }
};

/* ================= GET BOOKING SCHEDULE ================= */
export const getBookingSchedule = async (req, res) => {
  try {
    await refreshSlotConfigIfStale();

    const { serviceId, addressId } = req.query;
    let availability = null;
    let districtId = null;
    let cityZoneId = null;

    if (serviceId) {
      if (!mongoose.Types.ObjectId.isValid(serviceId)) {
        availability = { enabled: false, reason: "invalid_service_id" };
      } else {
        const service = await Service.findById(serviceId).select("isActive durationMinutes");
        if (!service || !service.isActive) {
          availability = { enabled: false, reason: "service_not_found" };
        } else {
          const latitude = toFiniteNumber(req.query.latitude ?? req.query.lat);
          const longitude = toFiniteNumber(req.query.longitude ?? req.query.lng ?? req.query.lon);
          let location = null;

          if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
            location = { latitude, longitude };
          } else if (addressId && req.user?.userId) {
            try {
              const resolved = await resolveUserLocation({
                locationType: "saved",
                addressId,
                userId: req.user.userId,
              });
              if (resolved?.success) {
                location = { latitude: resolved.latitude, longitude: resolved.longitude };
              }
            } catch {
              location = null;
            }
          }

          if (location) {
            const zoneCheck = await resolveServiceZoneAvailability({
              service,
              latitude: location.latitude,
              longitude: location.longitude,
            });
            if (zoneCheck.ok) {
              districtId = zoneCheck.districtId;
              cityZoneId = zoneCheck.zoneId;
            } else {
              availability = {
                enabled: true,
                available: false,
                areaUnavailable: true,
                code: zoneCheck.code || "SERVICE_NOT_AVAILABLE",
                message:
                  zoneCheck.error ||
                  "Service unavailable in this area. This service is currently not available at the selected address.",
                reason: zoneCheck.reason || "SERVICE_NOT_AVAILABLE",
                days: {},
              };
            }
          }
        }
      }
    }

    if (!availability) {
      availability = await getSlotAvailability({
        serviceId: serviceId || null,
        districtId,
        cityZoneId,
        checkTechnicianAvailability: false,
      }) || { enabled: false, reason: "disabled" };
    }

    return res.status(200).json({
      success: true,
      message: "Booking schedule options",
      result: getBookingSchedulePayload(new Date(), undefined, availability),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};


/* =====================================================
   GET INSTANT AVAILABILITY (ADVISORY SUPPLY CHECK)
===================================================== */
export const getInstantAvailability = async (req, res) => {
  try {
    const serviceId = req.query.serviceId || req.body?.serviceId;
    if (!serviceId || !mongoose.Types.ObjectId.isValid(serviceId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid serviceId format",
        code: "INVALID_SERVICE_ID",
        result: {},
      });
    }

    const service = await Service.findById(serviceId).select("_id serviceName isActive durationMinutes").lean();
    if (!service || service.isActive === false) {
      return res.status(404).json({
        success: false,
        message: "Service not found or inactive",
        code: "SERVICE_UNAVAILABLE",
        result: {},
      });
    }

    const latitude = toFiniteNumber(req.query.latitude ?? req.query.lat);
    const longitude = toFiniteNumber(req.query.longitude ?? req.query.lng ?? req.query.lon);
    let location = null;

    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      location = { latitude, longitude };
    } else if (req.query.addressId && req.user?.userId) {
      const resolved = await resolveUserLocation({
        locationType: "saved",
        addressId: req.query.addressId,
        userId: req.user.userId,
      });
      if (resolved?.success) {
        location = { latitude: resolved.latitude, longitude: resolved.longitude };
      }
    }

    if (!location) {
      return res.status(400).json({
        success: false,
        message: "A valid location (latitude/longitude or addressId) is required",
        code: "LOCATION_REQUIRED",
        result: {},
      });
    }

    const zoneCheck = await resolveServiceZoneAvailability({
      service,
      latitude: location.latitude,
      longitude: location.longitude,
    });
    if (!zoneCheck.ok) {
      return res.status(400).json({
        success: false,
        message: zoneCheck.error,
        code: zoneCheck.code || "SERVICE_NOT_AVAILABLE",
        result: { reason: zoneCheck.reason },
      });
    }

    const availability = await checkInstantAvailability({
      serviceId,
      latitude: location.latitude,
      longitude: location.longitude,
      cityZoneId: zoneCheck.zoneId,
      limit: req.query.limit,
    });

    return res.status(200).json({
      success: true,
      message: availability.available
        ? "Technician available for instant booking"
        : "No technicians are currently available for this service",
      result: {
        serviceId: String(serviceId),
        serviceName: service.serviceName,
        available: availability.available,
        eligibleCount: availability.eligibleCount,
        reason: availability.reason,
        cityZoneId: zoneCheck.zoneId,
        districtId: zoneCheck.districtId,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};


/* =====================================================
   GET BOOKINGS (ROLE BASED)
===================================================== */

const attachSnapshotSummary = (target, snap = {}, { variant = "customer" } = {}) => {
  const totalPaise = toPaise(snap.totalAmountPaise);
  const basePaise = toPaise(snap.baseAmountPaise);
  const gstPaise = toPaise(snap.gstAmountPaise);
  const tipPaise = toPaise(snap.tipAmountPaise ?? 0);
  const sellingPaise =
    snap.serviceSellingPricePaise != null && Number(snap.serviceSellingPricePaise) >= 0
      ? toPaise(snap.serviceSellingPricePaise)
      : snap.serviceTotalPaise != null && Number(snap.serviceTotalPaise) >= 0
        ? toPaise(snap.serviceTotalPaise)
        : basePaise + gstPaise;
  const discountPaise = toPaise(snap.discountAmountPaise || 0);
  const mrpPaise =
    snap.mrpAmountPaise != null && Number(snap.mrpAmountPaise) > 0
      ? toPaise(snap.mrpAmountPaise)
      : sellingPaise + discountPaise;

  target.totalAmount = paiseToRupees(totalPaise);
  target.totalAmountPaise = totalPaise;
  target.serviceAmount = paiseToRupees(basePaise);
  target.baseAmountPaise = basePaise;
  target.serviceTotalPaise = sellingPaise;
  target.serviceSellingPrice = paiseToRupees(sellingPaise);
  target.serviceSellingPricePaise = sellingPaise;
  target.mrpAmount = paiseToRupees(mrpPaise);
  target.mrpAmountPaise = mrpPaise;
  target.discountAmount = paiseToRupees(discountPaise);
  target.gstAmount = paiseToRupees(gstPaise);
  target.gstAmountPaise = gstPaise;
  target.gstPercentage = snap.gstPercentage ?? target.gstPercentage ?? 0;
  target.tipAmount = paiseToRupees(tipPaise);
  target.tipAmountPaise = tipPaise;
  target.priceBreakdown = buildPriceBreakdownFromSnapshot(snap || {}, { variant });
  return target;
};

// Customers must NEVER see the platform margin or technician earnings.
// Strip commission/technician-amount fields from a booking before it goes
// to a Customer (technicians & admins legitimately need them).
const stripSensitiveFinancials = (booking) => {
  const o = booking.toObject ? booking.toObject() : { ...booking };
  const hasSnapshotTotal =
    o.financialSnapshot &&
    o.financialSnapshot.totalAmountPaise != null &&
    (o.financialSnapshot.financialSnapshotAt != null ||
      Number(o.financialSnapshot.totalAmountPaise) > 0);

  let effectiveSnapshot = o.financialSnapshot || null;
  if (!hasSnapshotTotal) {
    // Safe fallback for legacy bookings created prior to immutable financialSnapshot.
    const svc = o.serviceId && typeof o.serviceId === "object" ? o.serviceId : null;
    const tipPaise = Math.max(toPaise(rupeesToPaise(o.tipAmount || 0)), 0);
    const gstPct = Number(o.gstPercentage || 0);
    const mrpPaise = svc
      ? Math.max(0, Math.round((Number(svc.serviceCost) || 0) * 100))
      : 0;
    const svcSellingPaise = svc ? resolveServiceSellingPricePaise(svc) : 0;
    const legacyBaseOrTotalPaise =
      Number.isFinite(Number(o.baseAmount)) && Number(o.baseAmount) > 0
        ? Math.round(Number(o.baseAmount) * 100)
        : 0;
    // If legacy baseAmount erroneously stored undiscounted MRP when service has a discount,
    // prefer the discounted service selling price.
    const serviceSellingPricePaise =
      svc && svcSellingPaise > 0 && (legacyBaseOrTotalPaise === 0 || (mrpPaise > svcSellingPaise && legacyBaseOrTotalPaise === mrpPaise))
        ? svcSellingPaise
        : legacyBaseOrTotalPaise + Math.max(toPaise(rupeesToPaise(o.gstAmount || 0)), 0);
    const discountAmountPaise = Math.max(mrpPaise - serviceSellingPricePaise, 0);
    let baseAmountPaise = serviceSellingPricePaise;
    let gstAmountPaise = Math.max(toPaise(rupeesToPaise(o.gstAmount || 0)), 0);
    if (gstAmountPaise === 0 && gstPct > 0 && serviceSellingPricePaise > 0) {
      const split = splitInclusiveGst(serviceSellingPricePaise, gstPct);
      baseAmountPaise = split.baseAmountPaise;
      gstAmountPaise = split.gstAmountPaise;
    } else if (gstAmountPaise > 0 && baseAmountPaise === serviceSellingPricePaise) {
      baseAmountPaise = Math.max(0, serviceSellingPricePaise - gstAmountPaise);
    }
    const totalAmountPaise = serviceSellingPricePaise + tipPaise;
    effectiveSnapshot = {
      mrpAmountPaise: mrpPaise > serviceSellingPricePaise ? mrpPaise : serviceSellingPricePaise,
      serviceTotalPaise: serviceSellingPricePaise,
      serviceSellingPricePaise,
      baseAmountPaise,
      discountAmountPaise,
      gstPercentage: gstPct,
      gstAmountPaise,
      gstIncluded: true,
      gstMode: "inclusive_v3",
      calculationVersion: 3,
      tipAmountPaise: tipPaise,
      totalAmountPaise,
    };
  }

  if (o.financialSnapshot) {
    delete o.financialSnapshot.commissionAmountPaise;
    delete o.financialSnapshot.commissionPercentage;
    delete o.financialSnapshot.commissionRuleSource;
    delete o.financialSnapshot.commissionRuleId;
    delete o.financialSnapshot.commissionOverridden;
  }

  delete o.technicianAmount;
  delete o.technicianAmountPaise;
  delete o.commissionAmount;
  delete o.commissionPercentage;
  delete o.commissionOverridden;
  return attachSnapshotSummary(o, effectiveSnapshot || {}, { variant: "customer" });
};

export const getBookings = async (req, res) => {
  try {
    let filter = {};

    if (req.user.role === "Customer") {
      if (!req.user.userId || !mongoose.Types.ObjectId.isValid(req.user.userId)) {
        return res.status(401).json({ success: false, message: "Invalid token user", result: {} });
      }
      filter.customerId = req.user.userId;
    }

    if (req.user.role === "Technician") {
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
        return res.status(401).json({ success: false, message: "Invalid token profile", result: {} });
      }
      filter.technicianId = technicianProfileId;
    }

    if (req.user.role !== "Customer" && req.user.role !== "Technician" && req.user.role !== "Admin" && req.user.role !== "Owner") {
      return res.status(403).json({ success: false, message: "Access denied", result: {} });
    }

    // For Admin/Owner: no filter, shows all bookings (intended — admins see all).
    // For Customer/Technician: filtered by their ID (data isolation).

    const isStaff = req.user.role === "Admin" || req.user.role === "Owner";
    const query = ServiceBooking.find(filter)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("serviceId", "serviceName serviceType serviceCost serviceDiscountPercentage discountedPrice sellingPricePaise categoryId")
      .populate({
        path: "technicianId",
        select: "userId profileImage workStatus",
        populate: {
          path: "userId",
          select: "fname lname mobileNumber"
        }
      })
      .sort({ createdAt: -1 });
    // Admin/Owner read every booking: plain objects instead of full Mongoose
    // documents cut 10k bookings from ~18 s / 54 MB to ~1 s / 10 MB and stop the
    // request from blocking the event loop. Apps keep the hydrated response.
    const bookings = isStaff ? await query.lean() : await query;

    const result =
      req.user.role === "Customer"
        ? bookings.map(stripSensitiveFinancials)
        : bookings;

    return res.status(200).json({
      success: true,
      message: "Bookings fetched successfully",
      result,
    });
  } catch (error) {
    console.error("getBookings:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};

/* =====================================================
   GET BOOKING FOR (CUSTOMER)
===================================================== */

export const getCustomerBookings = async (req, res) => {
  // 📦 STABLE RESPONSE CONTRACT — every path returns the exact same shape:
  //   { success: bool, message: string, result: array, meta: {totalCount, page, limit, filtersApplied} }
  // `result` is ALWAYS an array (empty on error) — never {} / {error} / null,
  // so client model parsing can never break.
  // api-envelope-allow-dynamic-success: local helper always returns the full envelope.
  const envelope = (success, message, bookings = [], meta = {}) =>
    res.status(200).json({
      success,
      message,
      result: bookings,
      meta: {
        totalCount: meta.totalCount ?? 0,
        page: meta.page ?? 1,
        limit: meta.limit ?? 20,
        filtersApplied: meta.filtersApplied ?? {
          filter: "all",
          status: "all",
          paymentStatus: "all",
          bookingType: "all",
          search: null,
        },
      },
    });

  try {
    if (req.user?.role !== "Customer") {
      return envelope(false, "Customer access only");
    }
    if (!req.user.userId || !mongoose.Types.ObjectId.isValid(req.user.userId)) {
      return envelope(false, "Invalid token user");
    }

    const { status, paymentStatus, bookingType, search, page, limit, filter: filterParam } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
    const filtersApplied = {
      filter: filterParam || "all",
      status: status || "all",
      paymentStatus: paymentStatus || "all",
      bookingType: bookingType || "all",
      search: search || null,
    };
    const filter = { customerId: req.user.userId };

    // 1️⃣ Filter by Booking Status ("completed", "pending", "accepted", "in_progress", "cancelled", "active", "expired")
    if (status && typeof status === "string" && status.trim() !== "") {
      const trimmedStatus = status.trim().toLowerCase();
      if (trimmedStatus === "active") {
        filter.status = { $in: ["pending", "accepted", "on_the_way", "reached", "in_progress", "broadcasted"] };
      } else {
        filter.status = trimmedStatus;
      }
    }

    // 2️⃣ Filter by Payment Status ("paid", "unpaid", "pending", "refunded")
    if (paymentStatus && typeof paymentStatus === "string" && paymentStatus.trim() !== "") {
      const pStatus = paymentStatus.trim().toLowerCase();
      if (pStatus === "unpaid") {
        filter.paymentStatus = "pending";
      } else {
        filter.paymentStatus = pStatus;
      }
    }

    // 3️⃣ Filter by Booking Type ("instant", "schedule", "scheduled")
    if (bookingType && typeof bookingType === "string" && bookingType.trim() !== "") {
      const bType = bookingType.trim().toLowerCase();
      filter.bookingType = bType === "scheduled" ? "schedule" : bType;
    }

    // 3️⃣.5️⃣ Filter Tabs — friendly one-param filters for the "My Bookings" UI.
    // Takes precedence over status/paymentStatus above. Tab → query mapping:
    //   all              → no status filter
    //   completed_unpaid → status=completed + paymentStatus=pending
    //   paid             → paymentStatus=paid
    //   accepted         → accepted/on_the_way/reached/in_progress
    //   broadcasting     → pending/broadcasted (no tech yet)
    //   expired          → status=expired
    //   active           → any in-flight status + completed-but-unpaid
    const FILTER_TABS = {
      all: {},
      completed_unpaid: { status: "completed", paymentStatus: "pending" },
      paid: { paymentStatus: "paid" },
      accepted: {
        status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
      },
      broadcasting: {
        status: { $in: ["pending", "broadcasted"] },
      },
      expired: { status: "expired" },
      active: {
        $or: [
          { status: { $in: ["pending", "broadcasted", "accepted", "on_the_way", "reached", "in_progress"] } },
          { status: "completed", paymentStatus: "pending" },
        ],
      },
    };

    if (filterParam && typeof filterParam === "string" && FILTER_TABS[filterParam.trim().toLowerCase()]) {
      const tab = FILTER_TABS[filterParam.trim().toLowerCase()];
      delete filter.status;
      delete filter.paymentStatus;
      if (tab.$or) {
        filter.$or = filter.$or ? [...filter.$or, ...tab.$or] : [...tab.$or];
      } else {
        Object.assign(filter, tab);
      }
    }

    // 4️⃣ Search Query (Searches address, fault notes, payment order ID, or booking ID).
    // B-17 follow-up: literal-escaped (user text is not a regex pattern).
    if (search && typeof search === "string" && search.trim().length >= 2) {
      const searchTerm = search.trim();
      const searchRegex = containsRegex(searchTerm);
      const searchClauses = [
        { address: searchRegex },
        { faultProblem: searchRegex },
        { paymentOrderId: searchRegex },
      ];
      if (mongoose.Types.ObjectId.isValid(searchTerm)) {
        searchClauses.push({ _id: new mongoose.Types.ObjectId(searchTerm) });
      }
      // Merge with any $or already applied (e.g. the "active" tab)
      filter.$or = filter.$or ? [...filter.$or, ...searchClauses] : searchClauses;
    }

    // 5️⃣ Query Execution & Pagination
    const bookings = await ServiceBooking.find(filter)
      .populate("serviceId", "serviceName serviceType serviceCost serviceDiscountPercentage discountedPrice sellingPricePaise serviceImages description")
      .populate({
        path: "technicianId",
        select: "userId profileImage workStatus rating",
        populate: {
          path: "userId",
          select: "fname lname mobileNumber"
        }
      })
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum);

    const totalCount = await ServiceBooking.countDocuments(filter);

    // Never expose platform commission / technician earnings to the customer.
    const safeBookings = bookings.map(stripSensitiveFinancials);

    return envelope(true, totalCount > 0 ? "Customer booking history" : "No bookings found", safeBookings, {
      totalCount,
      page: pageNum,
      limit: limitNum,
      filtersApplied,
    });
  } catch (err) {
    console.error("getCustomerBookings Error:", err);
    // Never break the client — same envelope, empty result, message only.
    return envelope(false, "Failed to fetch bookings. Please try again.");
  }
};

/* =====================================================
   GET JOB FOR (TECHNICIAN)
===================================================== */

export const getTechnicianJobHistory = async (req, res) => {
  try {
    if (req.user?.role !== "Technician") {
      return res.status(403).json({
        success: false,
        message: "Access denied",
        result: {},
      });
    }

    const technicianProfileId = req.user?.technicianProfileId;
    if (!technicianProfileId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const technicianId = req.technician._id;
    const userId = req.technician.userId;
    // Check technician activation status
    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
      return res.status(200).json({
        success: true,
        message: activation.message,
        result: [],
      });
    }

    const jobs = await ServiceBooking.find({
      technicianId: { $in: [technicianId, userId] },
      status: { $in: ["completed", "cancelled"] },
    })
      .populate("customerId", "fname lname mobileNumber email")
      .populate("addressId")
      .populate("paymentId", "status totalPaise basePaise gstPaise tipPaise discountPaise paymentMethod paidAt")
      .populate({
        path: "serviceId",
        populate: { path: "categoryId" }
      })
      .sort({ updatedAt: -1 });

    // Remove baseAmount and add technicianAmount from service
    const filteredJobs = jobs.map(job => {
      const jobData = job.toObject ? job.toObject() : job;
      const { baseAmount, ...jobWithoutBaseAmount } = jobData;
      // Ensure technicianAmount is from service
      return {
        ...jobWithoutBaseAmount,
        quantity: Math.max(1, Math.floor(Number(jobData.quantity) || 1)),
        technicianAmount: jobData.serviceId?.technicianAmount || jobData.technicianAmount || 0,
      };
    });

    return res.status(200).json({
      success: true,
      message: "Job history fetched",
      result: filteredJobs,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
      result: { error: err.message },
    });
  }
};

/* =====================================================
   GET SINGLE BOOKING DETAIL (TECHNICIAN) — ITEM 3
===================================================== */
export const getTechnicianBookingDetail = async (req, res) => {
  try {
    const bookingId = req.params.id;
    const techProfileId = req.user?.technicianProfileId;
    const userId = req.user?.userId;
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", result: {} });
    }
    const booking = await ServiceBooking.findOne({
      _id: bookingId,
      technicianId: { $in: [techProfileId, userId].filter(Boolean) },
    })
      .populate("customerId", "fname lname mobileNumber")
      .populate("addressId")
      .populate("paymentId", "status totalAmountPaise baseAmountPaise gstAmountPaise tipAmountPaise paymentMethod paidAt")
      .populate({
        path: "serviceId",
        populate: { path: "categoryId" },
      })
      .lean();

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    }

    const { baseAmount, ...safe } = booking;
    return res.status(200).json({
      success: true,
      message: "Booking detail fetched",
      result: {
        ...safe,
        quantity: Math.max(1, Math.floor(Number(booking.quantity) || 1)),
        technicianAmount: booking.technicianAmount || booking.serviceId?.technicianAmount || 0,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message, result: {} });
  }
};


/* =====================================================
   GET CURRENT JOBS (TECHNICIAN & OWNER)
===================================================== */
export const getTechnicianCurrentJobs = async (req, res) => {
  try {
    const userRole = req.user?.role;

    // Validate role access
    if (userRole !== "Technician" && userRole !== "Owner" && userRole !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Technician, Owner, or Admin access only.",
        result: {},
      });
    }


    const query = {};

    // For Technician, we get profileId from token. For Owner, we return all current jobs.
    if (userRole === "Technician") {
      // Technician: Only their own jobs
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized. Technician profile not found.",
          result: {},
        });
      }

      // Check technician activation status
      const activation = await checkTechnicianActivation(technicianProfileId);
      if (!activation.isActive) {
        return res.status(200).json({
          success: true,
          message: activation.message,
          result: [],
        });
      }

      query.technicianId = technicianProfileId;
    }
    // If role is Owner: no additional filter, get all current jobs

    const jobs = await ServiceBooking.find({
      ...query,
      status: { $in: ["accepted", "ACCEPTED", "on_the_way", "reached", "in_progress"] },
    })
      .populate({
        path: "customerId",
        select: "fname lname mobileNumber email",
      })
      .populate({
        path: "technicianId",
        populate: {
          path: "userId",
          select: "fname lname mobileNumber email",
        },
        select: "userId profileImage locality workStatus",
      })
      .populate({
        path: "addressId",
        select: "name phone addressLine city state pincode latitude longitude",
      })
      .populate({
        path: "serviceId",
        populate: { path: "categoryId" }
      })
      .sort({ createdAt: -1 });

    // Format response for better readability
    const formattedJobs = jobs.map((job) => {
      const jobObj = job.toObject();

      // Format customer details
      const customer = jobObj.customerId
        ? {
          fname: jobObj.customerId.fname || "",
          lname: jobObj.customerId.lname || "",
          mobileNumber: jobObj.customerId.mobileNumber || "",
          email: jobObj.customerId.email || "",
        }
        : null;

      // Format technician details
      const technician = jobObj.technicianId
        ? {
          fname: jobObj.technicianId.userId?.fname || "",
          lname: jobObj.technicianId.userId?.lname || "",
          mobileNumber: jobObj.technicianId.userId?.mobileNumber || "",
          email: jobObj.technicianId.userId?.email || "",
          profileImage: jobObj.technicianId.profileImage || null,
          locality: jobObj.technicianId.locality || "",
          workStatus: jobObj.technicianId.workStatus || "",
        }
        : null;

      // Format service details
      const service = jobObj.serviceId || null;

      // Format address details
      let address = null;
      if (jobObj.addressId) {
        address = {
          name: jobObj.addressId.name || "",
          phone: jobObj.addressId.phone || "",
          addressLine: jobObj.addressId.addressLine || "",
          city: jobObj.addressId.city || "",
          state: jobObj.addressId.state || "",
          pincode: jobObj.addressId.pincode || "",
          //sk
          latitude: jobObj.addressId.latitude,
          longitude: jobObj.addressId.longitude,
        };
      } else if (jobObj.addressSnapshot) {
        address = {
          name: jobObj.addressSnapshot.name || "",
          phone: jobObj.addressSnapshot.phone || "",
          addressLine: jobObj.addressSnapshot.addressLine || "",
          city: jobObj.addressSnapshot.city || "",
          state: jobObj.addressSnapshot.state || "",
          pincode: jobObj.addressSnapshot.pincode || "",
          latitude: jobObj.addressSnapshot.latitude,
          longitude: jobObj.addressSnapshot.longitude,
        };
      }

      // Fallback to GeoJSON if needed
      if (address && (!address.latitude || !address.longitude) && jobObj.location?.coordinates) {
        address.longitude = jobObj.location.coordinates[0];
        address.latitude = jobObj.location.coordinates[1];
      }

      const responseData = {
        jobId: jobObj._id,
        ...buildJobScheduleFields(jobObj),
        quantity: Math.max(1, Math.floor(Number(jobObj.quantity) || 1)),
        status: normalizeBookingStatus(jobObj.status),
        customer,
        technician,
        service,
        address,
        createdAt: jobObj.createdAt,
        acceptedAt: jobObj.assignedAt,
        paymentStatus: jobObj.paymentStatus,
      };

      // Only include baseAmount for Owner role
      if (userRole !== "Technician") {
        responseData.baseAmount = jobObj.baseAmount;
      } else {
        responseData.technicianAmount = jobObj.serviceId?.technicianAmount || jobObj.technicianAmount || 0;
      }

      return responseData;
    });

    return res.status(200).json({
      success: true,
      message: `Active jobs fetched for ${userRole}`,
      result: formattedJobs,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
      result: { error: err.message },
    });
  }
};


/* =====================================================
   GET ALL ACCEPTED JOBS (TECHNICIAN & OWNER)
   Status: accepted → in_progress, newest first.
   Technician → own jobs. Owner/Admin → all jobs (optional technicianId).
===================================================== */
export const getAllAcceptedJobs = async (req, res) => {
  try {
    const userRole = req.user?.role;
    if (userRole !== "Technician" && userRole !== "Owner" && userRole !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Technician/Owner/Admin access only.",
        result: {},
      });
    }

    const query = { status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] } };

    if (userRole === "Technician") {
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized. Technician profile not found.",
          result: {},
        });
      }
      query.technicianId = technicianProfileId;
    } else if (req.query.technicianId) {
      if (!mongoose.Types.ObjectId.isValid(req.query.technicianId)) {
        return res.status(400).json({ success: false, message: "Invalid technician ID", result: {} });
      }
      query.technicianId = req.query.technicianId;
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));

    const [jobs, totalCount] = await Promise.all([
      ServiceBooking.find(query)
        .populate({ path: "customerId", select: "fname lname mobileNumber email" })
        .populate({
          path: "technicianId",
          populate: { path: "userId", select: "fname lname mobileNumber email" },
          select: "userId profileImage locality workStatus",
        })
        .populate({ path: "serviceId", populate: { path: "categoryId" } })
        .populate({ path: "addressId", select: "name phone addressLine city state pincode latitude longitude" })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      ServiceBooking.countDocuments(query),
    ]);

    const formattedJobs = jobs.map((job) => {
      const jobObj = job.toObject();
      const customer = jobObj.customerId
        ? { fname: jobObj.customerId.fname || "", lname: jobObj.customerId.lname || "", mobileNumber: jobObj.customerId.mobileNumber || "", email: jobObj.customerId.email || "" }
        : null;
      const technician = jobObj.technicianId
        ? { fname: jobObj.technicianId.userId?.fname || "", lname: jobObj.technicianId.userId?.lname || "", mobileNumber: jobObj.technicianId.userId?.mobileNumber || "", email: jobObj.technicianId.userId?.email || "", profileImage: jobObj.technicianId.profileImage || null, locality: jobObj.technicianId.locality || "" }
        : null;
      const address = jobObj.addressId
        ? { name: jobObj.addressId.name || "", phone: jobObj.addressId.phone || "", addressLine: jobObj.addressId.addressLine || "", city: jobObj.addressId.city || "", state: jobObj.addressId.state || "", pincode: jobObj.addressId.pincode || "", latitude: jobObj.addressId.latitude, longitude: jobObj.addressId.longitude }
        : (jobObj.addressSnapshot || null);
      if (address && (address.latitude == null || address.longitude == null) && jobObj.location?.coordinates) {
        address.longitude = jobObj.location.coordinates[0];
        address.latitude = jobObj.location.coordinates[1];
      }

      const responseData = {
        jobId: jobObj._id,
        ...buildJobScheduleFields(jobObj),
        quantity: Math.max(1, Math.floor(Number(jobObj.quantity) || 1)),
        status: normalizeBookingStatus(jobObj.status),
        customer,
        technician,
        service: jobObj.serviceId || null,
        address,
        createdAt: jobObj.createdAt,
        acceptedAt: jobObj.assignedAt,
        paymentStatus: jobObj.paymentStatus,
      };
      if (userRole !== "Technician") {
        responseData.baseAmount = jobObj.baseAmount;
        responseData.technicianAmount = jobObj.serviceId?.technicianAmount || jobObj.technicianAmount || 0;
      }
      return responseData;
    });

    return res.status(200).json({
      success: true,
      message: formattedJobs.length > 0 ? "Accepted jobs fetched" : "No accepted jobs found",
      result: formattedJobs,
      pagination: { page, limit, totalCount },
    });
  } catch (err) {
    console.error("getAllAcceptedJobs Error:", err);
    return res.status(500).json({ success: false, message: err.message, result: { error: err.message } });
  }
};

const formatScheduledJobPayload = (jobObj, userRole) => {
  const customer = jobObj.customerId
    ? { fname: jobObj.customerId.fname || "", lname: jobObj.customerId.lname || "", mobileNumber: jobObj.customerId.mobileNumber || "", email: jobObj.customerId.email || "" }
    : null;
  const technician = jobObj.technicianId
    ? { fname: jobObj.technicianId.userId?.fname || "", lname: jobObj.technicianId.userId?.lname || "", mobileNumber: jobObj.technicianId.userId?.mobileNumber || "", email: jobObj.technicianId.userId?.email || "", profileImage: jobObj.technicianId.profileImage || null, locality: jobObj.technicianId.locality || "" }
    : null;
  const address = jobObj.addressId
    ? { name: jobObj.addressId.name || "", phone: jobObj.addressId.phone || "", addressLine: jobObj.addressId.addressLine || "", city: jobObj.addressId.city || "", state: jobObj.addressId.state || "", pincode: jobObj.addressId.pincode || "", latitude: jobObj.addressId.latitude, longitude: jobObj.addressId.longitude }
    : (jobObj.addressSnapshot || null);
  if (address && (address.latitude == null || address.longitude == null) && jobObj.location?.coordinates) {
    address.longitude = jobObj.location.coordinates[0];
    address.latitude = jobObj.location.coordinates[1];
  }

  const responseData = {
    jobId: jobObj._id,
    ...buildJobScheduleFields(jobObj),
    quantity: Math.max(1, Math.floor(Number(jobObj.quantity) || 1)),
    status: normalizeBookingStatus(jobObj.status),
    customer,
    technician,
    service: jobObj.serviceId || null,
    address,
    createdAt: jobObj.createdAt,
    acceptedAt: jobObj.assignedAt,
    paymentStatus: jobObj.paymentStatus,
  };
  if (userRole !== "Technician") {
    responseData.baseAmount = jobObj.baseAmount;
    responseData.technicianAmount = jobObj.serviceId?.technicianAmount || jobObj.technicianAmount || 0;
  }
  return responseData;
};

/* =====================================================
   GET ACCEPTED SCHEDULED JOBS (TECHNICIAN & OWNER)
   Status: accepted → in_progress, bookingType: schedule.
   Technician → own jobs. Owner/Admin → all jobs (optional technicianId).
===================================================== */
export const getAcceptedScheduledJobs = async (req, res) => {
  try {
    const userRole = req.user?.role;
    if (userRole !== "Technician" && userRole !== "Owner" && userRole !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Technician/Owner/Admin access only.",
        result: {},
      });
    }

    const query = {
      bookingType: "schedule",
      status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
    };

    if (userRole === "Technician") {
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized. Technician profile not found.",
          result: {},
        });
      }
      query.technicianId = technicianProfileId;
    } else if (req.query.technicianId) {
      if (!mongoose.Types.ObjectId.isValid(req.query.technicianId)) {
        return res.status(400).json({ success: false, message: "Invalid technician ID", result: {} });
      }
      query.technicianId = req.query.technicianId;
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));

    const [jobs, totalCount] = await Promise.all([
      ServiceBooking.find(query)
        .populate({ path: "customerId", select: "fname lname mobileNumber email" })
        .populate({
          path: "technicianId",
          populate: { path: "userId", select: "fname lname mobileNumber email" },
          select: "userId profileImage locality workStatus",
        })
        .populate({ path: "serviceId", populate: { path: "categoryId" } })
        .populate({ path: "addressId", select: "name phone addressLine city state pincode latitude longitude" })
        .sort({ scheduledAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit),
      ServiceBooking.countDocuments(query),
    ]);

    const formattedJobs = jobs.map((job) => formatScheduledJobPayload(job.toObject(), userRole));

    return res.status(200).json({
      success: true,
      message: formattedJobs.length > 0 ? "Accepted scheduled jobs fetched" : "No accepted scheduled jobs found",
      result: formattedJobs,
      pagination: { page, limit, totalCount },
    });
  } catch (err) {
    console.error("getAcceptedScheduledJobs Error:", err);
    return res.status(500).json({ success: false, message: err.message, result: { error: err.message } });
  }
};

/* =====================================================
   GET SCHEDULED JOBS GROUPED BY DATE & TIME SLOT
   Technician → own jobs. Owner/Admin → all (optional technicianId).
==================================================== */
const SCHEDULED_ACTIVE_STATUSES = ["accepted", "on_the_way", "reached", "in_progress"];
const SCHEDULED_ALLOWED_STATUSES = new Set([
  ...SCHEDULED_ACTIVE_STATUSES,
  "pending",
  "broadcasted",
  "completed",
  "cancelled",
  "expired",
]);

const parseScheduledStatusFilter = (raw, { includeCompleted = false, includeCancelled = false } = {}) => {
  const values = String(raw || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  if (values.length) {
    const invalid = values.filter((value) => !SCHEDULED_ALLOWED_STATUSES.has(value));
    if (invalid.length) {
      return { error: `Invalid status: ${invalid.join(", ")}` };
    }
    return { statuses: [...new Set(values)] };
  }

  const statuses = [...SCHEDULED_ACTIVE_STATUSES];
  if (includeCompleted) statuses.push("completed");
  if (includeCancelled) statuses.push("cancelled", "expired");
  return { statuses };
};

export const getTechnicianScheduledCalendar = async (req, res) => {
  try {
    const userRole = req.user?.role;
    if (!["Technician", "Owner", "Admin"].includes(userRole)) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Technician/Owner/Admin access only.",
        result: {},
      });
    }

    await refreshSlotConfigIfStale();

    const now = new Date();
    const range = resolveCalendarRange({
      date: req.query.date,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      now,
      defaultDays: getScheduleDaysCount() + 1,
      maxDays: 31,
    });
    if (range.error) {
      return res.status(400).json({ success: false, message: range.error, result: {} });
    }

    const statusFilter = parseScheduledStatusFilter(req.query.status, {
      includeCompleted: String(req.query.includeCompleted || "").toLowerCase() === "true",
      includeCancelled: String(req.query.includeCancelled || "").toLowerCase() === "true",
    });
    if (statusFilter.error) {
      return res.status(400).json({ success: false, message: statusFilter.error, result: {} });
    }

    const query = {
      bookingType: "schedule",
      status: { $in: statusFilter.statuses },
      scheduledAt: { $gte: range.from, $lte: range.to },
    };

    if (userRole === "Technician") {
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized. Technician profile not found.",
          result: {},
        });
      }
      query.technicianId = technicianProfileId;
    } else if (req.query.technicianId) {
      if (!mongoose.Types.ObjectId.isValid(req.query.technicianId)) {
        return res.status(400).json({ success: false, message: "Invalid technician ID", result: {} });
      }
      query.technicianId = req.query.technicianId;
    } else if (String(req.query.includeUnassigned || "").toLowerCase() !== "true") {
      query.technicianId = { $ne: null };
    }

    const jobs = await ServiceBooking.find(query)
      .populate({ path: "customerId", select: "fname lname mobileNumber email" })
      .populate({
        path: "technicianId",
        populate: { path: "userId", select: "fname lname mobileNumber email" },
        select: "userId profileImage locality workStatus",
      })
      .populate({ path: "serviceId", populate: { path: "categoryId" } })
      .populate({ path: "addressId", select: "name phone addressLine city state pincode latitude longitude" })
      .sort({ scheduledAt: 1 })
      .limit(5000);

    const formattedJobs = jobs.map((job) => formatScheduledJobPayload(job.toObject(), userRole));
    const calendar = buildScheduledJobCalendar({
      jobs: formattedJobs,
      fromDate: range.fromDate,
      toDate: range.toDate,
      now,
      tz: BUSINESS_TIMEZONE,
      includeEmptySlots: String(req.query.includeEmptySlots || "").toLowerCase() !== "false",
    });

    return res.status(200).json({
      success: true,
      message: calendar.totalJobs > 0
        ? "Scheduled jobs fetched"
        : "No scheduled jobs found for the selected date range",
      result: calendar,
    });
  } catch (err) {
    console.error("getTechnicianScheduledCalendar Error:", err);
    return res.status(500).json({ success: false, message: err.message, result: { error: err.message } });
  }
};

/* =====================================================
   UPDATE BOOKING STATUS (TECHNICIAN)
===================================================== */
export const updateBookingStatus = async (req, res) => {
  try {
    const userRole = req.user?.role;

    const bookingId = req.params.id;
    const { status } = req.body;

    // 🔒 Validate ObjectId
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID format",
        result: {},
      });
    }

    const allowedStatus = [
      "on_the_way",
      "reached",
      "in_progress",
      "completed",
    ];

    if (!bookingId || !allowedStatus.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid status",
        result: {},
      });
    }

    const technicianProfileId = req.user?.technicianProfileId;
    let booking = await ServiceBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
        result: {},
      });
    }
    if (userRole !== "Technician") {
      return res.status(403).json({ success: false, message: "Only technician can update status", result: {} });
    }
    const accessError = completionAccessError(booking, technicianProfileId);
    if (accessError) {
      return res.status(accessError.statusCode || 403).json({ success: false, message: accessError.message, result: {} });
    }
    // Idempotent completion — checked BEFORE the transition table so a
    // post-payment "complete" call returns 200 instead of being told to
    // request another OTP (completed → completed is not a transition).
    if (status === "completed" && normalizeBookingStatus(booking.status) === "completed") {
      const completed = booking.toObject ? booking.toObject() : booking;
      return res.status(200).json({
        success: true,
        message: "Booking already completed",
        result: { ...completed, requiresCompletionOtp: false },
      });
    }
    // 🔒 Explicit transition table — the booking must be in a state that
    // allows moving to `status` (canonical state machine only).
    if (!canTransition(booking.status, status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot move booking from "${booking.status}" to "${status}"`,
        result: {},
      });
    }
    // 🔒 Completion requires customer OTP verification. The direct
    // completed transition is closed BEFORE any state write — use POST
    // /api/technician/booking/:id/verify-completion-otp instead.
    if (status === "completed") {
      return res.status(409).json({
        success: false,
        message: "Service completion requires customer OTP verification. Request an OTP, then verify it.",
        result: { code: "COMPLETION_OTP_REQUIRED", requiresCompletionOtp: true },
      });
    }
    // Check technician approval status
    const technician = await TechnicianProfile.findById(technicianProfileId);
    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }
    if (!technician.profileComplete) {
      return res.status(403).json({
        success: false,
        message: "Please complete your profile first",
        result: { profileComplete: false },
      });
    }

    // Check technician activation status (KYC + Bank + Training)
    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
      return res.status(403).json({
        success: false,
        message: activation.message,
        result: {},
      });
    }

    // P17 #8: a before photo is mandatory before work can start.
    if (status === "in_progress" && !booking.workImages?.beforeImage) {
      return res.status(400).json({
        success: false,
        code: "BEFORE_IMAGE_REQUIRED",
        message: "Take the before photo before starting work",
        result: {},
      });
    }

    // Check workStatus
    if (technician.workStatus !== "approved") {
      return res.status(403).json({
        success: false,
        message: "Your account must be approved by owner before working. Status: " + technician.workStatus,
        result: { workStatus: technician.workStatus },
      });
    }
    if (booking.bookingType === "schedule") {
      const slot = booking.slotKey
        ? { slotStartAt: booking.slotStartAt }
        : getSlotForTime(booking.scheduledAt);
      const slotStartAt = slot?.slotStartAt ? new Date(slot.slotStartAt) : new Date(booking.scheduledAt);
      const now = new Date();
      if (status === "on_the_way" && now.getTime() < slotStartAt.getTime() - 35 * 60 * 1000) {
        return res.status(409).json({
          success: false,
          message: "You can start travel at most 35 minutes before the slot begins.",
          code: "TOO_EARLY_FOR_SLOT",
          result: { slotStartAt },
        });
      }
      if (status === "in_progress" && now.getTime() < slotStartAt.getTime()) {
        return res.status(409).json({
          success: false,
          message: "You cannot start the service before the slot begins.",
          code: "SLOT_NOT_STARTED",
          result: { slotStartAt },
        });
      }
    }

    // GF1: "reached" needs proof of presence. Use the fix the app sends with
    // the tap, else a recent server-side fix; refuse when neither exists or the
    // technician is outside the arrival radius. Feeds no-show and late-fee rules.
    if (status === "reached" && ARRIVAL_GEOFENCE_ENFORCED && booking.location?.coordinates?.length === 2) {
      const bodyLat = Number(req.body?.latitude);
      const bodyLng = Number(req.body?.longitude);
      let techPoint = null;
      if (Number.isFinite(bodyLat) && Number.isFinite(bodyLng) && Math.abs(bodyLat) <= 90 && Math.abs(bodyLng) <= 180) {
        techPoint = { latitude: bodyLat, longitude: bodyLng };
      } else if (
        technician.location?.coordinates?.length === 2 &&
        technician.locationUpdatedAt &&
        Date.now() - new Date(technician.locationUpdatedAt).getTime() <= ARRIVAL_GPS_MAX_AGE_SECONDS * 1000
      ) {
        techPoint = { latitude: technician.location.coordinates[1], longitude: technician.location.coordinates[0] };
      }
      if (!techPoint) {
        return res.status(409).json({
          success: false,
          code: "ARRIVAL_LOCATION_REQUIRED",
          message: "Turn on location so we can confirm you have reached the customer, then try again.",
          result: { code: "ARRIVAL_LOCATION_REQUIRED" },
        });
      }
      const distanceMeters = Math.round(
        haversineMeters(techPoint, {
          latitude: booking.location.coordinates[1],
          longitude: booking.location.coordinates[0],
        })
      );
      if (distanceMeters > ARRIVAL_GEOFENCE_METERS) {
        return res.status(409).json({
          success: false,
          code: "ARRIVAL_TOO_FAR",
          message: `You are about ${distanceMeters} m from the customer. Mark Reached when you are within ${ARRIVAL_GEOFENCE_METERS} m.`,
          result: { code: "ARRIVAL_TOO_FAR", distanceMeters, radiusMeters: ARRIVAL_GEOFENCE_METERS },
        });
      }
    }

    // 🔒 Optimistic concurrency: bump version atomically and key the update on
    // the version we loaded. A concurrent status write changes the version and
    // makes this a no-op (modifiedCount 0) instead of silently overwriting a
    // newer state. The caller must reload and retry.
    // Legacy documents created before the `version` field existed have no
    // version — we match those via $exists:false so the update still works
    // (best-effort; fully safe only for versioned documents).
    const statusSet = { status };
    if (status === "on_the_way" || status === "completed" || status === "reached" || status === "in_progress") {
      statusSet.autoCancelAt = null; // Disable auto-cancel once technician starts moving or completes
    }
    if (status === "on_the_way") statusSet.onTheWayAt = new Date();
    if (status === "reached") statusSet.reachedAt = new Date();
    if (status === "in_progress") statusSet.inProgressAt = new Date();
    if (status === "completed") {
      statusSet.completedAt = new Date();
      statusSet.assignmentStatus = "released";
    }
    const versionPredicate = booking.version == null
      ? { _id: booking._id, version: { $exists: false } }
      : { _id: booking._id, version: booking.version };
    const statusUpdate = await ServiceBooking.updateOne(versionPredicate, {
      $set: statusSet,
      $inc: { version: 1 },
    });
    if (statusUpdate.modifiedCount !== 1) {
      return res.status(409).json({
        success: false,
        message: "Booking was updated by another request. Please reload and retry.",
        result: {},
      });
    }
    // NOTE: the `completed` transition is closed above (409 → verify-completion-otp).
    // Post-commit side effects for verified completion live in
    // fireBookingCompletedSideEffects and are invoked only from
    // verifyCompletionOtp below — never from this generic path.

    // Re-fetch booking with service details to include technicianAmount
    const updatedBooking = await ServiceBooking.findById(booking._id)
      .populate("serviceId", "serviceName serviceType technicianAmount");

    // Remove baseAmount and include technicianAmount from service
    const bookingData = updatedBooking.toObject ? updatedBooking.toObject() : updatedBooking;
    const { baseAmount, ...bookingWithoutBaseAmount } = bookingData;
    bookingWithoutBaseAmount.technicianAmount = bookingData.serviceId?.technicianAmount || bookingData.technicianAmount || 0;

    const statusEventMap = {
      on_the_way: SOCKET_EVENTS.TECHNICIAN_STARTED_TRAVEL,
      reached: SOCKET_EVENTS.BOOKING_ARRIVED,
      in_progress: SOCKET_EVENTS.BOOKING_STARTED,
      completed: SOCKET_EVENTS.BOOKING_COMPLETED,
    };
    emitAdminDashboardEvent(statusEventMap[status] || SOCKET_EVENTS.BOOKING_STARTED, {
      bookingId: String(booking._id),
      districtId: booking.districtId ? String(booking.districtId) : null,
      status,
    });

    // 📱 Customer live status — canonical event + legacy aliases so the
    // booking detail screen updates without a manual refresh.
    try {
      const technicianForEvent = await TechnicianProfile.findById(technicianProfileId)
        .select("userId profileImage rating")
        .populate({ path: "userId", select: "fname lname mobileNumber" })
        .lean();
      emitBookingStatusToCustomer({
        io: req.io,
        booking: updatedBooking,
        status,
        technician: technicianForEvent,
        extra: {
          districtId: booking.districtId ? String(booking.districtId) : null,
          slotStartAt: booking.slotStartAt || null,
        },
      });
    } catch (emitErr) {
      console.error("updateBookingStatus customer emit error:", emitErr.message);
    }

    return res.status(200).json({
      success: true,
      message: "Status updated",
      result: bookingWithoutBaseAmount,
    });
  } catch (error) {
    console.error("updateBookingStatus:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};

/* =====================================================
   SERVICE COMPLETION OTP (TECHNICIAN + CUSTOMER)
   Customer-confirmed completion — Checkpoint C.
   Responses never contain OTP, hash, pepper, phone, or provider payload.
===================================================== */
const completionOtpErrorResult = (error) => ({
  ...(error.code ? { code: error.code } : {}),
  ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
  ...(error.details && typeof error.details === "object" ? error.details : {}),
});

export const requestCompletionOtp = async (req, res) => {
  try {
    const result = await requestCompletionOtpService({
      bookingId: req.params.id,
      technicianProfileId: req.user?.technicianProfileId,
      io: req.io,
    });
    return res.status(200).json({ success: true, message: "Completion verification requested.", result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: completionOtpErrorResult(error),
    });
  }
};

export const resendCompletionOtp = async (req, res) => {
  try {
    const result = await resendCompletionOtpService({
      bookingId: req.params.id,
      technicianProfileId: req.user?.technicianProfileId,
      io: req.io,
    });
    return res.status(200).json({ success: true, message: "Completion OTP resent.", result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: completionOtpErrorResult(error),
    });
  }
};

export const verifyCompletionOtp = async (req, res) => {
  try {
    const { booking, generation } = await verifyCompletionOtpService({
      bookingId: req.params.id,
      technicianProfileId: req.user?.technicianProfileId,
      otp: req.body?.otp,
    });
    // Existing post-commit side effects (settlement attempt + notifications),
    // exactly once — the transaction above already flipped the booking.
    await fireBookingCompletedSideEffects(booking, req.user?.technicianProfileId, req.io);
    await releaseScheduledSlot({ bookingId: booking._id, reason: "completed" }).catch((releaseErr) => {
      console.error("completion slot release failed:", releaseErr.message);
    });
    const updatedBooking = await ServiceBooking.findById(booking._id)
      .populate("serviceId", "serviceName serviceType technicianAmount");
    return res.status(200).json({
      success: true,
      message: "Service completion verified.",
      result: {
        bookingId: String(booking._id),
        verificationStatus: "verified",
        requiresCompletionOtp: false,
        generation,
        booking: updatedBooking,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: completionOtpErrorResult(error),
    });
  }
};

export const getCompletionStatus = async (req, res) => {
  try {
    const role = req.user?.role;
    const result = await getCompletionStatusService({
      bookingId: req.params.id,
      technicianProfileId: role === "Technician" ? req.user?.technicianProfileId : null,
      customerId: role === "Customer" ? req.user?.userId : null,
      isAdmin: role === "Admin" || role === "Owner",
    });
    return res.status(200).json({ success: true, message: "Completion status.", result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, result: {} });
  }
};

/* =====================================================
   UPLOAD WORK IMAGES (TECHNICIAN)
===================================================== */
export const uploadWorkImages = async (req, res) => {
  try {
    if (req.user?.role !== "Technician") {
      return res.status(403).json({ success: false, message: "Technician access only", result: {} });
    }

    const bookingId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID format", result: {} });
    }

    const technicianProfileId = req.user?.technicianProfileId;
    if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
      return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    }

    if (!req.files || Object.keys(req.files).length === 0) {
      return res.status(400).json({ success: false, message: "Work images are required", result: {} });
    }

    const booking = await ServiceBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    }

    const accessError = completionAccessError(booking, technicianProfileId);
    if (accessError) {
      return res.status(accessError.statusCode || 403).json({ success: false, message: accessError.message, result: {} });
    }

    if (booking.status === "completed") {
      return res.status(400).json({ success: false, message: "Completed booking cannot be updated", result: {} });
    }

    const nextImages = booking.workImages ? { ...booking.workImages } : { beforeImage: null, afterImage: null };
    if (req.files.beforeImage?.[0]?.path) {
      nextImages.beforeImage = req.files.beforeImage[0].path;
    }
    if (req.files.afterImage?.[0]?.path) {
      nextImages.afterImage = req.files.afterImage[0].path;
    }

    if (!nextImages.beforeImage && !nextImages.afterImage) {
      return res.status(400).json({ success: false, message: "Work images are required", result: {} });
    }

    booking.workImages = nextImages;
    await booking.save();

    // Re-fetch booking with service details to include technicianAmount
    const updatedBooking = await ServiceBooking.findById(booking._id)
      .populate("serviceId", "serviceName serviceType technicianAmount");

    // Remove baseAmount and include technicianAmount from service
    const bookingData = updatedBooking.toObject ? updatedBooking.toObject() : updatedBooking;
    const { baseAmount, ...bookingWithoutBaseAmount } = bookingData;
    bookingWithoutBaseAmount.technicianAmount = bookingData.serviceId?.technicianAmount || bookingData.technicianAmount || 0;

    return res.status(200).json({
      success: true,
      message: "Work images uploaded successfully",
      result: bookingWithoutBaseAmount,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};


/* =====================================================
   CUSTOMER NO-SHOW (TECHNICIAN REPORT + CUSTOMER RESPONSE)
===================================================== */
const confirmCustomerNoShow = async ({ booking, now = new Date() }) => {
  const techAmountPaise = Number(booking.financialSnapshot?.technicianAmountPaise) || 0;
  const totalPaise = Number(booking.financialSnapshot?.totalAmountPaise) || 0;
  const rawCompensation = Math.round(
    techAmountPaise * (CUSTOMER_NO_SHOW_COMPENSATION_PERCENT / 100)
  );
  const compensationPaise = CUSTOMER_NO_SHOW_COMPENSATION_ENABLED
    ? Math.min(
        totalPaise > 0 ? totalPaise : rawCompensation,
        Math.max(CUSTOMER_NO_SHOW_MIN_COMPENSATION_PAISE, rawCompensation)
      )
    : 0;

  const updated = await ServiceBooking.findOneAndUpdate(
    {
      _id: booking._id,
      customerNoShowStatus: "awaiting_customer",
    },
    {
      $set: {
        customerNoShowStatus: "confirmed",
        customerNoShowConfirmedAt: now,
        customerNoShowCompensationPaise: compensationPaise,
        customerNoShowCompensationStatus: compensationPaise > 0 ? "recorded" : "none",
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  );

  if (updated?.technicianId) {
    await TechnicianProfile.updateOne(
      { _id: updated.technicianId },
      { $inc: { customerNoShowConfirmedCount: 1 } }
    );
  }
  return updated;
};

export const reportCustomerNoShow = async (req, res) => {
  try {
    if (req.user?.role !== "Technician") {
      return res.status(403).json({ success: false, message: "Technician access only", result: {} });
    }
    const { id } = req.params;
    const technicianProfileId = req.user?.technicianProfileId;
    const callLogId = typeof req.body?.callLogId === "string" ? req.body.callLogId.trim() : "";
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking id", result: {} });
    }
    if (!callLogId) {
      return res.status(400).json({
        success: false,
        code: "CALL_LOG_REQUIRED",
        message: "A system-logged masked call attempt is required before reporting a customer no-show.",
        result: {},
      });
    }

    const booking = await ServiceBooking.findById(id);
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    if (String(booking.technicianId) !== String(technicianProfileId)) {
      return res.status(403).json({ success: false, message: "Not your booking", result: {} });
    }
    if (!["accepted", "on_the_way", "reached"].includes(normalizeBookingStatus(booking.status))) {
      return res.status(409).json({ success: false, message: "No-show can only be reported after reaching the location.", result: {} });
    }
    if (!booking.reachedAt) {
      return res.status(409).json({ success: false, message: "Mark the booking as reached before reporting a no-show.", result: {} });
    }
    if (booking.customerNoShowStatus === "awaiting_customer" || booking.customerNoShowStatus === "confirmed") {
      return res.status(409).json({ success: false, message: "A no-show claim is already open for this booking.", result: {} });
    }

    let callLog;
    try {
      callLog = await getCallLogForNoShow({
        callLogId,
        bookingId: booking._id,
        technicianId: technicianProfileId,
      });
    } catch (callError) {
      return res.status(callError.statusCode || 400).json({
        success: false,
        code: callError.code || "CALL_LOG_INVALID",
        message: callError.message,
        result: {},
      });
    }
    if (booking.reachedAt && new Date(callLog.createdAt).getTime() < new Date(booking.reachedAt).getTime() - 60000) {
      return res.status(400).json({
        success: false,
        code: "CALL_LOG_BEFORE_REACHED",
        message: "The call attempt must be made after you mark the booking as reached.",
        result: {},
      });
    }

    const now = new Date();
    const waitedMinutes = (now.getTime() - new Date(booking.reachedAt).getTime()) / 60000;
    if (waitedMinutes < CUSTOMER_NO_SHOW_WAIT_MINUTES) {
      return res.status(409).json({
        success: false,
        code: "NO_SHOW_WAIT_NOT_MET",
        message: `Wait at least ${CUSTOMER_NO_SHOW_WAIT_MINUTES} minutes after reaching the location.`,
        result: { waitedMinutes: Math.floor(waitedMinutes) },
      });
    }

    const technician = await TechnicianProfile.findById(technicianProfileId).select("location");
    const distance = technician?.location?.coordinates && booking.location?.coordinates
      ? haversineMeters(
          { latitude: technician.location.coordinates[1], longitude: technician.location.coordinates[0] },
          { latitude: booking.location.coordinates[1], longitude: booking.location.coordinates[0] }
        )
      : null;
    if (distance == null || distance > CUSTOMER_NO_SHOW_GEOFENCE_METERS) {
      return res.status(409).json({
        success: false,
        code: "NO_SHOW_GEOFENCE_FAILED",
        message: `You must be within ${CUSTOMER_NO_SHOW_GEOFENCE_METERS}m of the customer location to report a no-show.`,
        result: { distanceMeters: distance },
      });
    }

    const responseDeadline = new Date(now.getTime() + CUSTOMER_NO_SHOW_RESPONSE_MINUTES * 60 * 1000);
    const updated = await ServiceBooking.findOneAndUpdate(
      {
        _id: id,
        technicianId: technicianProfileId,
        customerNoShowStatus: { $in: ["none", "rejected"] },
      },
      {
        $set: {
          customerNoShowStatus: "awaiting_customer",
          customerNoShowReportedAt: now,
          customerNoShowResponseDeadline: responseDeadline,
        },
        $push: {
          customerNoShowCallAttempts: {
            callLogId: String(callLog._id),
            provider: callLog.provider,
            attemptedAt: callLog.startedAt || callLog.createdAt || now,
            durationSeconds: Math.max(0, Number(callLog.durationSeconds) || 0),
          },
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    );
    if (!updated) {
      return res.status(409).json({ success: false, message: "No-show claim could not be opened. Refresh and retry.", result: {} });
    }

    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const recentReports = await ServiceBooking.countDocuments({
      technicianId: technicianProfileId,
      customerNoShowReportedAt: { $gte: thirtyDaysAgo },
    });
    await TechnicianProfile.updateOne(
      { _id: technicianProfileId },
      {
        $inc: { customerNoShowReportCount: 1 },
        $set: { reliabilityReviewRequired: recentReports >= 3 },
      }
    );

    if (req.io) {
      req.io.to(`customer_${updated.customerId}`).emit("customer_no_show_reported", {
        bookingId: updated._id,
        responseDeadline,
        message: "Your technician reported that you were not available. Please respond within 10 minutes.",
      });
    }
    emitAdminDashboardEvent(SOCKET_EVENTS.CUSTOMER_NO_SHOW_REPORTED, {
      bookingId: String(updated._id),
      districtId: updated.districtId ? String(updated.districtId) : null,
    });
    const { sendPushNotification } = await import("../Utils/sendNotification.js");
    await sendPushNotification(updated.customerId.toString(), {
      title: "Technician waiting",
      body: CUSTOMER_NO_SHOW_RESPONSE_MINUTES > 0
        ? `Your technician reported you were not available. Please respond within ${CUSTOMER_NO_SHOW_RESPONSE_MINUTES} minutes.`
        : "Your technician waited at your location and could not reach you. The booking is marked as a no-show and will be reviewed.",
      data: { bookingId: String(updated._id), type: "CUSTOMER_NO_SHOW_RESPONSE" },
    }, { recipientType: "customer" }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: CUSTOMER_NO_SHOW_RESPONSE_MINUTES > 0
        ? `No-show reported. The customer has ${CUSTOMER_NO_SHOW_RESPONSE_MINUTES} minutes to respond.`
        : "No-show reported. The booking is marked as a no-show and sent for admin review.",
      result: {
        bookingId: updated._id,
        customerNoShowStatus: updated.customerNoShowStatus,
        responseDeadline,
        responseWindowMinutes: CUSTOMER_NO_SHOW_RESPONSE_MINUTES,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};

export const respondToCustomerNoShow = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only", result: {} });
    }
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking id", result: {} });
    }
    const booking = await ServiceBooking.findOne({ _id: id, customerId: req.user.userId });
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    if (booking.customerNoShowStatus !== "awaiting_customer") {
      return res.status(409).json({ success: false, message: "There is no open no-show claim for this booking.", result: {} });
    }

    const available = req.body?.available !== false;
    const now = new Date();
    if (available) {
      const updated = await ServiceBooking.findOneAndUpdate(
        { _id: id, customerNoShowStatus: "awaiting_customer" },
        {
          $set: {
            customerNoShowStatus: "rejected",
            customerNoShowResponseDeadline: null,
          },
          $inc: { version: 1 },
        },
        { returnDocument: "after" }
      );
      if (req.io && booking.technicianId) {
        req.io.to(`technician_${booking.technicianId}`).emit("customer_no_show_response", {
          bookingId: id,
          available: true,
          message: "Customer responded that they are available.",
        });
      }
      return res.status(200).json({
        success: true,
        message: "Response recorded. The technician has been told you are available.",
        result: { bookingId: id, customerNoShowStatus: updated?.customerNoShowStatus || "rejected" },
      });
    }

    const updated = await confirmCustomerNoShow({ booking, now });
    if (!updated) {
      return res.status(409).json({ success: false, message: "Claim was already resolved. Refresh and retry.", result: {} });
    }
    if (req.io && updated.technicianId) {
      req.io.to(`technician_${updated.technicianId}`).emit("customer_no_show_confirmed", {
        bookingId: id,
        compensationStatus: updated.customerNoShowCompensationStatus,
      });
    }
    emitAdminDashboardEvent(SOCKET_EVENTS.CUSTOMER_NO_SHOW_CONFIRMED, {
      bookingId: String(id),
      districtId: updated.districtId ? String(updated.districtId) : null,
      compensationStatus: updated.customerNoShowCompensationStatus,
    });
    return res.status(200).json({
      success: true,
      message: "No-show confirmed. Compensation is recorded for admin review; no automatic payout is made.",
      result: {
        bookingId: id,
        customerNoShowStatus: updated.customerNoShowStatus,
        compensationPaise: updated.customerNoShowCompensationPaise,
        compensationStatus: updated.customerNoShowCompensationStatus,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};

/* =====================================================
   CANCEL BOOKING (CUSTOMER)
===================================================== */
export const cancelBooking = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const booking = await ServiceBooking.findById(id);
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

    if (req.user.role !== "Customer" || booking.customerId.toString() !== req.user.userId.toString()) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    if (booking.status === "cancelled" || booking.status === "completed") {
      return res.status(400).json({ success: false, message: "Booking cannot be cancelled in current status" });
    }
    if (booking.status === "in_progress") {
      return res.status(409).json({
        success: false,
        code: "CANCELLATION_CLOSED",
        message: "Service work has already started. Contact support for assistance.",
        result: { status: booking.status },
      });
    }

    const now = new Date();

    // Policy-driven fee — computed from the booking's policy snapshot (or the
    // current published policy for legacy bookings). Technician-late and
    // technician-fault cancellations are always free.
    const quote = await computeCancellationQuote({ booking, now });
    const feePaise = quote.feePaise;
    const fee = paiseToRupees(feePaise);

    // 🎯 ATOMIC CANCEL CLAIM — only one cancellation can win. Status must be
    // cancellable per the canonical transition table and not already cancelled.
    // H17: the claim additionally pins the status (and technician assignment)
    // observed at fee-computation time, so a concurrent accept/arrive between
    // the read and the claim cannot silently misprice the fee — the customer
    // retries and the fee is recomputed from fresh state.
    const cancelled = await ServiceBooking.findOneAndUpdate(
      {
        _id: id,
        status: booking.status,
        cancellationStatus: "active",
        technicianId: booking.technicianId,
      },
      {
        $set: {
          status: "cancelled",
          cancelledBy: "customer",
          cancelledAt: now,
          reacceptEligible: false,
          cancelReason: reason || "customer_cancel",
          cancellationStatus: "customer_cancelled",
          cancellationFee: fee,
          cancellationFeePaise: feePaise,
          cancellationFeeRule: quote.rule,
          cancellationFeeComputedAt: now,
          // Recorded fees are NOT collected revenue until the owner marks them
          // collected; the cancellation management screen closes that loop.
          cancellationFeeStatus: feePaise > 0 ? "not_collected" : "waived",
          assignmentStatus: "released",
          autoCancelAt: null,
          "scheduledPool.adminReviewStatus": "closed",
          "scheduledPool.overdueAt": now,
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    );

    if (!cancelled) {
      return res.status(409).json({ success: false, message: "Booking cannot be cancelled in its current state" });
    }
    await closeActiveChallengesForBooking(id, { to: "cancelled" }).catch((cleanupErr) => {
      console.error("cancelBooking challenge cleanup failed:", cleanupErr.message);
    });

    await releaseScheduledSlot({ bookingId: id, reason: "customer_cancel" }).catch((releaseErr) => {
      console.error("cancelBooking slot release failed:", releaseErr.message);
    });

    // Release the technician's assignment history + expire pending offers
    if (cancelled.technicianId) {
      await ServiceBooking.updateOne(
        { _id: id },
        {
          $push: {
            assignmentAttempts: {
              technicianId: cancelled.technicianId,
              attemptNumber: (cancelled.assignmentAttempts?.length || 0) + 1,
              status: "released",
              acceptedAt: cancelled.assignedAt || null,
              releasedAt: now,
              releaseReason: "customer_cancel",
            },
          },
        }
      );
    }
    await JobBroadcast.updateMany(
      { bookingId: id, status: "sent" },
      { $set: { status: "expired" } }
    );
    await TechnicianBookingOffer.updateMany(
      { bookingId: id, decision: "offered" },
      { $set: { decision: "superseded" } }
    );
    await DispatchOutbox.updateMany(
      { bookingId: id, status: { $in: ["pending", "inflight"] } },
      { $set: { status: "done", completedAt: now, lastError: "customer_cancel" } }
    );

    // Notify the assigned technician (if any) that the job was cancelled
    if (cancelled.technicianId) {
      const code = String(id).slice(-6).toUpperCase();
      if (req.io) {
        const cancelPayload = {
          bookingId: String(id),
          bookingCode: code,
          cancelledBy: "customer",
          message: `Booking ${code} was cancelled by the customer. Do not travel to this job.`,
          type: "BOOKING_CANCELLED",
        };
        req.io.to(`technician_${cancelled.technicianId}`).emit("job_cancelled_by_customer", cancelPayload);
        req.io.to(`technician_${cancelled.technicianId}`).emit(SOCKET_EVENTS.BOOKING_CANCELLED, cancelPayload);
        // RT4: drop the job card at once instead of waiting for the next poll.
        emitJobsChanged(req.io, cancelled.technicianId, { action: "booking_cancelled_by_customer", bookingId: id });
      }
      await notify({
        eventType: "JOB_CANCELLED_BY_CUSTOMER",
        recipientId: cancelled.technicianId,
        recipientType: "technician",
        data: {
          bookingId: String(id),
          bookingCode: code,
          bookingType: cancelled.bookingType || "instant",
          reason: reason || "Customer cancelled",
          cancelledBy: "customer",
        },
        source: { type: "booking", id: String(id) },
        idempotencyKey: `customer_cancel:${id}:tech:${cancelled.technicianId}`,
      }).catch(() => {});
      // Immediate high-priority FCM push so closed/background technician apps receive it at once.
      try {
        const { sendNotificationToUser } = await import("../Utils/sendNotification.js");
        const techProfile = await TechnicianProfile.findById(cancelled.technicianId)
          .select("userId")
          .lean();
        if (techProfile?.userId) {
          await sendNotificationToUser(
            techProfile.userId,
            "Booking Cancelled by Customer",
            `Booking ${code} was cancelled by the customer. Do not travel to this job.`,
            {
              eventType: "JOB_CANCELLED_BY_CUSTOMER",
              type: "JOB_CANCELLED_BY_CUSTOMER",
              bookingId: String(id),
              bookingCode: String(code),
              cancelledBy: "customer",
            },
            { priority: "high", channelId: "righttouch_job_offers" }
          );
        }
      } catch (pushErr) {
        console.error("cancelBooking immediate tech push failed:", pushErr?.message);
      }
    }
    if (req.io) {
      // RT4: live admin feed for customer cancellations.
      req.io.to("admin_dashboard").emit("booking_cancelled", {
        bookingId: String(id),
        cancelledBy: "customer",
        reason: reason || "customer_cancel",
        technicianId: cancelled.technicianId ? String(cancelled.technicianId) : null,
      });
      emitBookingStatusToCustomer({
        io: req.io,
        booking: cancelled,
        status: "cancelled",
        extra: { cancelReason: "customer_cancel" },
      });
    }

    let settlement = null;
    let settlementFailed = false;
    try {
      settlement = await settleCancellationPayment({
        booking: cancelled,
        feePaise,
        reason: "customer_cancellation",
      });
    } catch (settlementError) {
      settlementFailed = true;
      console.error("cancelBooking settlement failed:", settlementError.message);
      await ServiceBooking.updateOne(
        { _id: id, cancellationSettlementAt: null },
        { $set: { cancellationRefundStatus: "retry_pending" } }
      ).catch(() => {});
    }

    const refundAmountPaise = settlement?.refundAmountPaise || 0;
    const refundAmount = paiseToRupees(refundAmountPaise);
    const refundQueued = ["executing", "processed", "draft", "verified", "approved"].includes(
      settlement?.status
    );

    let message = "Booking cancelled successfully.";
    if (feePaise > 0 && refundAmountPaise > 0 && refundQueued) {
      message = `Booking cancelled. A cancellation fee of ₹${fee} applies and ₹${refundAmount} will be refunded to your original payment method.`;
    } else if (feePaise > 0) {
      message = `Booking cancelled. A cancellation fee of ₹${fee} has been noted on your account.`;
    } else if (refundAmountPaise > 0 && refundQueued) {
      message = `Booking cancelled. ₹${refundAmount} will be refunded to your original payment method.`;
    } else if (settlementFailed) {
      message = "Booking cancelled. Any refund due will be processed automatically; no action is needed.";
    }

    return res.status(200).json({
      success: true,
      message,
      result: {
        bookingId: cancelled._id,
        bookingType: quote.bookingType,
        cancellationFee: fee,
        cancellationFeePaise: feePaise,
        cancellationFeeRule: quote.rule,
        cancellationFeeStatus: settlement?.feeStatus || cancelled.cancellationFeeStatus,
        refundAmountPaise,
        refundAmount,
        cancellationRefundStatus: settlementFailed
          ? "retry_pending"
          : settlement?.refundStatus || null,
        settlementPending: settlementFailed,
        policyVersion: quote.policyVersion,
        status: "cancelled"
      }
    });
  } catch (error) {
    console.error("cancelBooking Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   TECHNICIAN CANCEL BOOKING (PENALTY ₹200 + RE-DISPATCH)
===================================================== */
/* P17 #13: what a technician cancel would cost, shown before confirming. */
export const getTechnicianCancelQuote = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking id" });
    }
    const booking = await ServiceBooking.findById(req.params.id).lean();
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    if (String(booking.technicianId) !== String(techId)) {
      return res.status(403).json({ success: false, message: "Not authorized for this booking" });
    }
    const reasonCode = String(req.query.reasonCode || "").trim().toLowerCase();
    const quote = await computeTechnicianCancelPenalty({ booking, techId, reasonCode });
    return res.json({ success: true, message: "Cancellation quote", result: quote });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const technicianCancelBooking = async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking id" });
  }
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const reasonCode = String(req.body?.reasonCode || req.body?.reason || "").trim().toLowerCase();
    const techId = req.user.technicianProfileId;

    const booking = await ServiceBooking.findById(id).session(session);
    if (!booking) {
      await session.abortTransaction();
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    if (booking.technicianId?.toString() !== techId?.toString()) {
      await session.abortTransaction();
      return res.status(403).json({ success: false, message: "Not authorized to cancel this booking" });
    }

    const originalStatus = booking.status;

    // ✅ Cancellable states only (canonical transition table)
    if (!["accepted", "on_the_way", "reached", "in_progress"].includes(booking.status) ||
        booking.cancellationStatus !== "active") {
      await session.abortTransaction();
      return res.status(400).json({ success: false, message: "Booking cannot be cancelled in current status" });
    }

    // 💰 PENALTY — paise-based, policy-configurable. This is a recorded
    // liability on the technician wallet, NOT platform revenue.
    // P17 #13: penalty depends on the reason and timing (policy service).
    const now = new Date();
    const penaltyQuote = await computeTechnicianCancelPenalty({ booking, techId, reasonCode, now, session });
    if (penaltyQuote.blocked) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        code: "IN_PROGRESS_CANCEL_BLOCKED",
        message: penaltyQuote.label,
        result: penaltyQuote,
      });
    }
    const penaltyPaise = penaltyQuote.penaltyPaise;
    const eventId = crypto.randomUUID();
    const idempotencyKey = `penalty:${id}:${techId}:${eventId}`;

    // 1. Atomic wallet debit (only if sufficient funds); shortfall tracked
    //    as an outstanding receivable on the booking for reconciliation.
    let debitedPaise = 0;
    const technician = await TechnicianProfile.findById(techId).session(session);
    if (technician) {
      const wallet = technician;
      const available = wallet.availableBalancePaise || 0;
      debitedPaise = Math.min(available, penaltyPaise);
      let balanceAfterPaise = available;
      if (debitedPaise > 0) {
        const debitResult = await TechnicianProfile.findOneAndUpdate(
          { _id: techId, availableBalancePaise: { $gte: debitedPaise } },
          { $inc: { availableBalancePaise: -debitedPaise } },
          { returnDocument: "after", session }
        );
        if (!debitResult) {
          await session.abortTransaction();
          return res.status(409).json({ success: false, message: "Wallet changed concurrently, please retry" });
        }
      }
      // H11: uncollectable shortfall becomes outstanding dues (recovered
      // from future settlements) instead of silently vanishing.
      const duesShortfall = penaltyPaise - debitedPaise;
      if (duesShortfall > 0) {
        await TechnicianProfile.updateOne(
          { _id: techId },
          { $inc: { outstandingDuesPaise: duesShortfall, walletVersion: 1 } },
          { session }
        );
      }

      // 2. Penalty transaction — idempotency key makes double-processing
      //    impossible even if this request is retried.
      // P17 #1: full ledger fields so the passbook shows the row clearly.
      // A waived cancellation (penalty 0) writes no ledger row.
      let penaltyTxn = null;
      if (penaltyPaise > 0) {
        if (debitedPaise > 0) balanceAfterPaise = available - debitedPaise;
        const duesPart = penaltyPaise - debitedPaise;
        [penaltyTxn] = await WalletTransaction.create([{
          technicianId: techId,
          bookingId: id,
          amountPaise: debitedPaise,
          amount: debitedPaise / 100,
          grossAmountPaise: penaltyPaise,
          type: "debit",
          source: "penalty",
          entryType: "PENALTY",
          direction: "DEBIT",
          netAmountPaise: -debitedPaise,
          balanceAfterPaise,
          referenceId: booking.bookingCode || String(id),
          idempotencyKey,
          note: `Cancellation penalty ₹${penaltyPaise / 100}: ${reason || reasonCode || "No reason provided"}`,
          reasonNote: duesPart > 0
            ? `₹${debitedPaise / 100} from wallet, ₹${duesPart / 100} added to outstanding dues`
            : penaltyQuote.label,
          createdBy: { actorType: "SYSTEM", label: "technician_cancel" },
        }], { session });
      }

      // 3. Increment rejection count ONCE (guarded by the atomic claim below)
      await TechnicianProfile.updateOne(
        { _id: techId },
        { $inc: { jobRejectCount: 1 } }
      ).session(session);

      // 4. Atomically claim the cancellation (rejects concurrent duplicates)
      const claimed = await ServiceBooking.findOneAndUpdate(
        {
          _id: id,
          technicianId: techId,
          status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
          cancellationStatus: "active",
        },
        {
          $set: {
            cancellationStatus: "technician_cancelled",
            cancellationFee: 0,
            cancellationFeePaise: 0,
            cancellationFeeStatus: "waived",
            cancellationFeeRule: "technician_cancelled_free",
            cancellationFeeComputedAt: now,
            technicianPenaltyPaise: penaltyPaise,
            technicianPenaltyDebitedPaise: debitedPaise,
            technicianCancelPenaltyRule: penaltyQuote.rule,
          },
          $inc: { version: 1 },
        },
        { returnDocument: "before", session }
      );
      if (!claimed) {
        await session.abortTransaction();
        return res.status(409).json({ success: false, message: "Booking was already processed" });
      }

      // 5. Record the release in assignment-attempt history (preserved for
      //    re-dispatch and disputes — never overwrite the first technician).
      await ServiceBooking.updateOne(
        { _id: id },
        {
          $push: {
            assignmentAttempts: {
              technicianId: techId,
              attemptNumber: (booking.assignmentAttempts?.length || 0) + 1,
              status: "released",
              acceptedAt: booking.assignedAt || null,
              releasedAt: now,
              releaseReason: "technician_cancel",
              reason: reason || reasonCode || null,
              penaltyRule: penaltyQuote.rule,
              penaltyReasonCode: penaltyQuote.reasonCode,
              penaltyTransactionId: penaltyTxn?._id || null,
            },
          },
        }
      ).session(session);
    }

    // 6. Expire the old broadcasts and offers for this booking (in transaction)
    await JobBroadcast.updateMany(
      { bookingId: id, status: { $in: ["sent", "accepted", "expired"] } },
      {
        $set: {
          status: "expired",
          expiredAt: now,
          expiredReason: "technician_cancelled",
          lastPushedAt: null,
          lastPushedVersion: null,
        },
      },
      { session }
    );
    // The cancelling technician declined this job for re-dispatch purposes;
    // keep them suppressed while the booking is re-broadcast.
    await JobBroadcast.updateOne(
      { bookingId: id, technicianId: techId },
      {
        $set: {
          status: "rejected",
          respondedAt: now,
          expiredAt: null,
          expiredReason: null,
          lastPushedAt: null,
          lastPushedVersion: null,
        },
      },
      { session }
    );
    await TechnicianBookingOffer.updateMany(
      { bookingId: id, decision: { $in: ["offered", "accepted"] } },
      { $set: { decision: "expired" } },
      { session }
    );

    // 7. Reset booking to pending for re-dispatch (instead of leaving it cancelled)
    const isSlotStillFuture = booking.bookingType === "schedule" && booking.scheduledAt && booking.scheduledAt > now;
    const isPooled = booking.bookingType === "schedule" && booking.scheduledPool?.enabled === true;
    // BF3: an instant job the technician drops before work starts goes back to
    // dispatch instead of cancelling the customer's booking. Work already in
    // progress (or a past scheduled slot) still cancels as before.
    const redispatchInstant = booking.bookingType !== "schedule" && originalStatus !== "in_progress";
    const redispatched = isSlotStillFuture || redispatchInstant;

    if (isPooled && isSlotStillFuture) {
      // Pooled scheduled booking: no autoCancelAt, no legacy rebroadcast
      booking.status = "pending";
      booking.assignmentStatus = "unassigned";
      booking.technicianId = null;
      booking.technicianSnapshot = null;
      booking.assignedAt = null;
      booking.completionPinnedAt = null;
      booking.autoCancelAt = null;
      booking.dispatchEligibleAt = null;
      booking.lastRebroadcastAt = null;
      booking.broadcastedAt = null;
      booking.matchingLeaseUntil = null;
      booking.matchingLeaseOwner = null;
      booking.cancelReason = null;
      booking.cancelledBy = null;
      booking.cancelledAt = null;
      booking.cancellationStatus = "active";
      booking.reacceptEligible = false;
      booking.customerStatusLabel = "Awaiting scheduled job pool claim";
      booking.technicianPenalty = penaltyPaise / 100;
      booking.technicianRejectCount = (booking.technicianRejectCount || 0) + 1;
      if (booking.remindersSent) {
        for (const key of Object.keys(booking.remindersSent.toObject?.() || booking.remindersSent)) {
          booking.remindersSent[key] = false;
        }
      }

      const remainingMs = new Date(booking.scheduledAt).getTime() - now.getTime();
      const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

      if (remainingMs < TWO_HOURS_MS) {
        // Less than 2 hours: move to Admin Review
        booking.scheduledPool.adminReviewStatus = "open";
        booking.scheduledPool.escalatedAt = now;
        booking.scheduledPool.adminEscalationReason = "technician_cancelled_under_2h";
        booking.scheduledPool.claimedAt = null;
        booking.scheduledPool.claimedBy = null;
        booking.scheduledPool.claimedVia = null;
        booking.scheduledPool.assignedBy = null;
      } else {
        // 2 hours or more: reopen in Scheduled Job Pool
        booking.scheduledPool.adminReviewStatus = "none";
        booking.scheduledPool.claimedAt = null;
        booking.scheduledPool.claimedBy = null;
        booking.scheduledPool.claimedVia = null;
        booking.scheduledPool.assignedBy = null;
      }
      await booking.save({ session });
    } else if (isSlotStillFuture) {
      // Scheduled booking with future slot: reset to pending for re-broadcast
      booking.status = "pending";
      booking.assignmentStatus = "unassigned";
      booking.technicianId = null;
      booking.technicianSnapshot = null;
      booking.assignedAt = null;
      booking.completionPinnedAt = null;
      const redispatchWindowMs = SCHEDULED_REDISPATCH_WINDOW_MINUTES * 60 * 1000;
      booking.autoCancelAt = new Date(Math.max(
        now.getTime() + redispatchWindowMs,
        booking.scheduledAt.getTime() - 5 * 60 * 60 * 1000
      ));
      booking.dispatchEligibleAt = now;
      booking.lastRebroadcastAt = null;
      booking.broadcastedAt = null;
      booking.matchingLeaseUntil = null;
      booking.matchingLeaseOwner = null;
      booking.cancelReason = null;
      booking.cancelledBy = null;
      booking.cancelledAt = null;
      booking.cancellationStatus = "active";
      booking.reacceptEligible = false;
      booking.technicianPenalty = penaltyPaise / 100;
      booking.technicianRejectCount = (booking.technicianRejectCount || 0) + 1;
      if (booking.remindersSent) {
        for (const key of Object.keys(booking.remindersSent.toObject?.() || booking.remindersSent)) {
          booking.remindersSent[key] = false;
        }
      }
      await booking.save({ session });
    } else if (redispatchInstant) {
      booking.status = "pending";
      booking.assignmentStatus = "unassigned";
      booking.technicianId = null;
      booking.technicianSnapshot = null;
      booking.assignedAt = null;
      booking.completionPinnedAt = null;
      booking.autoCancelAt = new Date(now.getTime() + INSTANT_REDISPATCH_WINDOW_MINUTES * 60 * 1000);
      booking.dispatchEligibleAt = now;
      booking.lastRebroadcastAt = null;
      booking.broadcastedAt = null;
      booking.matchingLeaseUntil = null;
      booking.matchingLeaseOwner = null;
      booking.cancelReason = null;
      booking.cancelledBy = null;
      booking.cancelledAt = null;
      booking.cancellationStatus = "active";
      booking.reacceptEligible = false;
      booking.customerStatusLabel = "Finding another technician";
      booking.technicianPenalty = penaltyPaise / 100;
      booking.technicianRejectCount = (booking.technicianRejectCount || 0) + 1;
      await booking.save({ session });
    } else {
      // Work in progress or past slot: cancel permanently
      booking.status = "cancelled";
      booking.cancelledBy = "technician";
      booking.cancelledAt = now;
      booking.reacceptEligible = true;
      booking.cancelReason = reason || "technician_cancel";
      booking.technicianPenalty = penaltyPaise / 100;
      booking.assignmentStatus = "released";
      booking.autoCancelAt = null;
      booking.completionPinnedAt = null;
      await booking.save({ session });
    }

    await closeActiveChallengesForBooking(id, { to: "cancelled", session });

    await session.commitTransaction();

    if (isSlotStillFuture) {
      const activeHold = await getActiveHoldForBooking(id);
      await TechnicianSlot.updateMany(
        { bookingId: id, active: true },
        { $set: { active: false, releasedAt: now, releaseReason: "technician_cancel" } }
      );
      if (activeHold) {
        await revertConfirmedCapacityToHeld(activeHold.capacityKeys);
        await SlotHold.updateOne(
          { _id: activeHold._id, active: true },
          { $set: { status: "held", technicianId: null, confirmedAt: null } }
        );
      }
    } else {
      await releaseScheduledSlot({ bookingId: id, reason: "technician_cancel" }).catch(() => {});
    }

    let settlement = null;
    if (booking.status === "cancelled") {
      try {
        settlement = await settleCancellationPayment({
          booking,
          feePaise: 0,
          reason: "technician_cancellation",
          autoRefund: originalStatus !== "in_progress",
        });
      } catch (settlementError) {
        console.error("technicianCancelBooking settlement failed:", settlementError.message);
      }
    }

    // 8. Notify customer + re-dispatch (outside transaction for socket/perf)
    if (req.io) {
      if (isPooled && isSlotStillFuture) {
        notifyCustomerOfRebroadcast(booking, req.io).catch(() => {});
        if (booking.scheduledPool?.adminReviewStatus === "open") {
          req.io.to("admin_dashboard").emit("scheduled_pool_escalated", {
            bookingId: String(booking._id),
            reason: "technician_cancelled_under_2h",
            escalatedAt: now.toISOString(),
          });
        } else {
          req.io.to("admin_dashboard").emit("scheduled_pool_reopened", {
            bookingId: String(booking._id),
          });
          emitJobsChanged(req.io, null, {
            action: "scheduled_pool_reopened",
            bookingId: booking._id,
          });
        }
      } else if (redispatched) {
        // Re-broadcast to find a replacement
        notifyCustomerOfRebroadcast(booking, req.io).catch(() => {});
        emitBookingStatusToCustomer({
          io: req.io,
          booking,
          status: "pending",
          extra: { technicianReleased: true, customerStatusLabel: "Finding another technician" },
        });
        matchAndBroadcastBooking(booking._id, req.io).catch((err) =>
          console.error("Re-broadcast after tech-cancel failed:", err.message)
        );
      } else {
        req.io.to(`customer_${booking.customerId}`).emit("booking_cancelled", {
          ...toBookingCancelledDTO(booking, "technician_cancel"),
          message: "Your technician had to cancel. The booking has been cancelled."
        });
        req.io.to("admin_dashboard").emit("booking_cancelled", {
          bookingId: String(booking._id),
          cancelledBy: "technician",
          reason: "technician_cancel",
        });
        emitBookingStatusToCustomer({
          io: req.io,
          booking,
          status: "cancelled",
          extra: {
            cancelReason: "technician_cancel",
            message: "Your technician had to cancel. The booking has been cancelled.",
          },
        });
      }
    }

    // P17 #1/#13 (terms §6.5): tell the technician what was charged and why,
    // and nudge their wallet screen to refresh.
    try {
      req.io?.to(`technician_${techId}`).emit("wallet:updated", {
        reason: "technician_cancel_penalty",
        bookingId: String(id),
        penaltyPaise,
        debitedPaise,
      });
      if (penaltyPaise > 0) {
        const { sendPushNotification } = await import("../Utils/sendNotification.js");
        await sendPushNotification(String(techId), {
          title: `Cancellation penalty ₹${penaltyPaise / 100}`,
          body: `${penaltyQuote.label}. To dispute it, contact support within ${penaltyQuote.disputeHours} hours.`,
          data: { bookingId: String(id), type: "TECH_CANCEL_PENALTY" },
        }, { recipientType: "technician" }).catch(() => {});
      }
    } catch (_) { /* notification is best-effort */ }

    return res.status(200).json({
      success: true,
      message: penaltyPaise > 0
        ? `Booking cancelled. A penalty of ₹${penaltyPaise / 100} applies (${penaltyQuote.label}). To dispute it, contact support within ${penaltyQuote.disputeHours} hours.`
        : `Booking cancelled. No penalty: ${penaltyQuote.label}.`,
      result: {
        penaltyPaise,
        penaltyRule: penaltyQuote.rule,
        penaltyLabel: penaltyQuote.label,
        disputeHours: penaltyQuote.disputeHours,
        penaltyDebitedPaise: debitedPaise,
        penaltyOutstandingPaise: penaltyPaise - debitedPaise,
        walletBalance: (technician?.availableBalancePaise || 0) / 100,
        redisplay: redispatched,
        refundAmountPaise: settlement?.refundAmountPaise || 0,
        cancellationRefundStatus: settlement?.refundStatus || null,
      }
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    console.error("technicianCancelBooking Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

/* =====================================================
   TECHNICIAN RE-ACCEPT CANCELLED JOB
   (OPTIONAL PENALTY — % OF BOOKING TOTAL, ADMIN-CONFIGURED)
   Penalty percent is a global admin setting:
     "technician.reacceptPenaltyPercent" (0–100), managed via
     GET/PUT /api/admin/settings/reaccept-penalty.
   H18: penalty applicability is SERVER-AUTHORITATIVE. The penalty applies
   if and only if the technician is re-accepting a job THEY cancelled
   (cancelledBy technician) and the admin percent yields a positive amount.
   Any client-supplied `withPenalty` flag is IGNORED (accepted for backward
   compatibility but never trusted) — a manipulated payload can neither
   dodge a due penalty nor impose one where policy says none.
   Per the admin setting: "debited when a technician re-accepts a job
   they cancelled."
   ===================================================== */
export const acceptCancelledJob = async (req, res) => {
  // B-09 two-phase re-acceptance (mirrors respondToJob): Phase A performs
  // advisory reads + eligibility outside any transaction; Phase B opens a
  // SHORT transaction that re-reads live state, re-validates eligibility,
  // then debits penalty + revives atomically. Revocations landing before
  // Phase B deterministically lose; only changes inside the short window
  // remain invisible (documented consistency boundary).
  let session = null;
  let reacceptLockAt = null;
  let reacceptLockTechId = null;
  try {
    const { id } = req.params;
    // H18: client-supplied penalty flags are never trusted (see header).
    const techId = req.user.technicianProfileId;

    if (!techId) {
      return res.status(401).json({ success: false, message: "Unauthorized. Technician profile not found." });
    }

    // 🛡 Activation gate — suspended/unapproved/KYC-incomplete technicians
    // must not re-accept jobs.
    const activation = await checkTechnicianActivation(techId);
    if (!activation.isActive) {
      return res.status(403).json({ success: false, message: activation.message });
    }

    const dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
    const dispatchLock = await TechnicianProfile.findOneAndUpdate(
      {
        _id: techId,
        $or: [
          { dispatchLockUntil: null },
          { dispatchLockUntil: { $lte: new Date() } },
        ],
      },
      { $set: { dispatchLockUntil: dispatchLockAt } },
      { returnDocument: "after", select: "_id" }
    );
    if (!dispatchLock) {
      // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
      return failLegacy(
        res,
        409,
        "Another dispatch action is in progress. Please retry.",
        { reason: "dispatch_lock_busy" },
        { reason: "dispatch_lock_busy" }
      );
    }
    reacceptLockAt = dispatchLockAt;
    reacceptLockTechId = techId;

    const booking = await ServiceBooking.findById(id)
      .populate("customerId", "fname lname mobileNumber email")
      .populate({ path: "serviceId", populate: { path: "categoryId" } });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    assertDistrictInScope(req, booking.districtId, "booking");

    // ✅ Only a CANCELLED job that was assigned to this technician can be re-accepted.
    if (booking.status !== "cancelled") {
      return res.status(400).json({ success: false, message: "Only cancelled jobs can be re-accepted" });
    }
    if (booking.technicianId?.toString() !== techId?.toString()) {
      return res.status(403).json({ success: false, message: "This job was not assigned to you" });
    }

    const reacceptPolicy = evaluateReacceptEligibility({ booking });
    if (!reacceptPolicy.eligible) {
      // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
      return failLegacy(
        res,
        reacceptPolicy.reason === "not_cancelled" ? 400 : 409,
        REACCEPT_REJECT_MESSAGES[reacceptPolicy.reason] || "This job cannot be re-accepted",
        { reason: reacceptPolicy.reason },
        { code: "REACCEPT_NOT_ALLOWED", reason: reacceptPolicy.reason }
      );
    }

    // ⚔️ One active job at a time — same guard as a fresh accept.
    const activeJob = await ServiceBooking.findOne({
      technicianId: techId,
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    }).select("_id status bookingType");
    if (activeJob) {
      return res.status(409).json({
        success: false,
        message:
          activeJob.status === "accepted" || activeJob.status === "ACCEPTED"
            ? "Please start travel for your current job before re-accepting."
            : "You are already on a job. Complete it before re-accepting another.",
      });
    }

    // B-04: cancelled-job re-acceptance must enforce the SAME canonical
    // ACCEPT-mode eligibility as ordinary acceptance (respondToJob).
    // Advisory here; authoritative re-check runs inside Phase B.
    const eligibility = await checkTechnicianEligibility({
      technician: techId,
      booking,
    });
    if (!eligibility.eligible) {
      // TODO(api-contract): remove legacy top-level reasons mirror after clients migrate.
      return failLegacy(
        res,
        403,
        "You are no longer eligible to accept this job.",
        { reasons: eligibility.reasons },
        {
          code: "TECHNICIAN_INELIGIBLE",
          reasons: eligibility.reasons,
          details: eligibility.details,
        }
      );
    }

    const [queueMap, techProfileForCheck] = await Promise.all([
      loadCommittedQueues([techId]),
      TechnicianProfile.findById(techId).select("location serviceBaseLocation").lean(),
    ]);
    const feasibility = evaluateJobFeasibility({
      techLocation: getTechnicianOrigin(techProfileForCheck, booking.bookingType)?.location || null,
      candidateJob: booking,
      queue: queueMap.get(String(techId)),
    });
    if (!feasibility.feasible) {
      // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
      return failLegacy(
        res,
        409,
        "This job no longer fits your schedule.",
        { reason: feasibility.reason, feasibility },
        { code: "JOB_NOT_FEASIBLE", reason: feasibility.reason }
      );
    }

    // B-09 deterministic test hook (inert in production): runs after the
    // advisory checks and BEFORE the claim transaction opens.
    await globalThis.__b09OnEligible?.();

    // ================= PHASE B — CLAIM TRANSACTION (fresh snapshot) ======
    session = await mongoose.startSession();
    session.startTransaction();
    session.__b09ClaimTxn = true;

    const live = await ServiceBooking.findById(id).session(session);
    if (!live) {
      await session.abortTransaction();
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    if (live.status !== "cancelled") {
      await session.abortTransaction();
      return res.status(400).json({ success: false, message: "Only cancelled jobs can be re-accepted" });
    }
    if (live.technicianId?.toString() !== techId?.toString()) {
      await session.abortTransaction();
      return res.status(403).json({ success: false, message: "This job was not assigned to you" });
    }

    const liveReacceptPolicy = evaluateReacceptEligibility({ booking: live });
    if (!liveReacceptPolicy.eligible) {
      await session.abortTransaction();
      // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
      return failLegacy(
        res,
        liveReacceptPolicy.reason === "not_cancelled" ? 400 : 409,
        REACCEPT_REJECT_MESSAGES[liveReacceptPolicy.reason] || "This job cannot be re-accepted",
        { reason: liveReacceptPolicy.reason },
        { code: "REACCEPT_NOT_ALLOWED", reason: liveReacceptPolicy.reason }
      );
    }

    const liveActiveJob = await ServiceBooking.findOne({
      technicianId: techId,
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    })
      .session(session)
      .select("_id status bookingType");
    if (liveActiveJob) {
      await session.abortTransaction();
      return res.status(409).json({
        success: false,
        message: "You are already on a job. Complete it before re-accepting another.",
      });
    }
    const recheck = await checkTechnicianEligibility({ technician: techId, booking: live });
    if (!recheck.eligible) {
      await session.abortTransaction();
      // TODO(api-contract): remove legacy top-level reasons mirror after clients migrate.
      return failLegacy(
        res,
        403,
        "You are no longer eligible to accept this job.",
        { reasons: recheck.reasons },
        {
          code: "TECHNICIAN_INELIGIBLE",
          reasons: recheck.reasons,
          details: recheck.details,
        }
      );
    }

    const now = new Date();

    // 💰 OPTIONAL PENALTY — admin-configured % of the booking total (paise).
    // H18: applicability decided from the authoritative booking record
    // (technician-cancelled only), never from the request payload.
    let penaltyPaise = 0;
    let debitedPaise = 0;
    let penaltyTxnId = null;
    let technician = null;
    const applyPenalty = live.cancelledBy === "technician";

    if (applyPenalty) {
      const percent = await getReacceptPenaltyPercent();
      const totalAmountPaise = live.financialSnapshot?.totalAmountPaise || 0;
      penaltyPaise = percentageOf(totalAmountPaise, percent);
      if (penaltyPaise > 0) {
        const eventId = crypto.randomUUID();
        const idempotencyKey = `reaccept-penalty:${id}:${techId}:${eventId}`;

        technician = await TechnicianProfile.findById(techId).session(session);
        const available = technician?.availableBalancePaise || 0;
        debitedPaise = Math.min(available, penaltyPaise);

        if (debitedPaise > 0) {
          const debitResult = await TechnicianProfile.findOneAndUpdate(
            { _id: techId, availableBalancePaise: { $gte: debitedPaise } },
            { $inc: { availableBalancePaise: -debitedPaise } },
            { returnDocument: "after", session }
          );
          if (!debitResult) {
            await session.abortTransaction();
            return res.status(409).json({ success: false, message: "Wallet changed concurrently, please retry" });
          }
        }
        // H11: uncollectable re-accept shortfall becomes outstanding dues.
        const reacceptShortfall = penaltyPaise - debitedPaise;
        if (applyPenalty && penaltyPaise > 0 && reacceptShortfall > 0) {
          await TechnicianProfile.updateOne(
            { _id: techId },
            { $inc: { outstandingDuesPaise: reacceptShortfall, walletVersion: 1 } },
            { session }
          );
        }

        const [penaltyTxn] = await WalletTransaction.create(
          [
            {
              technicianId: techId,
              bookingId: id,
              amountPaise: debitedPaise,
              amount: debitedPaise / 100,
              type: "debit",
              source: "penalty",
              idempotencyKey,
              note: `Penalty (${percent}% of booking total) for re-accepting a cancelled job`,
            },
          ],
          { session }
        );
        penaltyTxnId = penaltyTxn._id;
      }
    }

    // 🎯 Re-accept — atomically revive the booking. Guards against a
    // concurrent re-process (e.g. double-tap) via the status predicate.
    const technicianProfile = await TechnicianProfile.findById(techId)
      .session(session)
      .select("userId");
    const technicianUser = await User.findById(technicianProfile?.userId)
      .session(session)
      .select("fname lname mobileNumber");
    const technicianSnapshot = {
      name: `${technicianUser?.fname || ""} ${technicianUser?.lname || ""}`.trim() || "Unknown",
      mobile: technicianUser?.mobileNumber || "",
      deleted: false,
    };

    const reaccepted = await ServiceBooking.findOneAndUpdate(
      {
        _id: id,
        status: "cancelled",
        technicianId: techId,
      },
      {
        $set: {
          status: "accepted",
          assignmentStatus: "assigned",
          technicianId: techId,
          technicianSnapshot,
          assignedAt: now,
          cancellationStatus: "active",
          cancelledBy: null,
          cancelReason: null,
          reacceptEligible: false,
          autoCancelAt: live.bookingType === "instant"
            ? new Date(now.getTime() + 30 * 60 * 1000)
            : computeAutoCancelAt("schedule", live.scheduledAt, now),
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
          ...(penaltyPaise > 0
            ? {
                technicianPenaltyPaise: penaltyPaise,
                technicianPenaltyDebitedPaise: debitedPaise,
                technicianPenalty: penaltyPaise / 100,
              }
            : {}),
        },
        $push: {
          assignmentAttempts: {
            technicianId: techId,
            attemptNumber: (live.assignmentAttempts?.length || 0) + 1,
            status: "assigned",
            acceptedAt: now,
            releaseReason: null,
            note: "Re-accepted after cancellation",
            penaltyTransactionId: penaltyTxnId,
          },
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after", session }
    );

    if (!reaccepted) {
      await session.abortTransaction();
      return res.status(409).json({ success: false, message: "Booking was already processed" });
    }

    // Mark this technician's broadcast row accepted (if one still exists).
    await JobBroadcast.updateOne(
      { bookingId: id, technicianId: techId, status: "expired" },
      { $set: { status: "accepted" } },
      { session }
    );

    await session.commitTransaction();

    // 🔔 Notify customer (outside transaction)
    if (req.io && reaccepted.customerId) {
      notifyCustomerJobAccepted(req.io, reaccepted.customerId._id, {
        bookingId: reaccepted._id,
        technicianId: techId,
        status: "accepted",
      }).catch(() => {});
    }

    const bookingData = reaccepted.toObject ? reaccepted.toObject() : reaccepted;
    const { baseAmount, ...bookingWithoutBaseAmount } = bookingData;
    bookingWithoutBaseAmount.technicianAmount =
      bookingData.serviceId?.technicianAmount || bookingData.technicianAmount || 0;

    return res.status(200).json({
      success: true,
      message: penaltyPaise > 0
        ? `Job re-accepted. A penalty of ₹${(penaltyPaise / 100).toFixed(2)} (${await getReacceptPenaltyPercent()}% of booking total) has been debited from your wallet.`
        : "Job re-accepted successfully without penalty",
      result: {
        ...bookingWithoutBaseAmount,
        penalty: {
          applied: penaltyPaise > 0,
          penaltyPaise,
          penaltyDebitedPaise: debitedPaise,
          penaltyOutstandingPaise: penaltyPaise - debitedPaise,
          // H18 auditability: server-decided basis (pre-reaccept cancelledBy).
          penaltyBasis: live.cancelledBy || null,
          walletBalance: (technician?.availableBalancePaise || 0) / 100,
        },
      },
    });
  } catch (error) {
    // B-09: commit/write conflicts mean a concurrent state change won —
    // retryable 409, never partial (all mutations were in-transaction).
    try {
      if (session && session.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    const labels = error?.errorLabels || [];
    const msg = String(error?.message || "");
    const retryable =
      session?.__b09ClaimTxn === true &&
      (labels.includes("TransientTransactionError") ||
        labels.includes("UnknownTransactionCommitResult") ||
        error?.code === 112 ||
        /WriteConflict|WriteConcern|wtimeout/i.test(msg));
    console.error("acceptCancelledJob Error:", msg);
    if (retryable && !res.headersSent) {
      // TODO(api-contract): remove legacy top-level reason mirror after clients migrate.
      return failLegacy(
        res,
        409,
        "Booking changed concurrently. Please retry.",
        { reason: "claim_conflict" },
        { reason: "claim_conflict" }
      );
    }
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    if (reacceptLockAt && reacceptLockTechId) {
      try {
        await TechnicianProfile.updateOne(
          { _id: reacceptLockTechId, dispatchLockUntil: reacceptLockAt },
          { $set: { dispatchLockUntil: new Date() } }
        );
      } catch {
        /* lock expires on its own */
      }
    }
    try {
      session?.endSession();
    } catch {
      /* already ended */
    }
  }
};

/* =====================================================
   GET ADMIN JOB HISTORY (WITH TECHNICIAN SNAPSHOT FALLBACK)
===================================================== */
export const getAdminJobHistory = async (req, res) => {
  try {
    const userRole = req.user?.role;

    // Only Owner/Admin can access
    if (userRole !== "Owner" && userRole !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Owner/Admin only.",
        result: {},
      });
    }

    const { technicianId, status } = req.query;

    // Build query
    const query = {};
    if (technicianId) {
      if (!mongoose.Types.ObjectId.isValid(technicianId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid technician ID",
          result: {},
        });
      }
      query.technicianId = technicianId;
    }

    if (status) {
      const allowedStatuses = [
        "pending", "broadcasted", "accepted", "on_the_way",
        "reached", "in_progress", "completed", "cancelled", "expired"
      ];
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid status",
          result: {},
        });
      }
      query.status = status;
    }

    // Fetch jobs with population
    const jobs = await ServiceBooking.find(query)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("serviceId", "serviceName serviceType serviceCost")
      .populate("technicianId", "userId profileImage rating totalJobsCompleted")
      .sort({ createdAt: -1 })
      .lean();

    // Enrich with technician snapshot if profile deleted
    const enrichedJobs = jobs.map(job => {
      if (!job.technicianId && job.technicianSnapshot?.deleted) {
        // Technician deleted, show snapshot
        job.technicianInfo = {
          deleted: true,
          name: job.technicianSnapshot.name,
          mobile: job.technicianSnapshot.mobile,
        };
      } else if (job.technicianId) {
        // Technician exists, show live data
        job.technicianInfo = {
          deleted: false,
          id: job.technicianId._id,
          userId: job.technicianId.userId,
          profileImage: job.technicianId.profileImage,
          rating: job.technicianId.rating,
          totalJobsCompleted: job.technicianId.totalJobsCompleted,
        };
      } else {
        // No technician assigned yet
        job.technicianInfo = null;
      }
      return job;
    });

    return res.status(200).json({
      success: true,
      message: "Job history fetched successfully",
      result: enrichedJobs,
    });
  } catch (error) {
    console.error("getAdminJobHistory:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
      result: { error: error.message },
    });
  }
};

/* =====================================================
   GET ALL BOOKINGS & CUSTOMERS (PUBLIC/MANAGEMENT)
   Filters: status, customerMobile, technicianMobile
===================================================== */
export const getOwnerAllBookings = async (req, res) => {
  try {
    const {
      status,
      scope,
      bookingType,
      districtId,
      assignment,
      hasNoShow,
      failedOrNoShow,
      search,
      from,
      to,
      customerId,
      technicianId,
      customerMobile,
      technicianMobile,
      archived,
      includeArchived,
      skipSummary,
      sla,
      page,
      limit = 50,
      skip = 0,
    } = req.query;

    let parsedCustomerId = null;
    let parsedTechnicianId = null;
    try {
      parsedCustomerId = parseObjectIdParam(customerId, "customerId");
      parsedTechnicianId = parseObjectIdParam(technicianId, "technicianId");
    } catch (paramErr) {
      return res.status(paramErr.statusCode || 400).json({
        success: false,
        message: paramErr.message,
        result: {},
        code: paramErr.code || "INVALID_ID",
      });
    }

    const ACTIVE_STATUSES = [
      "pending",
      "broadcasted",
      "accepted",
      "on_the_way",
      "reached",
      "in_progress",
      "started",
    ];
    const HISTORY_STATUSES = ["completed", "cancelled", "canceled", "expired"];

    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const safePage = page !== undefined ? Math.max(1, parseInt(page, 10) || 1) : Math.floor((parseInt(skip, 10) || 0) / safeLimit) + 1;
    const safeSkip = page !== undefined ? (safePage - 1) * safeLimit : Math.max(0, parseInt(skip, 10) || 0);

    // 1. Build Query (archived excluded by default)
    const baseNonArchived = {};
    if (String(archived).toLowerCase() === "true") {
      baseNonArchived.isArchived = true;
    } else if (String(includeArchived).toLowerCase() !== "true") {
      baseNonArchived.isArchived = { $ne: true };
    }

    const query = { ...baseNonArchived };

    if (bookingType && String(bookingType).toLowerCase() !== "all") {
      const normalizedType = String(bookingType).toLowerCase() === "scheduled" ? "schedule" : String(bookingType).toLowerCase();
      query.bookingType = normalizedType;
    }

    if (from || to) {
      const dateRange = {};
      if (from) {
        const fromDt = new Date(String(from).includes("T") ? from : `${from}T00:00:00+05:30`);
        if (Number.isFinite(fromDt.getTime())) dateRange.$gte = fromDt;
      }
      if (to) {
        const toDt = new Date(String(to).includes("T") ? to : `${to}T23:59:59.999+05:30`);
        if (Number.isFinite(toDt.getTime())) dateRange.$lte = toDt;
      }
      if (Object.keys(dateRange).length > 0) {
        query.$and = query.$and || [];
        query.$and.push({
          $or: [
            { scheduledAt: dateRange },
            { scheduledAt: null, createdAt: dateRange },
          ],
        });
      }
    }

    const adminEnforcedScope = shouldEnforceDistrictScope(req);
    let scopedSummaryFilter = {};
    if (adminEnforcedScope) {
      if (String(districtId || "").toUpperCase() === "UNASSIGNED") {
        return res.status(403).json({
          success: false,
          code: "DISTRICT_ACCESS_DENIED",
          message: "Admins cannot access unassigned-district bookings.",
          result: {},
        });
      }
      const scopedIds = resolveScopedDistrictIds(
        req,
        districtId && String(districtId).toLowerCase() !== "all" ? districtId : null
      );
      if (scopedIds) {
        const distFilter = scopedIds.length === 1 ? scopedIds[0] : { $in: scopedIds };
        query.districtId = distFilter;
        scopedSummaryFilter = { districtId: distFilter };
      }
    } else if (districtId && String(districtId).toLowerCase() !== "all") {
      if (String(districtId).toUpperCase() === "UNASSIGNED") {
        query.districtId = null;
      } else if (mongoose.Types.ObjectId.isValid(districtId)) {
        query.districtId = new mongoose.Types.ObjectId(districtId);
      }
    }

    // 🔗 Filter by Customer Mobile
    const User = mongoose.model("User");
    if (customerMobile) {
      const customer = await User.findOne({ mobileNumber: customerMobile, role: "Customer" }).select("_id").lean();
      query.customerId = customer ? customer._id : new mongoose.Types.ObjectId();
    }

    // 🔗 Filter by Technician Mobile
    if (technicianMobile) {
      const techUser = await User.findOne({ mobileNumber: technicianMobile, role: "Technician" }).select("_id").lean();
      if (techUser) {
        const TechnicianProfile = mongoose.model("TechnicianProfile");
        const profile = await TechnicianProfile.findOne({ userId: techUser._id }).select("_id").lean();
        query.technicianId = profile ? profile._id : new mongoose.Types.ObjectId();
      } else {
        query.technicianId = new mongoose.Types.ObjectId();
      }
    }

    // 📌 Scope & Status Filtering
    const normScope = String(scope || "").trim().toLowerCase();
    const normStatusUpper = String(status || "").trim().toUpperCase();
    const wantsSlaStuck = normStatusUpper === "STUCK_SLA" || String(sla || "").trim().toLowerCase() === "stuck";
    if (wantsSlaStuck) {
      query.status = { $in: ACTIVE_STATUSES };
      query.$and = query.$and || [];
      query.$and.push({ $or: buildSlaMongoClauses(new Date()) });
    } else if (status && String(status).toLowerCase() !== "all") {
      const statuses = String(status).split(",").map((s) => s.trim()).filter(Boolean);
      query.status = statuses.length > 1 ? { $in: statuses } : statuses[0];
    } else if (normScope === "active" || normScope === "needs_action") {
      query.status = { $in: ACTIVE_STATUSES };
    } else if (normScope === "history") {
      query.status = { $in: HISTORY_STATUSES };
    }

    const normAssignment = String(assignment || "").trim().toLowerCase();
    if (normAssignment === "assigned") {
      query.technicianId = { $ne: null };
    } else if (normAssignment === "unassigned") {
      query.technicianId = null;
      if (!query.status) {
        query.status = { $in: ["pending", "broadcasted"] };
      }
    }

    if (parsedCustomerId) {
      query.customerId = parsedCustomerId;
    }
    if (parsedTechnicianId) {
      if (query.technicianId !== undefined) {
        query.$and = query.$and || [];
        query.$and.push({ technicianId: parsedTechnicianId });
      } else {
        query.technicianId = parsedTechnicianId;
      }
    }

    if (String(failedOrNoShow).toLowerCase() === "true") {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { status: "expired" },
          { noShowAt: { $ne: null } },
          { customerNoShowStatus: { $exists: true, $nin: [null, "none"] } },
          { customerNoShowCompensationStatus: { $exists: true, $nin: [null, "none"] } },
        ],
      });
    } else if (String(hasNoShow).toLowerCase() === "true") {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { noShowAt: { $ne: null } },
          { customerNoShowStatus: { $exists: true, $nin: [null, "none"] } },
          { customerNoShowCompensationStatus: { $exists: true, $nin: [null, "none"] } },
        ],
      });
    }

    // 🔎 Text search across booking id, customer name/phone, service name
    if (search && String(search).trim()) {
      const s = String(search).trim();
      const escaped = s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
      const regex = new RegExp(escaped, "i");
      const [matchedUsers, matchedServices] = await Promise.all([
        User.find({ $or: [{ fname: regex }, { lname: regex }, { mobileNumber: regex }] })
          .select("_id")
          .limit(50)
          .lean(),
        Service.find({ serviceName: regex }).select("_id").limit(50).lean(),
      ]);
      const orClauses = [{ slotLabel: regex }, { cancelReason: regex }, { customerStatusLabel: regex }];
      if (mongoose.Types.ObjectId.isValid(s)) {
        orClauses.push({ _id: new mongoose.Types.ObjectId(s) });
      }
      // The admin shows bookings as "#" + the last 6 hex characters of the id
      // (e.g. #8F2EDF). Match that short code against the end of the id.
      const shortId = s.replace(/^#/, "");
      if (/^[0-9a-f]{4,23}$/i.test(shortId)) {
        orClauses.push({ $expr: { $regexMatch: { input: { $toString: "$_id" }, regex: `${shortId}$`, options: "i" } } });
      }
      if (matchedUsers.length > 0) {
        const matchedUserIds = matchedUsers.map((u) => u._id);
        orClauses.push({ customerId: { $in: matchedUserIds } });
        // The same name/phone may belong to a technician: find their bookings too.
        const matchedTechs = await TechnicianProfile.find({ userId: { $in: matchedUserIds } })
          .select("_id")
          .lean();
        if (matchedTechs.length > 0) {
          orClauses.push({ technicianId: { $in: matchedTechs.map((t) => t._id) } });
        }
      }
      if (matchedServices.length > 0) {
        orClauses.push({ serviceId: { $in: matchedServices.map((svc) => svc._id) } });
      }
      query.$and = query.$and || [];
      query.$and.push({ $or: orClauses });
    }

    const now = new Date();
    const shouldSkipSummary = String(skipSummary).toLowerCase() === "true";

    const bookingsPromise = ServiceBooking.find(query)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("serviceId", "serviceName serviceType serviceCost serviceDiscountPercentage discountedPrice sellingPricePaise durationMinutes")
      .populate("districtId", "name districtName")
      .populate({
        path: "technicianId",
        select: "userId profileImage technicianName",
        populate: {
          path: "userId",
          select: "mobileNumber fname lname",
        },
      })
      .sort({ createdAt: -1 })
      .skip(safeSkip)
      .limit(safeLimit)
      .lean();

    const totalPromise = ServiceBooking.countDocuments(query);

    const summaryPromise = shouldSkipSummary
      ? Promise.resolve(null)
      : ServiceBooking.aggregate([
          { $match: { ...baseNonArchived, ...scopedSummaryFilter } },
          {
            $facet: {
              liveInstantCount: [
                { $match: { bookingType: "instant", status: { $in: ACTIVE_STATUSES } } },
                { $count: "c" },
              ],
              liveScheduledCount: [
                { $match: { bookingType: "schedule", status: { $in: ACTIVE_STATUSES } } },
                { $count: "c" },
              ],
              awaitingInstantCount: [
                {
                  $match: {
                    bookingType: "instant",
                    technicianId: null,
                    status: { $in: ["pending", "broadcasted"] },
                  },
                },
                { $count: "c" },
              ],
              awaitingScheduledCount: [
                {
                  $match: {
                    bookingType: "schedule",
                    technicianId: null,
                    status: { $in: ["pending", "broadcasted"] },
                  },
                },
                { $count: "c" },
              ],
              historyCount: [
                { $match: { status: { $in: HISTORY_STATUSES } } },
                { $count: "c" },
              ],
              noShowPendingCount: [
                {
                  $match: {
                    customerNoShowStatus: { $in: ["reported", "awaiting_customer", "confirmed"] },
                    customerNoShowCompensationStatus: { $in: ["none", "recorded", null] },
                  },
                },
                { $count: "c" },
              ],
              missedScheduledCount: [
                {
                  $match: {
                    bookingType: "schedule",
                    scheduledAt: { $lt: now },
                    status: { $in: ["pending", "broadcasted", "accepted"] },
                  },
                },
                { $count: "c" },
              ],
            },
          },
        ]);

    const [rawBookings, total, summaryAgg] = await Promise.all([
      bookingsPromise,
      totalPromise,
      summaryPromise,
    ]);

    const bookings = rawBookings.map((b) => ({
      ...b,
      slaState: computeBookingSlaState(b, now),
    }));

    const facetRow = Array.isArray(summaryAgg) ? summaryAgg[0] || {} : null;
    const pickCount = (arr) => (Array.isArray(arr) && arr[0]?.c ? arr[0].c : 0);
    const liveInstantCount = facetRow ? pickCount(facetRow.liveInstantCount) : 0;
    const liveScheduledCount = facetRow ? pickCount(facetRow.liveScheduledCount) : 0;
    const awaitingInstantCount = facetRow ? pickCount(facetRow.awaitingInstantCount) : 0;
    const awaitingScheduledCount = facetRow ? pickCount(facetRow.awaitingScheduledCount) : 0;
    const historyCount = facetRow ? pickCount(facetRow.historyCount) : 0;
    const noShowPendingCount = facetRow ? pickCount(facetRow.noShowPendingCount) : 0;
    const missedScheduledCount = facetRow ? pickCount(facetRow.missedScheduledCount) : 0;

    const liveActiveCount = liveInstantCount + liveScheduledCount;
    const awaitingAssignmentCount = awaitingInstantCount + awaitingScheduledCount;

    const totalPages = Math.ceil(total / safeLimit) || 1;
    return res.status(200).json({
      success: true,
      message: "Bookings fetched successfully",
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      result: {
        bookings,
        customers: [],
        totalBookings: total,
        totalCustomers: 0,
        ...(facetRow
          ? {
              summary: {
                liveActiveCount,
                liveInstantCount,
                liveScheduledCount,
                awaitingAssignmentCount,
                awaitingInstantCount,
                awaitingScheduledCount,
                historyCount,
                noShowPendingCount,
                missedScheduledCount,
              },
            }
          : {}),
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages,
        },
      },
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({ success: false, code: error?.code, message: error.message });
  }
};

/* =====================================================
   GET BOOKING BY ID (PUBLIC/MANAGEMENT)
===================================================== */
export const getOwnerBookingById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID" });
    }

    const booking = await ServiceBooking.findById(id)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("serviceId", "serviceName serviceType description serviceCost serviceDiscountPercentage discountedPrice sellingPricePaise technicianAmount")
      .populate({
        path: "technicianId",
        populate: { path: "userId", select: "fname lname mobileNumber" }
      })
      .populate("addressId");

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    assertDistrictInScope(req, booking.districtId, "booking");

    const out = booking.toObject ? booking.toObject() : { ...booking };
    const snap = out.financialSnapshot || {};
    const hasSnapTotal =
      snap.totalAmountPaise != null &&
      (snap.financialSnapshotAt != null || Number(snap.totalAmountPaise) > 0);
    if (hasSnapTotal) {
      attachSnapshotSummary(out, snap, { variant: "admin" });
    }

    return res.status(200).json({
      success: true,
      message: "Booking details fetched successfully",
      result: out,
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({ success: false, code: error?.code, message: error.message });
  }
};

/* =====================================================
   GET BOOKING BY ID (CUSTOMER - ISOLATED)
===================================================== */
export const getCustomerBookingById = async (req, res) => {
  try {
    const { id } = req.params;
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only" });
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID" });
    }

    const booking = await ServiceBooking.findOne({ _id: id, customerId: req.user.userId })
      .populate("serviceId", "serviceName serviceType description serviceCost serviceDiscountPercentage discountedPrice sellingPricePaise serviceImages")
      .populate({
        path: "technicianId",
        select: "userId profileImage workStatus rating",
        populate: { path: "userId", select: "fname lname mobileNumber" },
      })
      .populate("addressId");

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    assertDistrictInScope(req, booking.districtId, "booking");

    return res.status(200).json({
      success: true,
      message: "Booking details fetched successfully",
      result: stripSensitiveFinancials(booking),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =====================================================
   GET LIVE TRACKING (CUSTOMER - ISOLATED)
   Returns technician location + ETA for an active booking.
===================================================== */
const TRACKING_ACTIVE_STATUSES = ["accepted", "assigned", "on_the_way", "reached", "in_progress"];

export const getCustomerBookingTracking = async (req, res) => {
  try {
    const { id } = req.params;
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only" });
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID" });
    }

    const booking = await ServiceBooking.findOne({ _id: id, customerId: req.user.userId })
      .select(
        "status bookingType scheduledAt scheduledDateLocal scheduledTimeLocal slotLabel addressSnapshot customerId technicianId districtId"
      )
      .populate({
        path: "technicianId",
        select: "userId profileImage workStatus rating location locationUpdatedAt",
        populate: { path: "userId", select: "fname lname mobileNumber" },
      })
      .lean();

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const status = normalizeBookingStatus(booking.status);
    const technician = booking.technicianId && typeof booking.technicianId === "object"
      ? booking.technicianId
      : null;

    let location = null;
    let distanceKm = null;
    let etaMinutes = null;
    let stale = true;

    const coords = technician?.location?.coordinates;
    if (Array.isArray(coords) && coords.length === 2) {
      const [lng, lat] = coords;
      location = {
        latitude: Number(lat),
        longitude: Number(lng),
        updatedAt: technician.locationUpdatedAt || null,
      };
      const updatedAtMs = technician.locationUpdatedAt
        ? new Date(technician.locationUpdatedAt).getTime()
        : 0;
      stale = !updatedAtMs || Date.now() - updatedAtMs > 90 * 1000;

      const destLat = booking.addressSnapshot?.latitude;
      const destLng = booking.addressSnapshot?.longitude;
      if (destLat != null && destLng != null) {
        distanceKm = haversineKm(lat, lng, destLat, destLng);
        etaMinutes = estimateEtaMinutes(distanceKm);
      }
    }

    const user = technician?.userId && typeof technician.userId === "object" ? technician.userId : {};
    return res.status(200).json({
      success: true,
      message: "Tracking fetched successfully",
      result: {
        bookingId: String(booking._id),
        status,
        statusLabel: bookingStatusLabel(status),
        isActive: TRACKING_ACTIVE_STATUSES.includes(status),
        technician: technician
          ? {
              id: String(technician._id),
              name: [user.fname, user.lname].filter(Boolean).join(" ").trim() || "Your technician",
              phone: user.mobileNumber || null,
              image: technician.profileImage || null,
              rating: technician.rating?.avg ?? null,
              ratingCount: technician.rating?.count ?? 0,
            }
          : null,
        location,
        distanceKm,
        etaMinutes,
        stale,
        updatedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error.message,
    });
  }
};

/* =====================================================
   GET CANCELLATION REASONS (ALL ROLES)
===================================================== */
export const getCancellationReasons = async (req, res) => {
  const customerReasons = [
    { id: "change_of_plans", label: "Change of plans" },
    { id: "booked_by_mistake", label: "Booked by mistake" },
    { id: "technician_late", label: "Technician is late" },
    { id: "found_better_price", label: "Found better price elsewhere" },
    { id: "work_already_done", label: "Work already done" },
    { id: "other", label: "Other" }
  ];

  const technicianReasons = [
    { id: "traffic_heavy", label: "Heavy traffic / Distance too far" },
    { id: "vehicle_breakdown", label: "Vehicle breakdown" },
    { id: "personal_emergency", label: "Personal emergency" },
    { id: "wrong_service_selected", label: "Incorrect service selected by customer" },
    { id: "parts_unavailable", label: "Required parts unavailable" },
    { id: "other", label: "Other" }
  ];

  return res.status(200).json({
    success: true,
    result: {
      customer: customerReasons,
      technician: technicianReasons
    }
  });
};

/* =====================================================
   DELETE ALL CUSTOMER BOOKINGS (CLEANUP)
===================================================== */
export const deleteAllCustomerBookings = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only", result: {} });
    }

    const { userId } = req.user;

    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      // 1. Delete all Service Bookings for this customer
      const serviceBookings = await ServiceBooking.find({ customerId: userId }).select("_id").session(session);
      const bookingIds = serviceBookings.map(b => b._id);

      await ServiceBooking.deleteMany({ customerId: userId }).session(session);

      // 2. Delete associated Job Broadcasts
      await JobBroadcast.deleteMany({ bookingId: { $in: bookingIds } }).session(session);

      // 3. Delete all Product Bookings for this customer
      await ProductBooking.deleteMany({ customerId: userId }).session(session);
    });
    session.endSession();

    console.log(`🗑️ Customer ${userId} wiped their entire booking history.`);

    return res.status(200).json({
      success: true,
      message: "All service and product bookings deleted successfully",
      result: {},
    });
  } catch (error) {
    console.error("deleteAllCustomerBookings Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error during cleanup",
      result: { error: error.message },
    });
  }
};

// 🔄 Re-export Book Again endpoints for modular accessibility
export { getCompletedServices, rebookService } from "./bookAgainController.js";

/* =====================================================
   DELETE A SINGLE SERVICE BOOKING (CUSTOMER)
   - Customer can only delete their own booking.
   - Deletion is blocked once money is involved (paid) or a
     technician is engaged/completed to protect financial integrity
     and audit trail. Allowed states: pending / broadcasted /
     cancelled / expired (i.e. technicianId === null and not paid).
   - Cascades to the booking's broadcast / offer / outbox rows.
   ===================================================== */
const DELETABLE_BOOKING_STATUSES = ["pending", "broadcasted", "cancelled", "expired"];

export const deleteServiceBooking = async (req, res) => {
  try {
    if (req.user?.role !== "Customer") {
      return res.status(403).json({ success: false, message: "Customer access only", result: {} });
    }

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, message: "Booking id is required", result: {} });
    }

    const booking = await ServiceBooking.findOne({ _id: id, customerId: req.user.userId });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found", result: {} });
    }

    // 🔒 Guard: protect paid / in-progress / technician-engaged bookings
    if (booking.paymentStatus === "paid") {
      return res.status(409).json({
        success: false,
        message: "Cannot delete a booking that has been paid. Cancel it instead.",
        result: {},
      });
    }
    if (booking.technicianId) {
      return res.status(409).json({
        success: false,
        message: "Cannot delete a booking assigned to a technician. Cancel it instead.",
        result: {},
      });
    }
    if (!DELETABLE_BOOKING_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete a booking in '${booking.status}' state. Cancel it instead.`,
        result: {},
      });
    }

    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await ServiceBooking.deleteOne({ _id: booking._id }).session(session);
      await JobBroadcast.deleteMany({ bookingId: booking._id }).session(session);
      await TechnicianBookingOffer.deleteMany({ bookingId: booking._id }).session(session);
      await BookingOutbox.deleteMany({ bookingId: booking._id }).session(session);
      await DispatchOutbox.deleteMany({ bookingId: booking._id }).session(session);
    });
    session.endSession();

    console.log(`🗑️ Customer ${req.user.userId} deleted booking ${booking._id}`);

    return res.status(200).json({
      success: true,
      message: "Booking deleted successfully",
      result: { deletedBookingId: String(booking._id) },
    });
  } catch (error) {
    console.error("deleteServiceBooking Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error while deleting booking",
      result: { error: error.message },
    });
  }
};

/* =====================================================
   HARD DELETE DISABLED — SOFT ARCHIVE ONLY
   ===================================================== */
export const deleteBookingAsAdmin = async (req, res) => {
  return res.status(410).json({
    success: false,
    code: "HARD_DELETE_DISABLED",
    message: "Hard deleting bookings is disabled to preserve GST, payout, and audit records. Use archive instead.",
    result: {},
  });
};

/* =====================================================
   ADMIN CANCEL BOOKING (TRANSACTIONAL & IDEMPOTENT)
   PUT /api/user/booking/admin/:id/cancel
   ===================================================== */
export const adminCancelBooking = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { id } = req.params;
    const rawReason = req.body?.reason;
    const cleanReason = String(rawReason || "").trim();
    const feeMode = String(req.body?.feeMode || "waive").trim().toLowerCase();

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking ID", result: {} });
    }
    if (!cleanReason) {
      return res.status(400).json({
        success: false,
        code: "REASON_REQUIRED",
        message: "A cancellation reason is required.",
        result: {},
      });
    }
    if (!["waive", "policy"].includes(feeMode)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_FEE_MODE",
        message: "feeMode must be 'waive' or 'policy'.",
        result: {},
      });
    }

    const now = new Date();
    let idempotentBooking = null;
    let cancelledBooking = null;
    let releasedTechId = null;
    let effectiveFeePaise = 0;
    let feeRule = null;

    await session.withTransaction(async () => {
      const live = await ServiceBooking.findById(id).session(session);
      if (!live) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        err.code = "BOOKING_NOT_FOUND";
        throw err;
      }
      assertDistrictInScope(req, live.districtId, "booking");

      if (
        ["cancelled", "canceled"].includes(live.status) &&
        live.cancellationStatus === "admin_cancelled"
      ) {
        idempotentBooking = live;
        effectiveFeePaise = Math.max(0, toPaise(live.cancellationFeePaise));
        feeRule = live.cancellationFeeRule || null;
        return;
      }

      if (["completed", "expired", "cancelled", "canceled"].includes(live.status)) {
        const err = new Error(`Booking is already ${live.status} and cannot be cancelled.`);
        err.statusCode = 409;
        err.code = "BOOKING_CLOSED";
        throw err;
      }

      if (feeMode === "policy") {
        const quote = await computeCancellationQuote({ booking: live, now });
        effectiveFeePaise = Math.max(0, toPaise(quote.feePaise));
        feeRule = quote.rule || null;
      } else {
        effectiveFeePaise = 0;
        feeRule = "admin_waived";
      }
      const effectiveFee = paiseToRupees(effectiveFeePaise);

      releasedTechId = live.technicianId || null;
      const attemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;

      const updateDoc = {
        $set: {
          status: "cancelled",
          cancelledBy: "admin",
          cancelledAt: now,
          cancelReason: "admin_cancel",
          cancellationStatus: "admin_cancelled",
          cancellationFee: effectiveFee,
          cancellationFeePaise: effectiveFeePaise,
          cancellationFeeRule: feeRule,
          cancellationFeeComputedAt: now,
          cancellationFeeStatus: effectiveFeePaise > 0 ? "not_collected" : "waived",
          reacceptEligible: false,
          assignmentStatus: "released",
          autoCancelAt: null,
          "scheduledPool.adminReviewStatus": "closed",
          "scheduledPool.reviewNote": cleanReason,
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
        },
        $inc: { version: 1 },
      };

      if (releasedTechId) {
        updateDoc.$push = {
          assignmentAttempts: {
            technicianId: releasedTechId,
            attemptNumber: attemptCount + 1,
            status: "released",
            acceptedAt: live.assignedAt || null,
            releasedAt: now,
            releaseReason: `admin_cancel: ${cleanReason}`,
            reason: cleanReason,
            assignedBy: req.user?.userId || null,
            assignedByRole: req.user?.role || "Admin",
          },
        };
      }

      cancelledBooking = await ServiceBooking.findOneAndUpdate(
        { _id: id, status: live.status },
        updateDoc,
        { returnDocument: "after", session }
      );
      if (!cancelledBooking) {
        const err = new Error("Booking state changed concurrently. Please refresh and retry.");
        err.statusCode = 409;
        err.code = "BOOKING_ASSIGNMENT_CONFLICT";
        throw err;
      }

      await releaseScheduledSlot({ bookingId: id, reason: "admin_cancel", session });

      await JobBroadcast.updateMany(
        { bookingId: id, status: "sent" },
        { $set: { status: "expired", expiredAt: now, expiredReason: "admin_cancel" } },
        { session }
      );
      await TechnicianBookingOffer.updateMany(
        { bookingId: id, decision: "offered" },
        { $set: { decision: "superseded", respondedAt: now } },
        { session }
      );
      await DispatchOutbox.updateMany(
        { bookingId: id, status: { $in: ["pending", "inflight"] } },
        { $set: { status: "done", completedAt: now, lastError: "admin_cancel" } },
        { session }
      );

      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || "Admin",
        action: "ADMIN_BOOKING_CANCEL",
        targetType: "ServiceBooking",
        targetId: id,
        before: { status: live.status, technicianId: releasedTechId ? String(releasedTechId) : null },
        after: {
          status: "cancelled",
          cancellationStatus: "admin_cancelled",
          cancellationFeePaise: effectiveFeePaise,
          feeMode,
        },
        reason: cleanReason,
        session,
      });
    });

    await closeActiveChallengesForBooking(id, { to: "cancelled" }).catch(() => {});

    const settlementBooking = idempotentBooking || cancelledBooking;
    let settlement = null;
    try {
      settlement = await settleCancellationPayment({
        booking: settlementBooking,
        feePaise: effectiveFeePaise,
        reason: "admin_cancellation",
      });
    } catch (settlementError) {
      console.error("adminCancelBooking settlement failed:", settlementError.message);
    }

    if (idempotentBooking) {
      return res.status(200).json({
        success: true,
        message: "Booking already cancelled by admin",
        result: {
          bookingId: idempotentBooking._id,
          status: idempotentBooking.status,
          cancellationStatus: idempotentBooking.cancellationStatus,
          cancellationFee: paiseToRupees(effectiveFeePaise),
          cancellationFeePaise: effectiveFeePaise,
          cancellationFeeRule: feeRule,
          cancellationFeeStatus: settlement?.feeStatus || idempotentBooking.cancellationFeeStatus,
          refundAmountPaise: settlement?.refundAmountPaise || 0,
          cancellationRefundStatus: settlement?.refundStatus || null,
          idempotent: true,
          actionTaken: "admin_booking_cancelled",
        },
      });
    }

    const io = req.io || req.app?.get?.("io") || null;
    const customerId = cancelledBooking?.customerId?._id || cancelledBooking?.customerId;
    if (customerId) {
      await notify({
        eventType: "BOOKING_CANCELLED",
        recipientId: customerId,
        recipientType: "customer",
        data: { bookingCode: String(id).slice(-6).toUpperCase(), reason: cleanReason },
        source: { type: "booking", id: String(id) },
        idempotencyKey: `admin_cancel:${id}:customer:${customerId}`,
      }).catch(() => {});
    }
    if (releasedTechId) {
      emitJobsChanged(io, releasedTechId, { action: "booking_cancelled_by_admin", bookingId: id });
      // RT5: explicit, immediate cancel notice for the technician app (the
      // notify() socket copy below goes through the outbox worker and lags).
      io?.to(`technician_${releasedTechId}`).emit("booking:cancelled", {
        bookingId: String(id),
        bookingCode: String(id).slice(-6).toUpperCase(),
        cancelledBy: "admin",
        reason: cleanReason,
        message: `Booking ${String(id).slice(-6).toUpperCase()} was cancelled by RightTouch support. Do not travel to this job.`,
      });
      await notify({
        eventType: "BOOKING_CANCELLED",
        recipientId: releasedTechId,
        recipientType: "technician",
        data: {
          bookingId: String(id),
          bookingCode: String(id).slice(-6).toUpperCase(),
          bookingType: cancelledBooking?.bookingType || "instant",
          reason: cleanReason,
          cancelledBy: "admin",
        },
        source: { type: "booking", id: String(id) },
        idempotencyKey: `admin_cancel:${id}:tech:${releasedTechId}`,
      }).catch(() => {});
    }
    if (io) {
      io.to("admin_dashboard").emit("booking_cancelled", {
        bookingId: String(id),
        cancelledBy: "admin",
        reason: cleanReason,
      });
      if (customerId) {
        emitBookingStatusToCustomer({
          io,
          booking: cancelledBooking,
          status: "cancelled",
          extra: { cancelReason: cleanReason, cancelledBy: "admin" },
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Booking cancelled by admin",
      result: {
        bookingId: cancelledBooking._id,
        status: cancelledBooking.status,
        cancellationStatus: cancelledBooking.cancellationStatus,
        cancellationFee: paiseToRupees(effectiveFeePaise),
        cancellationFeePaise: effectiveFeePaise,
        cancellationFeeRule: feeRule,
        cancellationFeeStatus: settlement?.feeStatus || cancelledBooking.cancellationFeeStatus,
        refundAmountPaise: settlement?.refundAmountPaise || 0,
        cancellationRefundStatus: settlement?.refundStatus || null,
        idempotent: false,
        actionTaken: "admin_booking_cancelled",
      },
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code,
      message: error?.message || "Failed to cancel booking",
      result: {},
    });
  } finally {
    session.endSession();
  }
};

/* =====================================================
   ADMIN RESCHEDULE BOOKING (TRANSACTIONAL & IDEMPOTENT)
   PUT /api/user/booking/admin/:id/reschedule
   ===================================================== */
export const adminRescheduleBooking = async (req, res) => {
  const session = await mongoose.startSession();
  let newCapacity = null;
  let oldHold = null;
  let transactionCommitted = false;
  try {
    await refreshSlotConfigIfStale();

    const { id } = req.params;
    const { scheduledDate, scheduledTime, reason, releaseTechnician = false } = req.body || {};
    const cleanReason = String(reason || "").trim();

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking ID", result: {} });
    }
    if (!cleanReason) {
      return res.status(400).json({
        success: false,
        code: "REASON_REQUIRED",
        message: "A reschedule reason is required.",
        result: {},
      });
    }

    const booking = await ServiceBooking.findById(id).lean();
    if (!booking) {
      return res.status(404).json({ success: false, code: "BOOKING_NOT_FOUND", message: "Booking not found", result: {} });
    }
    assertDistrictInScope(req, booking.districtId, "booking");
    if (booking.bookingType !== "schedule") {
      return res.status(400).json({
        success: false,
        code: "INVALID_BOOKING_TYPE",
        message: "Only scheduled bookings can be rescheduled.",
        result: {},
      });
    }
    if (["completed", "cancelled", "canceled", "expired"].includes(booking.status)) {
      return res.status(409).json({
        success: false,
        code: "BOOKING_CLOSED",
        message: `Cannot reschedule a booking that is already ${booking.status}.`,
        result: {},
      });
    }
    if (["on_the_way", "reached", "in_progress"].includes(booking.status)) {
      return res.status(409).json({
        success: false,
        code: "BOOKING_IN_PROGRESS",
        message: "Cannot reschedule a booking once technician travel or work has started.",
        result: {},
      });
    }

    const now = new Date();
    const schedule = resolveScheduleInput({ bookingType: "scheduled", scheduledDate, scheduledTime }, { now });
    if (schedule.error) {
      return res.status(400).json({
        success: false,
        code: schedule.errorCode || "INVALID_SCHEDULE",
        message: schedule.error,
        result: {},
      });
    }

    const newScheduledAt = schedule.scheduledAt;
    const oldScheduledAt = booking.scheduledAt ? new Date(booking.scheduledAt) : null;
    if (
      oldScheduledAt &&
      oldScheduledAt.getTime() === newScheduledAt.getTime() &&
      (!releaseTechnician || !booking.technicianId)
    ) {
      return res.status(200).json({
        success: true,
        message: "Booking is already scheduled for that slot",
        result: {
          bookingId: booking._id,
          scheduledAt: booking.scheduledAt,
          slotKey: booking.slotKey,
          slotLabel: booking.slotLabel,
          idempotent: true,
          actionTaken: "admin_booking_rescheduled",
        },
      });
    }

    oldHold = await getActiveHoldForBooking(booking._id);
    newCapacity = await acquireSlotCapacity({
      slotKey: schedule.slotKey,
      serviceId: booking.serviceId,
      districtId: booking.districtId,
      cityZoneId: booking.cityZoneId,
      latitude: null,
      longitude: null,
    });
    if (!newCapacity.ok) {
      return res.status(409).json({
        success: false,
        code: newCapacity.code || "SLOT_BUSY",
        message:
          newCapacity.code === "NO_ELIGIBLE_TECHNICIAN"
            ? "No technician is available for the requested slot."
            : "The requested slot has no remaining capacity.",
        result: {},
      });
    }

    const pooled = booking.scheduledPool?.enabled === true;
    const poolConfig = pooled ? await getScheduledPoolConfig() : null;
    let updatedBooking = null;
    let releasedTechId = null;
    let keptTechId = null;

    await session.withTransaction(async () => {
      const live = await ServiceBooking.findById(id).session(session);
      if (!live) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        err.code = "BOOKING_NOT_FOUND";
        throw err;
      }
      assertDistrictInScope(req, live.districtId, "booking");

      const willReleaseTech = Boolean(live.technicianId && releaseTechnician === true);
      if (live.technicianId && !willReleaseTech) {
        // Verify assigned technician has no conflict at the requested slot
        const conflictingSlot = await TechnicianSlot.findOne({
          technicianId: live.technicianId,
          slotKey: schedule.slotKey,
          active: true,
          bookingId: { $ne: live._id },
        })
          .session(session)
          .lean();
        if (conflictingSlot) {
          const err = new Error("Assigned technician already has another booking in this slot. Choose another slot or release technician.");
          err.statusCode = 409;
          err.code = "TECHNICIAN_SLOT_CONFLICT";
          throw err;
        }

        const techProfile = await TechnicianProfile.findById(live.technicianId)
          .select("location serviceBaseLocation availability notificationPreferences")
          .lean();
        const queueMap = await loadCommittedQueues([live.technicianId]);
        const queue = queueMap.get(String(live.technicianId));
        if (queue) {
          const filteredQueue = {
            ...queue,
            slots: (queue.slots || []).filter((s) => String(s.bookingId) !== String(live._id)),
            schedules: (queue.schedules || []).filter((s) => String(s._id || s.bookingId) !== String(live._id)),
          };
          const dayStart = startOfBusinessDayUtc(newScheduledAt);
          const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
          const countDay = filteredQueue.slots.filter((s) => {
            const st = new Date(s.slotStartAt).getTime();
            return st >= dayStart.getTime() && st < dayEnd.getTime();
          }).length;
          const maxDaily = techProfile?.notificationPreferences?.maxScheduledJobsPerDay ?? 3;
          if (countDay >= maxDaily) {
            const err = new Error(`Assigned technician already reached their ${maxDaily}-job daily limit on this date.`);
            err.statusCode = 409;
            err.code = "TECHNICIAN_SLOT_CONFLICT";
            throw err;
          }
          const techLoc = getTechnicianOrigin(techProfile, "schedule")?.location || null;
          const feasibility = evaluateJobFeasibility({
            techLocation: techLoc,
            candidateJob: { ...live.toObject(), scheduledAt: newScheduledAt, slotStartAt: schedule.slotStartAt, slotEndAt: schedule.slotEndAt },
            queue: filteredQueue,
          });
          if (!feasibility.feasible) {
            const err = new Error("Assigned technician has a schedule overlap for the selected time.");
            err.statusCode = 409;
            err.code = "TECHNICIAN_SLOT_CONFLICT";
            throw err;
          }
        }

        keptTechId = live.technicianId;
        await TechnicianSlot.updateMany(
          { bookingId: live._id, technicianId: keptTechId, active: true },
          { $set: { active: false, releasedAt: now, releaseReason: "admin_reschedule_slot_moved" } },
          { session }
        );
        await TechnicianSlot.create(
          [
            {
              technicianId: keptTechId,
              bookingId: live._id,
              slotKey: schedule.slotKey,
              slotStartAt: schedule.slotStartAt,
              slotEndAt: schedule.slotEndAt,
              role: "primary",
              active: true,
              source: "booking",
              assignedAt: now,
              metadata: { rescheduledBy: req.user?.userId || null, reason: cleanReason },
            },
          ],
          { session }
        );
      } else if (willReleaseTech) {
        releasedTechId = live.technicianId;
        await TechnicianSlot.updateMany(
          { bookingId: live._id, technicianId: releasedTechId, active: true },
          { $set: { active: false, releasedAt: now, releaseReason: "admin_reschedule_released" } },
          { session }
        );
      }

      const poolState = pooled
        ? buildScheduledPoolState({
            enabled: true,
            scheduledAt: newScheduledAt,
            escalationLeadMinutes: poolConfig?.escalationLeadMinutes,
            now,
          })
        : null;
      const autoCancelAt = pooled ? null : computeAutoCancelAt("schedule", newScheduledAt, now);
      const dispatchEligibleAt = pooled ? null : computeDispatchEligibleAt("schedule", newScheduledAt, now);

      const $set = {
        scheduledAt: newScheduledAt,
        slotKey: schedule.slotKey,
        slotValue: schedule.slotValue,
        slotLabel: schedule.slotLabel,
        slotStartAt: schedule.slotStartAt,
        slotEndAt: schedule.slotEndAt,
        timezone: schedule.timezone,
        scheduledDateLocal: schedule.scheduledDateLocal,
        scheduledTimeLocal: schedule.scheduledTimeLocal,
        originalScheduledAt: live.originalScheduledAt || oldScheduledAt,
        rescheduleStatus: "accepted",
        rescheduleRequestedAt: now,
        rescheduleRequestedBy: "admin",
        rescheduleReason: cleanReason,
        rescheduleRespondBy: null,
        "remindersSent.h24": false,
        "remindersSent.h1": false,
        "remindersSent.min15": false,
        "remindersSent.enforceOTW": false,
        "remindersSent.escalate25": false,
        "remindersSent.escalate15": false,
        "remindersSent.escalate10": false,
      };

      const attemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;
      const updateOp = { $set, $inc: { rescheduleCount: 1, version: 1 } };

      if (willReleaseTech || !live.technicianId) {
        $set.status = "pending";
        $set.technicianId = null;
        $set.assignmentStatus = "unassigned";
        $set.assignedAt = null;
        $set.customerStatusLabel = "Awaiting technician";
        $set.autoCancelAt = autoCancelAt;
        $set.dispatchEligibleAt = dispatchEligibleAt;
        $set.broadcastedAt = null;
        $set.broadcastStartedAt = pooled ? null : now;
        if (poolState) $set.scheduledPool = poolState;
        if (willReleaseTech) {
          $set.technicianSnapshot = { name: null, mobile: null, deleted: false };
          updateOp.$push = {
            assignmentAttempts: {
              technicianId: releasedTechId,
              attemptNumber: attemptCount + 1,
              status: "released",
              acceptedAt: live.assignedAt || null,
              releasedAt: now,
              releaseReason: `admin_reschedule: ${cleanReason}`,
              reason: cleanReason,
              assignedBy: req.user?.userId || null,
              assignedByRole: req.user?.role || "Admin",
            },
          };
        }
        await JobBroadcast.updateMany(
          { bookingId: live._id, status: { $in: ["sent", "expired", "rejected"] } },
          { $set: { status: "expired", expiredAt: now, expiredReason: "admin_rescheduled" } },
          { session }
        );
        await TechnicianBookingOffer.updateMany(
          { bookingId: live._id, decision: "offered" },
          { $set: { decision: "superseded", respondedAt: now } },
          { session }
        );
        await DispatchOutbox.updateMany(
          { bookingId: live._id, status: { $in: ["pending", "inflight"] } },
          { $set: { status: "done", completedAt: now, lastError: "admin_rescheduled" } },
          { session }
        );
      } else if (keptTechId && pooled) {
        $set["scheduledPool.overdueAt"] = null;
      }

      updatedBooking = await ServiceBooking.findOneAndUpdate(
        { _id: live._id },
        updateOp,
        { returnDocument: "after", session }
      );

      await SlotHold.updateOne(
        { bookingId: live._id, active: true },
        {
          $set: {
            slotKey: schedule.slotKey,
            slotStartAt: schedule.slotStartAt,
            slotEndAt: schedule.slotEndAt,
            capacityKeys: newCapacity.capacityKeys,
            expiresAt: pooled ? newScheduledAt : autoCancelAt || newScheduledAt,
          },
        },
        { session }
      );

      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || "Admin",
        action: "ADMIN_BOOKING_RESCHEDULED",
        targetType: "ServiceBooking",
        targetId: live._id,
        before: {
          scheduledAt: oldScheduledAt,
          slotKey: live.slotKey,
          technicianId: live.technicianId ? String(live.technicianId) : null,
        },
        after: {
          scheduledAt: newScheduledAt,
          slotKey: schedule.slotKey,
          technicianId: updatedBooking.technicianId ? String(updatedBooking.technicianId) : null,
          releasedTechnician: willReleaseTech,
        },
        reason: cleanReason,
        session,
      });
    });

    transactionCommitted = true;

    if (oldHold?.capacityKeys?.length) {
      await releaseSlotCapacity(oldHold.capacityKeys, { confirmed: oldHold.status === "confirmed" }).catch(() => {});
    }

    const io = req.io || req.app?.get?.("io") || null;
    if (io) {
      if (releasedTechId) {
        emitJobsChanged(io, releasedTechId, { action: "job_rescheduled_released", bookingId: id });
      }
      if (keptTechId) {
        emitJobsChanged(io, keptTechId, { action: "job_rescheduled", bookingId: id });
      }
      io.to("admin_dashboard").emit("booking_rescheduled", {
        bookingId: String(id),
        scheduledAt: newScheduledAt.toISOString(),
        slotLabel: schedule.slotLabel,
      });
    }

    return res.status(200).json({
      success: true,
      message: releasedTechId
        ? "Booking rescheduled and technician released back to the pool"
        : "Booking rescheduled successfully",
      result: {
        bookingId: updatedBooking._id,
        scheduledAt: updatedBooking.scheduledAt,
        slotKey: updatedBooking.slotKey,
        slotLabel: updatedBooking.slotLabel,
        technicianReleased: Boolean(releasedTechId),
        idempotent: false,
        actionTaken: "admin_booking_rescheduled",
      },
    });
  } catch (error) {
    if (!transactionCommitted && newCapacity?.capacityKeys?.length) {
      await releaseSlotCapacity(newCapacity.capacityKeys, { confirmed: false }).catch(() => {});
    }
    return res.status(error?.statusCode || (error?.code === 11000 ? 409 : 500)).json({
      success: false,
      code: error?.code || (error?.code === 11000 ? "TECHNICIAN_SLOT_CONFLICT" : undefined),
      message: error?.message || "Failed to reschedule booking",
      result: {},
    });
  } finally {
    session.endSession();
  }
};

/* =====================================================
   ADMIN SOFT-ARCHIVE BOOKING (IDEMPOTENT, TERMINAL ONLY)
   PUT /api/user/booking/admin/:id/archive
   ===================================================== */
export const adminArchiveBooking = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "Archived by admin").trim();
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid booking ID", result: {} });
    }

    const booking = await ServiceBooking.findById(id);
    if (!booking) {
      return res.status(404).json({ success: false, code: "BOOKING_NOT_FOUND", message: "Booking not found", result: {} });
    }
    assertDistrictInScope(req, booking.districtId, "booking");
    if (booking.isArchived) {
      return res.status(200).json({
        success: true,
        message: "Booking already archived",
        result: {
          bookingId: booking._id,
          isArchived: true,
          idempotent: true,
          actionTaken: "admin_booking_archived",
        },
      });
    }
    if (!["completed", "cancelled", "canceled", "expired"].includes(booking.status)) {
      return res.status(409).json({
        success: false,
        code: "BOOKING_NOT_TERMINAL",
        message: "Only completed, cancelled, or expired bookings can be archived.",
        result: {},
      });
    }

    const now = new Date();
    const updated = await ServiceBooking.findByIdAndUpdate(
      id,
      {
        $set: {
          isArchived: true,
          archivedAt: now,
          archivedBy: req.user?.userId || null,
          archiveReason: reason,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    );

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || "Admin",
      action: "ADMIN_BOOKING_ARCHIVE",
      targetType: "ServiceBooking",
      targetId: id,
      before: { isArchived: false },
      after: { isArchived: true, archivedAt: now },
      reason,
    });

    return res.status(200).json({
      success: true,
      message: "Booking archived",
      result: {
        bookingId: updated._id,
        isArchived: true,
        archivedAt: updated.archivedAt,
        idempotent: false,
        actionTaken: "admin_booking_archived",
      },
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code,
      message: error?.message || "Failed to archive booking",
      result: {},
    });
  }
};

/* =====================================================
   ADMIN FORCE-COMPLETE BOOKING (STUCK OVERTIME RESOLUTION)
   ===================================================== */
export const adminForceCompleteBooking = async ({
  bookingId,
  reason,
  adminUser,
  io = null,
}) => {
  const cleanReason = String(reason || "").trim() || "Marked completed by admin";
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    const err = new Error("Invalid booking ID");
    err.statusCode = 400;
    err.code = "INVALID_ID";
    throw err;
  }

  const booking = await ServiceBooking.findById(bookingId);
  if (!booking) {
    const err = new Error("Booking not found");
    err.statusCode = 404;
    err.code = "BOOKING_NOT_FOUND";
    throw err;
  }
  if (booking.status === "completed") {
    return booking;
  }
  if (["cancelled", "canceled", "expired"].includes(booking.status)) {
    const err = new Error(`Cannot complete a ${booking.status} booking.`);
    err.statusCode = 409;
    err.code = "BOOKING_CLOSED";
    throw err;
  }
  if (!booking.technicianId) {
    const err = new Error("Cannot complete a booking with no assigned technician.");
    err.statusCode = 409;
    err.code = "BOOKING_NOT_ASSIGNED";
    throw err;
  }

  const now = new Date();
  const prevStatus = booking.status;
  const updated = await ServiceBooking.findOneAndUpdate(
    { _id: bookingId, status: prevStatus },
    {
      $set: {
        status: "completed",
        completedAt: now,
        assignmentStatus: "released",
        autoCancelAt: null,
        "scheduledPool.adminReviewStatus": "closed",
        "scheduledPool.reviewNote": cleanReason,
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    const err = new Error("Booking state changed concurrently. Refresh and retry.");
    err.statusCode = 409;
    err.code = "CONCURRENT_MODIFICATION";
    throw err;
  }

  if (updated.bookingType === "schedule") {
    await releaseScheduledSlot({ bookingId, reason: "admin_force_complete" }).catch(() => {});
  }

  await writeAuditLog({
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Admin",
    action: "ADMIN_FORCE_COMPLETE_BOOKING",
    targetType: "ServiceBooking",
    targetId: bookingId,
    before: { status: prevStatus },
    after: { status: "completed", completedAt: now },
    reason: cleanReason,
  });

  await fireBookingCompletedSideEffects(updated, updated.technicianId, io);
  return updated;
};


