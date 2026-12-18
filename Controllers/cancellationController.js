import mongoose from "mongoose";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Payment from "../Schemas/Payment.js";
import User from "../Schemas/User.js";
import Refund from "../Schemas/Refund.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import Report from "../Schemas/Report.js";
import AuditLog from "../Schemas/AuditLog.js";
import { recordCancellationManualRefund } from "../Services/complaintRefundService.js";
import { writeAuditLog } from "../Utils/audit.js";
import { postLedgerEntry } from "../Utils/ledger.js";
import { failFromError } from "../Utils/apiResponse.js";
import { toPaise } from "../Utils/money.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
} from "../Utils/districtScope.js";
import {
  computeCancellationQuote,
  getCancellationPolicyOverview,
  normalizeBookingType,
  publishPolicy,
  saveDraftPolicy,
  validateCancellationRules,
} from "../Utils/cancellationPolicy.js";
import { resolveAdminSearchRefs } from "../Utils/adminSearch.js";
import { parseObjectIdParam } from "../Utils/safeQuery.js";

const BOOKING_TYPE_KEYS = new Set(["instant", "schedule", "scheduled"]);

const toBookingTypeParam = (value) => {
  const normalized = String(value || "").toLowerCase();
  if (!BOOKING_TYPE_KEYS.has(normalized)) {
    const err = new Error("bookingType must be instant or scheduled");
    err.statusCode = 400;
    throw err;
  }
  return normalizeBookingType(normalized);
};

const feeStatusOf = (booking) => {
  const feePaise = Math.max(0, Number(booking?.cancellationFeePaise) || 0);
  return booking?.cancellationFeeStatus || (feePaise > 0 ? "not_collected" : "waived");
};

const postManualCancellationFeeLedger = async (booking, amountPaise) => {
  const amount = Math.max(0, Number(amountPaise) || 0);
  if (amount <= 0) return;
  await postLedgerEntry({
    type: "cancellation_fee",
    direction: "credit",
    amountPaise: amount,
    idempotencyKey: `cancellation-fee:${booking._id}:manual`,
    refs: { bookingId: booking._id, paymentId: booking.paymentId || null },
    description: "Cancellation fee marked collected by Owner",
    metadata: {
      bookingId: String(booking._id),
      reference: booking.cancellationFeeCollectionReference || null,
    },
  });
};

// Technician name for cancellation rows (TechnicianProfile -> User).
const TECHNICIAN_NAME_POPULATE = {
  path: "technicianId",
  select: "userId",
  populate: { path: "userId", select: "fname lname" },
};

const serializeCancellation = (booking) => {
  const customer = booking.customerId;
  const service = booking.serviceId;
  const customerName = customer
    ? `${customer.fname || ""} ${customer.lname || ""}`.trim()
    : "";
  // technicianId is populated with its userId (name) by the admin queries.
  const technician = booking.technicianId;
  const technicianUser =
    technician && typeof technician === "object" ? technician.userId : null;
  const technicianName =
    technicianUser && typeof technicianUser === "object"
      ? `${technicianUser.fname || ""} ${technicianUser.lname || ""}`.trim() || null
      : null;
  const feePaise = Math.max(0, Number(booking.cancellationFeePaise) || 0);
  const collectedPaise = Math.max(0, Number(booking.cancellationFeeCollectedPaise) || 0);
  const refundAmountPaise = Math.max(0, Number(booking.cancellationRefundAmountPaise) || 0);
  const technicianPenaltyPaise = Math.max(0, Number(booking.technicianPenaltyPaise) || 0);
  const technicianPenaltyDebitedPaise = Math.max(
    0,
    Number(booking.technicianPenaltyDebitedPaise) || 0
  );
  const technicianPenaltyDuesPaise = Math.max(
    0,
    technicianPenaltyPaise - technicianPenaltyDebitedPaise
  );

  return {
    bookingId: booking._id,
    bookingCode: String(booking._id).slice(-6).toUpperCase(),
    bookingType: normalizeBookingType(booking.bookingType),
    status: booking.status,
    cancellationStatus: booking.cancellationStatus,
    cancelledBy: booking.cancelledBy || null,
    cancelledAt: booking.cancelledAt || null,
    reason: booking.cancelReason || null,
    feePaise,
    fee: feePaise / 100,
    feeCollectedPaise: collectedPaise,
    feeCollected: collectedPaise / 100,
    feeStatus: feeStatusOf(booking),
    technicianPenaltyPaise,
    technicianPenalty: technicianPenaltyPaise / 100,
    technicianPenaltyDebitedPaise,
    technicianPenaltyDuesPaise,
    technicianCancelPenaltyRule: booking.technicianCancelPenaltyRule || null,
    assignmentAttempts: Array.isArray(booking.assignmentAttempts)
      ? booking.assignmentAttempts
      : [],
    refundAmountPaise,
    refundAmount: refundAmountPaise / 100,
    refundId: booking.cancellationRefundId || null,
    refundStatus: booking.cancellationRefundStatus || null,
    settlementAt: booking.cancellationSettlementAt || null,
    feeWaivedReason: booking.cancellationFeeWaivedReason || null,
    feeCollectedAt: booking.cancellationFeeCollectedAt || null,
    adminNote: booking.cancellationAdminNote || null,
    adminNoteUpdatedAt: booking.cancellationAdminNoteUpdatedAt || null,
    customerName: customerName || "Customer",
    customerMobile: customer?.mobileNumber || null,
    serviceName: service?.serviceName || "Service",
    customerId: customer?._id || customer || null,
    technicianId:
      technician && typeof technician === "object" ? technician._id || null : technician || null,
    technicianName,
    districtId: booking.districtId || null,
    scheduledAt: booking.scheduledAt || null,
    createdAt: booking.createdAt || null,
    cancelledAt: booking.cancelledAt || null,
    needsAction:
      (feePaise > 0 && !["collected", "waived"].includes(feeStatusOf(booking))) ||
      [
        "manual_refund_required",
        "manual_review",
        "failed",
        "unretryable",
        "draft",
        "verified",
      ].includes(booking.cancellationRefundStatus),
  };
};

/* ============ OWNER: POLICY READ ============ */
export const getCancellationPolicies = async (req, res) => {
  try {
    const result = await getCancellationPolicyOverview();
    return res.status(200).json({
      success: true,
      message: "Cancellation policies fetched",
      result,
    });
  } catch (error) {
    return failFromError(res, error, "Failed to fetch cancellation policies");
  }
};

/* ============ OWNER: SAVE DRAFT ============ */
export const saveCancellationPolicy = async (req, res) => {
  try {
    const bookingType = toBookingTypeParam(req.params.bookingType);
    const rulesInput = req.body?.rules ?? req.body;
    const rules = validateCancellationRules(bookingType, rulesInput);

    const draft = await saveDraftPolicy({
      bookingType,
      rules,
      actorId: req.user?.userId || null,
    });

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "CANCELLATION_POLICY_DRAFT_SAVE",
      targetType: "CancellationPolicy",
      targetId: draft._id,
      before: null,
      after: { bookingType, rules },
      reason: "Owner saved cancellation policy draft",
      metadata: { bookingType, version: draft.version },
    });

    const result = await getCancellationPolicyOverview();
    return res.status(200).json({
      success: true,
      message: "Cancellation policy draft saved",
      result,
    });
  } catch (error) {
    return failFromError(res, error, "Failed to save cancellation policy");
  }
};

/* ============ OWNER: PUBLISH ============ */
export const publishCancellationPolicy = async (req, res) => {
  try {
    const bookingType = toBookingTypeParam(req.params.bookingType);
    const hasRules = req.body?.rules !== undefined || req.body?.travellingFeePaise !== undefined;
    const rules = hasRules
      ? validateCancellationRules(bookingType, req.body?.rules ?? req.body)
      : undefined;

    const published = await publishPolicy({
      bookingType,
      rules,
      actorId: req.user?.userId || null,
    });

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "CANCELLATION_POLICY_PUBLISH",
      targetType: "CancellationPolicy",
      targetId: published._id,
      before: null,
      after: { bookingType, version: published.version, rules: published.rules },
      reason: "Owner published cancellation policy",
      metadata: { bookingType, version: published.version },
    });

    const result = await getCancellationPolicyOverview();
    return res.status(200).json({
      success: true,
      message: `Cancellation policy published (v${published.version})`,
      result,
    });
  } catch (error) {
    return failFromError(res, error, "Failed to publish cancellation policy");
  }
};

/* ============ CUSTOMER: QUOTE BEFORE CONFIRM ============ */
export const getCancellationQuote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error("Invalid booking ID format");
      err.statusCode = 400;
      throw err;
    }

    const booking = await ServiceBooking.findById(id);
    if (!booking) {
      const err = new Error("Booking not found");
      err.statusCode = 404;
      throw err;
    }

    if (
      req.user?.role !== "Customer" ||
      String(booking.customerId) !== String(req.user?.userId)
    ) {
      const err = new Error("Access denied");
      err.statusCode = 403;
      throw err;
    }

    if (booking.status === "in_progress") {
      const err = new Error("Service work has already started. Contact support for assistance.");
      err.statusCode = 409;
      err.code = "CANCELLATION_CLOSED";
      throw err;
    }
    if (["cancelled", "completed"].includes(booking.status)) {
      const err = new Error("Booking cannot be cancelled in its current state");
      err.statusCode = 409;
      throw err;
    }

    const quote = await computeCancellationQuote({ booking, now: new Date() });
    const payment = await Payment.findOne({ bookingId: booking._id, status: "success" })
      .select("capturedAmountPaise totalAmountPaise amountRefundedPaise")
      .lean();
    const capturedPaise = toPaise(
      payment?.capturedAmountPaise ?? payment?.totalAmountPaise ?? 0
    );
    const alreadyRefundedPaise = toPaise(payment?.amountRefundedPaise || 0);
    const refundablePaise = Math.max(0, capturedPaise - alreadyRefundedPaise);
    const refundAmountPaise = Math.max(0, refundablePaise - quote.feePaise);

    return res.status(200).json({
      success: true,
      message: quote.feePaise > 0 ? "Cancellation fee applies" : "Free cancellation",
      result: {
        ...quote,
        hasCapturedPayment: Boolean(payment),
        capturedPaise,
        alreadyRefundedPaise,
        refundAmountPaise,
        refundAmount: refundAmountPaise / 100,
        refundStatus: payment ? (refundAmountPaise > 0 ? "eligible" : "not_required") : "no_payment",
      },
    });
  } catch (error) {
    return failFromError(res, error, "Failed to fetch cancellation quote");
  }
};

/* ============ ADMIN/OWNER: RECENT CANCELLATIONS ============ */
export const listCancellations = async (req, res) => {
  try {
    const scopedDistrictIds = resolveScopedDistrictIds(req);
    const pageRaw = Number(req.query.page);
    const page = Number.isFinite(pageRaw) ? Math.max(Math.round(pageRaw), 1) : 1;
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.round(limitRaw), 1), 100)
      : 25;

    const query = { status: { $in: ["cancelled", "canceled"] } };
    if (scopedDistrictIds) query.districtId = { $in: scopedDistrictIds };

    const customerId = parseObjectIdParam(req.query.customerId, "customerId");
    if (customerId) query.customerId = customerId;

    const technicianId = parseObjectIdParam(req.query.technicianId, "technicianId");
    if (technicianId) query.technicianId = technicianId;

    const pendingFeeCondition = {
      $and: [
        { $gt: [{ $ifNull: ["$cancellationFeePaise", 0] }, 0] },
        { $ne: [{ $ifNull: ["$cancellationFeeStatus", "not_collected"] }, "collected"] },
        { $ne: [{ $ifNull: ["$cancellationFeeStatus", "not_collected"] }, "waived"] },
      ],
    };
    const pendingFeeQuery = {
      cancellationFeePaise: { $gt: 0 },
      cancellationFeeStatus: { $nin: ["collected", "waived"] },
    };

    const andConditions = [];

    const feeStatusFilter = String(req.query.feeStatus || "").trim().toLowerCase();
    if (feeStatusFilter === "pending") {
      andConditions.push(pendingFeeQuery);
    } else if (["collected", "waived", "not_collected", "disputed"].includes(feeStatusFilter)) {
      query.cancellationFeeStatus = feeStatusFilter;
    }

    const bookingTypeFilter = String(req.query.bookingType || "").trim().toLowerCase();
    if (["instant", "schedule", "scheduled"].includes(bookingTypeFilter)) {
      query.bookingType = normalizeBookingType(bookingTypeFilter);
    }

    const cancellationStatusFilter = String(req.query.cancellationStatus || "").trim();
    if (cancellationStatusFilter) {
      query.cancellationStatus = cancellationStatusFilter;
    }

    const cancelledByFilter = String(req.query.cancelledBy || "").trim().toLowerCase();
    if (["customer", "admin", "technician", "system"].includes(cancelledByFilter)) {
      query.cancelledBy = cancelledByFilter;
    }

    const from = req.query.from ? new Date(req.query.from) : null;
    const to = req.query.to ? new Date(req.query.to) : null;
    if (from && Number.isFinite(from.getTime())) query.cancelledAt = { ...(query.cancelledAt || {}), $gte: from };
    if (to && Number.isFinite(to.getTime())) query.cancelledAt = { ...(query.cancelledAt || {}), $lte: to };

    const needsActionFilter = String(req.query.needsAction || "").toLowerCase();
    if (["true", "1", "yes"].includes(needsActionFilter)) {
      andConditions.push({
        $or: [
          pendingFeeQuery,
          {
            cancellationRefundStatus: {
              $in: [
                "manual_refund_required",
                "manual_review",
                "failed",
                "unretryable",
                "unrefundable_source",
              ],
            },
          },
        ],
      });
    }

    // "Refunds" tab: cancellations that have a refund at any stage.
    const hasRefundFilter = String(req.query.hasRefund || "").toLowerCase();
    if (["true", "1", "yes"].includes(hasRefundFilter)) {
      andConditions.push({
        cancellationRefundStatus: { $nin: [null, "", "not_required"] },
      });
    }

    const search = String(req.query.search || "").trim().replace(/^#/, "").slice(0, 100);
    if (search) {
      const escaped = search.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
      const regex = new RegExp(escaped, "i");
      const or = [
        { cancelReason: regex },
        {
          $expr: {
            $regexMatch: { input: { $toString: "$_id" }, regex: escaped, options: "i" },
          },
        },
      ];
      if (mongoose.Types.ObjectId.isValid(search)) {
        or.push({ _id: new mongoose.Types.ObjectId(search) });
      }
      const matchingCustomers = await User.find({
        $or: [{ fname: regex }, { lname: regex }, { mobileNumber: regex }],
      })
        .select("_id")
        .limit(50)
        .lean();
      if (matchingCustomers.length > 0) {
        or.push({ customerId: { $in: matchingCustomers.map((row) => row._id) } });
      }
      // Service name, and the technician by name/phone, as the list shows them.
      const refs = await resolveAdminSearchRefs(search);
      if (refs.serviceIds.length > 0) or.push({ serviceId: { $in: refs.serviceIds } });
      if (refs.technicianIds.length > 0) or.push({ technicianId: { $in: refs.technicianIds } });
      andConditions.push({ $or: or });
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    const [bookings, summaryRows] = await Promise.all([
      ServiceBooking.find(query)
        .sort({ cancelledAt: -1, updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select(
          "bookingType status cancellationStatus cancelledBy cancelledAt cancelReason cancellationFeePaise cancellationFeeStatus cancellationFeeCollectedPaise cancellationRefundAmountPaise cancellationRefundStatus cancellationSettlementAt cancellationAdminNote technicianPenaltyPaise technicianPenaltyDebitedPaise technicianCancelPenaltyRule assignmentAttempts customerId technicianId serviceId districtId scheduledAt createdAt"
        )
        .populate("customerId", "fname lname mobileNumber")
        .populate("serviceId", "serviceName")
        .populate(TECHNICIAN_NAME_POPULATE)
        .lean(),
      ServiceBooking.aggregate([
        { $match: query },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            pendingFeeCount: { $sum: { $cond: [pendingFeeCondition, 1, 0] } },
            pendingFeePaise: {
              $sum: {
                $cond: [pendingFeeCondition, { $ifNull: ["$cancellationFeePaise", 0] }, 0],
              },
            },
            collectedFeePaise: {
              $sum: {
                $cond: [
                  { $eq: ["$cancellationFeeStatus", "collected"] },
                  {
                    $cond: [
                      { $gt: [{ $ifNull: ["$cancellationFeeCollectedPaise", 0] }, 0] },
                      "$cancellationFeeCollectedPaise",
                      { $ifNull: ["$cancellationFeePaise", 0] },
                    ],
                  },
                  0,
                ],
              },
            },
            waivedCount: {
              $sum: { $cond: [{ $eq: ["$cancellationFeeStatus", "waived"] }, 1, 0] },
            },
            refundedPaise: {
              $sum: {
                $cond: [
                  { $eq: ["$cancellationRefundStatus", "processed"] },
                  { $ifNull: ["$cancellationRefundAmountPaise", 0] },
                  0,
                ],
              },
            },
            refundsInProgress: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      "$cancellationRefundStatus",
                      ["draft", "verified", "approved", "executing", "retrying"],
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            manualRefundCount: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      "$cancellationRefundStatus",
                      ["manual_refund_required", "manual_review", "failed", "unrefundable_source"],
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    const summaryRow = summaryRows[0] || {};
    const summary = {
      total: summaryRow.total || 0,
      pendingFeeCount: summaryRow.pendingFeeCount || 0,
      pendingFeePaise: summaryRow.pendingFeePaise || 0,
      collectedFeePaise: summaryRow.collectedFeePaise || 0,
      waivedCount: summaryRow.waivedCount || 0,
      refundedPaise: summaryRow.refundedPaise || 0,
      refundsInProgress: summaryRow.refundsInProgress || 0,
      manualRefundCount: summaryRow.manualRefundCount || 0,
    };

    return res.status(200).json({
      success: true,
      message: "Recent cancellations fetched",
      result: {
        items: bookings.map(serializeCancellation),
        summary,
        page,
        limit,
        total: summary.total,
        totalPages: Math.max(1, Math.ceil(summary.total / limit)),
      },
    });
  } catch (error) {
    return failFromError(res, error, "Failed to fetch cancellations");
  }
};

/* ============ ADMIN/OWNER: CANCELLATION DETAIL ============ */
export const getCancellationDetail = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error("Invalid booking ID");
      err.statusCode = 400;
      throw err;
    }

    const booking = await ServiceBooking.findById(id)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("serviceId", "serviceName durationMinutes")
      .populate(TECHNICIAN_NAME_POPULATE)
      .lean();
    if (!booking) {
      const err = new Error("Booking not found");
      err.statusCode = 404;
      throw err;
    }
    assertDistrictInScope(req, booking.districtId, "booking");

    if (!["cancelled", "canceled"].includes(booking.status)) {
      const err = new Error("Only cancelled bookings can be viewed here");
      err.statusCode = 409;
      err.code = "BOOKING_NOT_CANCELLED";
      throw err;
    }

    const payment = await Payment.findOne({ bookingId: booking._id })
      .sort({ createdAt: -1 })
      .select(
        "status provider providerPaymentId capturedAmountPaise totalAmountPaise amountRefundedPaise createdAt"
      )
      .lean();

    const refund = booking.cancellationRefundId
      ? await Refund.findById(booking.cancellationRefundId).lean()
      : await Refund.findOne({
          idempotencyKey: `cancellation-manual-refund:${booking._id}`,
        }).lean();
    const payout = refund
      ? await CustomerRefundPayout.findOne({ refundId: refund._id }).lean()
      : null;
    const linkedComplaint = await Report.findOne({ bookingId: booking._id })
      .sort({ createdAt: -1 })
      .select("_id status category penaltyStatus refundId createdAt")
      .lean();
    const auditTargets = [
      { targetType: "ServiceBooking", targetId: booking._id },
      ...(refund ? [{ targetType: "Refund", targetId: refund._id }] : []),
      ...(payout ? [{ targetType: "CustomerRefundPayout", targetId: payout._id }] : []),
    ];
    const auditTrail = await AuditLog.find({ $or: auditTargets })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    return res.status(200).json({
      success: true,
      message: "Cancellation detail fetched",
      result: {
        ...serializeCancellation(booking),
        address: booking.address || null,
        addressSnapshot: booking.addressSnapshot || null,
        payment: payment
          ? {
              status: payment.status,
              provider: payment.provider || null,
              capturedPaise: toPaise(
                payment.capturedAmountPaise ?? payment.totalAmountPaise ?? 0
              ),
              refundedPaise: toPaise(payment.amountRefundedPaise || 0),
              paidAt: payment.createdAt || null,
            }
          : null,
        refund: refund || null,
        customerPayout: payout || null,
        linkedComplaint: linkedComplaint || null,
        auditTrail,
        cancellationPolicySnapshot: booking.cancellationPolicySnapshot || null,
      },
    });
  } catch (error) {
    return failFromError(res, error, "Failed to fetch cancellation detail");
  }
};

/* ============ ADMIN/OWNER: RECORD MANUAL REFUND ============ */
export const recordCancellationRefund = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error("Invalid booking ID");
      err.statusCode = 400;
      throw err;
    }

    const booking = await ServiceBooking.findById(id)
      .select("districtId status cancellationRefundAmountPaise")
      .lean();
    if (!booking) {
      const err = new Error("Booking not found");
      err.statusCode = 404;
      throw err;
    }
    assertDistrictInScope(req, booking.districtId, "booking");

    const {
      amountPaise,
      amount,
      destination,
      utr,
      payoutMode,
      mode,
      proofUrl,
      proof,
      transferDate,
      note,
    } = req.body || {};

    const result = await recordCancellationManualRefund({
      bookingId: id,
      amountPaise,
      amount,
      destination,
      utr,
      payoutMode: payoutMode || mode || "NEFT",
      proofUrl: proofUrl || proof,
      transferDate,
      note,
      actor: req.user,
      actorRole: req.user.role,
      allowSingleActor: false,
    });

    return res.status(result.requiresApproval ? 202 : 200).json({
      success: true,
      message: result.requiresApproval
        ? "Cancellation refund created — Owner approval required"
        : result.idempotent
          ? "Cancellation refund already recorded with this UTR"
          : "Cancellation refund recorded",
      result,
    });
  } catch (error) {
    return failFromError(res, error, "Failed to record cancellation refund");
  }
};

/* ============ ADMIN/OWNER: CANCELLATION NOTE ============ */
export const updateCancellationNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      const err = new Error("Invalid booking ID");
      err.statusCode = 400;
      throw err;
    }
    const noteRaw = req.body?.note ?? req.body?.adminNote;
    if (noteRaw === undefined) {
      const err = new Error("note is required");
      err.statusCode = 400;
      throw err;
    }
    const note = String(noteRaw || "").trim();

    const booking = await ServiceBooking.findById(id).lean();
    if (!booking) {
      const err = new Error("Booking not found");
      err.statusCode = 404;
      throw err;
    }
    assertDistrictInScope(req, booking.districtId, "booking");
    if (!["cancelled", "canceled"].includes(booking.status)) {
      const err = new Error("Notes can only be added to cancelled bookings");
      err.statusCode = 409;
      err.code = "BOOKING_NOT_CANCELLED";
      throw err;
    }

    const now = new Date();
    const updated = await ServiceBooking.findByIdAndUpdate(
      id,
      {
        $set: {
          cancellationAdminNote: note || null,
          cancellationAdminNoteUpdatedAt: now,
          cancellationAdminNoteUpdatedBy: req.user?.userId || null,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    )
      .populate("customerId", "fname lname mobileNumber")
      .populate("serviceId", "serviceName")
      .populate(TECHNICIAN_NAME_POPULATE);

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "CANCELLATION_ADMIN_NOTE",
      targetType: "ServiceBooking",
      targetId: id,
      before: { note: booking.cancellationAdminNote || null },
      after: { note: note || null },
      reason: "Cancellation operations note updated",
      metadata: { bookingId: String(id) },
    });

    return res.status(200).json({
      success: true,
      message: "Cancellation note updated",
      result: serializeCancellation(updated.toObject ? updated.toObject() : updated),
    });
  } catch (error) {
    return failFromError(res, error, "Failed to update cancellation note");
  }
};

const loadBookingForFeeAction = async (req, id) => {  if (!mongoose.Types.ObjectId.isValid(id)) {
    const err = new Error("Invalid booking ID");
    err.statusCode = 400;
    throw err;
  }
  const booking = await ServiceBooking.findById(id);
  if (!booking) {
    const err = new Error("Booking not found");
    err.statusCode = 404;
    throw err;
  }
  assertDistrictInScope(req, booking.districtId, "booking");
  if (!["cancelled", "canceled"].includes(booking.status)) {
    const err = new Error("Cancellation fee can only be updated for cancelled bookings");
    err.statusCode = 409;
    err.code = "BOOKING_NOT_CANCELLED";
    throw err;
  }
  return booking;
};

/* ============ OWNER: WAIVE FEE ============ */
export const waiveCancellationFee = async (req, res) => {
  try {
    const booking = await loadBookingForFeeAction(req, req.params.id);
    const currentStatus = feeStatusOf(booking);

    if (currentStatus === "waived") {
      return res.status(200).json({
        success: true,
        message: "Cancellation fee is already waived",
        result: { ...serializeCancellation(booking), idempotent: true },
      });
    }
    if (currentStatus === "collected") {
      const err = new Error("Collected fees cannot be waived");
      err.statusCode = 409;
      err.code = "FEE_ALREADY_COLLECTED";
      throw err;
    }

    const now = new Date();
    const reason = String(req.body?.reason || "").trim() || "Waived from cancellation management";
    const updated = await ServiceBooking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $in: ["cancelled", "canceled"] },
        cancellationFeeStatus: { $in: ["not_collected", "disputed", null] },
      },
      {
        $set: {
          cancellationFeeStatus: "waived",
          cancellationFeeWaivedBy: req.user?.userId || null,
          cancellationFeeWaivedAt: now,
          cancellationFeeWaivedReason: reason,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      const fresh = await loadBookingForFeeAction(req, req.params.id);
      if (feeStatusOf(fresh) === "waived") {
        return res.status(200).json({
          success: true,
          message: "Cancellation fee is already waived",
          result: { ...serializeCancellation(fresh), idempotent: true },
        });
      }
      const err = new Error("Cancellation fee state changed. Refresh and retry.");
      err.statusCode = 409;
      err.code = "FEE_STATE_CONFLICT";
      throw err;
    }

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "CANCELLATION_FEE_WAIVE",
      targetType: "ServiceBooking",
      targetId: booking._id,
      before: { feePaise: booking.cancellationFeePaise || 0, feeStatus: currentStatus },
      after: { feePaise: updated.cancellationFeePaise || 0, feeStatus: "waived" },
      reason,
      metadata: { bookingId: String(booking._id) },
    });

    return res.status(200).json({
      success: true,
      message: "Cancellation fee waived",
      result: { ...serializeCancellation(updated), idempotent: false },
    });
  } catch (error) {
    return failFromError(res, error, "Failed to waive cancellation fee");
  }
};

/* ============ OWNER: MARK FEE COLLECTED ============ */
export const collectCancellationFee = async (req, res) => {
  try {
    const booking = await loadBookingForFeeAction(req, req.params.id);
    const currentStatus = feeStatusOf(booking);
    const feePaise = Math.max(0, Number(booking.cancellationFeePaise) || 0);
    const collectedPaise = Math.max(0, Number(booking.cancellationFeeCollectedPaise) || 0);

    if (currentStatus === "collected") {
      await postManualCancellationFeeLedger(booking, feePaise - collectedPaise);
      return res.status(200).json({
        success: true,
        message: "Cancellation fee is already marked collected",
        result: { ...serializeCancellation(booking), idempotent: true },
      });
    }
    if (currentStatus === "waived") {
      const err = new Error("Waived fees cannot be marked collected");
      err.statusCode = 409;
      err.code = "FEE_ALREADY_WAIVED";
      throw err;
    }
    if (feePaise <= 0) {
      const err = new Error("There is no cancellation fee to collect");
      err.statusCode = 409;
      err.code = "NO_FEE_TO_COLLECT";
      throw err;
    }

    const now = new Date();
    const reference = String(req.body?.reference || "").trim() || null;
    const updated = await ServiceBooking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $in: ["cancelled", "canceled"] },
        cancellationFeeStatus: { $in: ["not_collected", "disputed"] },
      },
      {
        $set: {
          cancellationFeeStatus: "collected",
          cancellationFeeCollectedBy: req.user?.userId || null,
          cancellationFeeCollectedAt: now,
          cancellationFeeCollectionReference: reference,
          cancellationFeeCollectedPaise: feePaise,
        },
        $inc: { version: 1 },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      const fresh = await loadBookingForFeeAction(req, req.params.id);
      if (feeStatusOf(fresh) === "collected") {
        await postManualCancellationFeeLedger(fresh, feePaise - collectedPaise);
        return res.status(200).json({
          success: true,
          message: "Cancellation fee is already marked collected",
          result: { ...serializeCancellation(fresh), idempotent: true },
        });
      }
      const err = new Error("Cancellation fee state changed. Refresh and retry.");
      err.statusCode = 409;
      err.code = "FEE_STATE_CONFLICT";
      throw err;
    }

    await postManualCancellationFeeLedger(updated, feePaise - collectedPaise);

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "CANCELLATION_FEE_COLLECT",
      targetType: "ServiceBooking",
      targetId: booking._id,
      before: { feePaise, feeStatus: currentStatus },
      after: { feePaise, feeStatus: "collected", reference },
      reason: "Owner marked cancellation fee as collected",
      metadata: { bookingId: String(booking._id), reference },
    });

    return res.status(200).json({
      success: true,
      message: "Cancellation fee marked collected",
      result: { ...serializeCancellation(updated), idempotent: false },
    });
  } catch (error) {
    return failFromError(res, error, "Failed to mark cancellation fee collected");
  }
};
