import mongoose from "mongoose";
import Report from "../Schemas/Report.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import Refund from "../Schemas/Refund.js";
import ReserveHold from "../Schemas/ReserveHold.js";
import Payment from "../Schemas/Payment.js";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import AuditLog from "../Schemas/AuditLog.js";
import ApprovalRequest from "../Schemas/ApprovalRequest.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import RefundOutbox from "../Schemas/RefundOutbox.js";
import { createRefund, rejectRefund } from "../Utils/refundEngine.js";
import {
  freezeForComplaint,
  releaseOnResolution,
  restoreFinancialProtectionForReopen,
} from "../Utils/complaintFreeze.js";
import { getRefundPolicy, setRefundPolicy, withinComplaintWindow } from "../Utils/refundPolicy.js";
import { getReportCategories, getCategoryMeta, isValidCategory } from "../Utils/reportCategories.js";
import { writeAuditLog } from "../Utils/audit.js";
import { notify } from "./notificationService.js";
import { broadcastAdminUnreadCounts } from "../Controllers/adminNotificationController.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { getIo } from "../Utils/ioAccess.js";
import { transition, REPORT_TRANSITIONS } from "../Utils/stateMachine.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";
import { buildComplaintDistrictScopeFilter } from "../Utils/complaintDistrictScope.js";
import {
  clampLimit,
  clampPage,
  containsRegex,
  parseDateBound,
  parseObjectIdParam,
} from "../Utils/safeQuery.js";
import { buildIdClauses, resolveAdminSearchRefs } from "../Utils/adminSearch.js";
import {
  getPenaltyPolicy,
  resolvePenaltyRule,
  POST_COMPLETION_CANCELLATION_POLICY,
} from "./penaltyPolicyService.js";
import { getActiveStrikeCount, getStrikeConfig } from "./strikeService.js";
import { paiseToRupees, rupeesToPaise, toPaise } from "../Utils/money.js";

const TERMINAL_STATUSES = ["resolved_refunded", "resolved_no_refund", "withdrawn", "expired"];

const normalizeRefundFaultParty = (value) => {
  if (value === "company") return "platform";
  return ["technician", "platform", "customer", "none", "shared"].includes(value)
    ? value
    : "platform";
};

/**
 * Closing a complaint without a refund must not leave its refund payable:
 * an unapproved refund is rejected, and an approved one (the technician has
 * already been charged) blocks the close until the Owner cancels it.
 */
const closeLinkedRefund = async (report, { actorId, actorRole, reason }) => {
  const refund = report.refundId
    ? await Refund.findById(report.refundId).lean()
    : await Refund.findOne({ reportId: report._id }).sort({ createdAt: -1 }).lean();
  if (refund && !["rejected", "abandoned"].includes(refund.status)) {
    if (!["draft", "verified"].includes(refund.status)) {
      const err = new Error(
        actorRole === "Customer"
          ? "Your refund is already being processed, so this complaint can't be withdrawn"
          : `This complaint has a refund in '${refund.status}' state. Cancel that refund before closing the complaint`
      );
      err.statusCode = 409;
      err.code = "REFUND_IN_PROGRESS";
      throw err;
    }
    await rejectRefund(refund._id, actorId, { reason, actorRole });
  }
  report.refundId = null;
  report.refundAmountPaise = 0;
  report.refundAmount = 0;
};

const cycleOf = (report) => (report.reopenCount ? `:r${report.reopenCount}` : "");

const pickName = (u) => (u ? [u.fname, u.lname].filter(Boolean).join(" ").trim() || null : null);

const CUSTOMER_REPLY_PREFIX = "Customer replied: ";

/** The only complaint fields a customer may see (never staff notes, technician wallet/bank/KYC). */
export const toCustomerReport = (r) => {
  if (!r) return r;
  const o = typeof r.toObject === "function" ? r.toObject() : r;
  const refund = o.refundId && o.refundId.status ? o.refundId : null;
  const refundState = !refund || ["rejected", "abandoned"].includes(refund.status)
    ? null
    : refund.status === "processed" ? "paid" : "processing";
  return {
    _id: o._id,
    bookingId: o.bookingId,
    bookingType: o.bookingType,
    category: o.category,
    complaint: o.complaint,
    image: o.image || null,
    customerEvidence: o.customerEvidence || [],
    // The customer's own words only, never staff notes.
    customerReplies: (o.internalNotes || [])
      .filter((n) => n.addedByRole === "Customer" && n.note?.startsWith(CUSTOMER_REPLY_PREFIX))
      .map((n) => n.note.slice(CUSTOMER_REPLY_PREFIX.length)),
    status: o.status,
    subStatus: o.subStatus,
    infoRequest: o.subStatus === "awaiting_info" ? o.infoRequest || null : null,
    resolutionType: o.resolutionType || null,
    resolutionNote: TERMINAL_STATUSES.includes(o.status) ? o.resolutionNote || null : null,
    refundAmountPaise: refundState ? refund.netRefundPaise : 0,
    refundStatus: refundState,
    appeal: o.appeal?.status && o.appeal.status !== "none"
      ? { status: o.appeal.status, reason: o.appeal.reason, decisionNote: o.appeal.decisionNote }
      : null,
    serviceId: o.serviceId || null,
    productId: o.productId || null,
    technicianName: pickName(o.technicianId?.userId),
    createdAt: o.createdAt,
    resolvedAt: o.resolvedAt || null,
    withdrawnAt: o.withdrawnAt || null,
  };
};

/** The only complaint fields a technician may see. */
export const toTechnicianReport = (r) => {
  if (!r) return r;
  const o = typeof r.toObject === "function" ? r.toObject() : r;
  return {
    _id: o._id,
    bookingId: o.bookingId,
    bookingType: o.bookingType,
    reporterType: o.reporterType,
    category: o.category,
    complaint: o.complaint,
    image: o.image || null,
    customerEvidence: o.customerEvidence || [],
    status: o.status,
    subStatus: o.subStatus,
    resolutionType: o.resolutionType || null,
    resolutionNote: TERMINAL_STATUSES.includes(o.status) ? o.resolutionNote || null : null,
    faultParty: TERMINAL_STATUSES.includes(o.status) ? o.faultParty || null : null,
    penaltyStatus: o.penaltyStatus,
    penaltyAppliedPaise: o.penaltyAppliedPaise || 0,
    lienPaise: o.lienPaise || 0,
    technicianResponse: o.technicianResponse || null,
    technicianImages: o.technicianImages || [],
    technicianRespondedAt: o.technicianRespondedAt || null,
    technicianResponseDueAt: o.technicianResponseDueAt || null,
    appeal: o.appeal?.status && o.appeal.status !== "none"
      ? { status: o.appeal.status, reason: o.appeal.reason, decisionNote: o.appeal.decisionNote }
      : null,
    serviceId: o.serviceId || null,
    productId: o.productId || null,
    customerName: pickName(o.customerId),
    createdAt: o.createdAt,
    resolvedAt: o.resolvedAt || null,
  };
};

const DEFAULT_SLA_HOURS_BY_SEVERITY = Object.freeze({
  critical: 4,
  high: 8,
  normal: 24,
});

const runComplaintTxn = async (fn) => {
  let session;
  try {
    session = await mongoose.startSession();
    return await session.withTransaction(() => fn(session));
  } catch (e) {
    if (/replica set|Transaction|mongos/.test(String(e?.message || ""))) {
      return fn(null);
    }
    throw e;
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
};

const getComplaintTimingSettings = async () => {
  const [slaDoc, respDoc, severityDoc, categoryDoc] = await Promise.all([
    GlobalSetting.findOne({ key: "complaint.slaHours" }).lean(),
    GlobalSetting.findOne({ key: "complaint.techResponseHours" }).lean(),
    GlobalSetting.findOne({ key: "complaint.slaHoursBySeverity" }).lean(),
    GlobalSetting.findOne({ key: "complaint.slaHoursByCategory" }).lean(),
  ]);
  const slaHours = Math.max(1, Number(slaDoc?.value ?? 24) || 24);
  const techResponseHours = Math.max(1, Number(respDoc?.value ?? 24) || 24);
  const bySeverity = {
    ...DEFAULT_SLA_HOURS_BY_SEVERITY,
    ...(severityDoc?.value && typeof severityDoc.value === "object" ? severityDoc.value : {}),
  };
  const byCategory =
    categoryDoc?.value && typeof categoryDoc.value === "object" ? categoryDoc.value : {};
  return { slaHours, techResponseHours, bySeverity, byCategory };
};

export const resolveComplaintSla = async (category) => {
  const meta = await getCategoryMeta(category);
  const severity = meta?.severity || "normal";
  const timings = await getComplaintTimingSettings();
  const categoryHours = Number(timings.byCategory?.[category]);
  const severityHours = Number(timings.bySeverity?.[severity]);
  const combined = Number.isFinite(categoryHours) && categoryHours > 0
    ? categoryHours
    : Number.isFinite(severityHours) && severityHours > 0
      ? severityHours
      : timings.slaHours;
  return {
    severity,
    slaHours: Math.max(1, combined || timings.slaHours || 24),
  };
};

const closePendingPenalty = (report, { decision = "reject", note = null, adminUser = null } = {}) => {
  if (!report.penaltyPolicy) return false;
  if (!["pending_investigation", "pending_owner_approval"].includes(report.penaltyStatus)) {
    return false;
  }
  report.penaltyStatus = decision === "waive" ? "waived" : "rejected";
  report.penaltyDecision = decision === "waive" ? "waive" : "reject";
  report.penaltyDecidedBy = adminUser?.userId || null;
  report.penaltyDecidedAt = new Date();
  report.penaltyDecisionNote = note || null;
  return true;
};

const deriveStageAtEvent = (booking) => {
  if (!booking) return null;
  if (booking.status === "completed") return "post_completion";
  if (booking.status === "in_progress") return "in_progress";
  if (booking.status === "reached" || booking.status === "arrived") return "arrived";
  if (booking.status === "on_the_way" || booking.status === "traveling") return "en_route";
  if (booking.technicianId) return "assigned";
  return "pre_assignment";
};

const buildClassARecommendation = async ({ category, booking, payment }) => {
  const meta = await getCategoryMeta(category);
  if (!meta || meta.class !== "A") return null;

  const capturedPaise = payment
    ? toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise ?? 0)
    : Math.round(Number(booking?.totalAmount || 0) * 100);
  const refundedPaise = payment ? toPaise(payment.amountRefundedPaise || 0) : 0;
  const maxRefundablePaise = Math.max(0, capturedPaise - refundedPaise);

  if (category === "duplicate_payment" && booking?._id) {
    const paidCount = await Payment.countDocuments({ bookingId: booking._id, status: "success" });
    return {
      class: "A",
      recommendedAction: paidCount > 1 ? "refund_duplicate" : "verify_payment_records",
      suggestedRefundPaise: paidCount > 1 ? maxRefundablePaise : 0,
      faultParty: "platform",
      evidence: { successfulPaymentsCount: paidCount },
    };
  }

  if (category === "overcharge") {
    const expectedPaise = Math.round(Number(booking?.totalAmount || booking?.baseAmount || 0) * 100);
    const overchargePaise = Math.max(0, capturedPaise - expectedPaise);
    return {
      class: "A",
      recommendedAction: overchargePaise > 0 ? "refund_overcharge_diff" : "verify_invoice",
      suggestedRefundPaise: Math.min(overchargePaise, maxRefundablePaise),
      faultParty: "platform",
      evidence: { capturedPaise, expectedPaise },
    };
  }

  return {
    class: "A",
    recommendedAction: "verify_and_adjudicate",
    suggestedRefundPaise: maxRefundablePaise,
    faultParty: meta.defaultFaultParty || "technician",
    evidence: {
      bookingStatus: booking?.status || null,
      completedAt: booking?.completedAt || null,
      cancelledAt: booking?.cancelledAt || null,
    },
  };
};

/**
 * Creates a complaint (report) across any reporter role (customer, technician, admin)
 * with booking ownership/party check, complaint window check, duplicate guard on
 * open+under_review, Class A pre-fill, exposure lien freeze, notifications, and audit log.
 */
export const createComplaintInternal = async ({
  customerId = null,
  reporterId = null,
  reporterType = "customer",
  bookingId,
  bookingType = "service",
  complaint,
  image,
  evidence = [],
  category = "quality_dispute",
  stageAtEvent = null,
  technicianId: explicitTechId,
  serviceId: explicitServiceId,
  productId: explicitProductId,
}) => {
  if (!bookingId || !complaint) {
    const err = new Error("bookingId and complaint are required");
    err.statusCode = 400;
    throw err;
  }
  if (!["service", "product"].includes(bookingType)) {
    const err = new Error("Invalid bookingType");
    err.statusCode = 400;
    throw err;
  }
  if (!["customer", "technician", "admin"].includes(reporterType)) {
    const err = new Error("Invalid reporterType");
    err.statusCode = 400;
    throw err;
  }

  const resolvedCategory = category || "quality_dispute";
  if (!(await isValidCategory(resolvedCategory))) {
    const err = new Error("Invalid category");
    err.statusCode = 400;
    throw err;
  }

  const catMeta = await getCategoryMeta(resolvedCategory);
  if (Array.isArray(catMeta?.filedBy) && !catMeta.filedBy.includes(reporterType)) {
    const err = new Error(`Category '${resolvedCategory}' cannot be filed by ${reporterType}`);
    err.statusCode = 403;
    throw err;
  }

  const BookingModel = bookingType === "product" ? ProductBooking : ServiceBooking;
  const booking = await BookingModel.findById(bookingId).lean();
  if (!booking) {
    const err = new Error("Booking not found");
    err.statusCode = 404;
    throw err;
  }

  const bookingCustomerId = booking.customerId || booking.userId || null;
  const bookingTechId = explicitTechId || booking.technicianId || null;
  const effectiveCustomerId = customerId || bookingCustomerId;
  const effectiveReporterId = reporterId || (reporterType === "customer" ? customerId : bookingTechId);

  if (reporterType === "customer") {
    if (String(bookingCustomerId) !== String(customerId)) {
      const err = new Error("This booking does not belong to you");
      err.statusCode = 403;
      throw err;
    }

    if (bookingType === "service" && booking.status === "completed") {
      const policy = await getRefundPolicy();
      if (!withinComplaintWindow(booking.completedAt, policy)) {
        const err = new Error("COMPLAINT_WINDOW_CLOSED");
        err.statusCode = 409;
        throw err;
      }
    }
  } else if (reporterType === "technician") {
    if (!bookingTechId || String(bookingTechId) !== String(effectiveReporterId)) {
      const err = new Error("This booking is not assigned to your technician profile");
      err.statusCode = 403;
      throw err;
    }
  }

  // Duplicate guard across BOTH open and under_review active complaints
  const existingActive = await Report.findOne({
    bookingId,
    reporterType,
    status: { $in: ["open", "under_review"] },
  }).lean();
  if (existingActive) {
    const err = new Error("An active complaint already exists for this booking");
    err.statusCode = 409;
    throw err;
  }

  const serviceId = explicitServiceId || (bookingType === "service" ? booking.serviceId : undefined);
  const productId = explicitProductId || (bookingType === "product" ? booking.productId : undefined);
  const resolvedStage = stageAtEvent || deriveStageAtEvent(booking);

  let againstType = catMeta?.defaultFaultParty || "technician";
  if (againstType === "company") againstType = "platform";
  let againstId = null;
  if (againstType === "technician") againstId = bookingTechId;
  else if (againstType === "customer") againstId = effectiveCustomerId;

  let penaltySnapshot = {};
  if (resolvedCategory === POST_COMPLETION_CANCELLATION_POLICY) {
    if (bookingType !== "service") {
      const err = new Error("Post-completion cancellation applies only to service bookings");
      err.statusCode = 400;
      throw err;
    }
    if (booking.status !== "completed") {
      const err = new Error("Post-completion cancellation penalty is only available after service completion");
      err.statusCode = 409;
      throw err;
    }
    if (!bookingTechId) {
      const err = new Error("Post-completion cancellation penalty requires an assigned technician");
      err.statusCode = 409;
      throw err;
    }

    const existingPenalty = await Report.findOne({
      bookingId,
      penaltyPolicy: POST_COMPLETION_CANCELLATION_POLICY,
      penaltyStatus: {
        $in: ["pending_investigation", "pending_owner_approval", "applying", "applied"],
      },
    }).lean();
    if (existingPenalty) {
      const err = new Error("A post-completion cancellation penalty case already exists for this booking");
      err.statusCode = 409;
      throw err;
    }

    const policy = await getPenaltyPolicy();
    penaltySnapshot = {
      penaltyPolicy: POST_COMPLETION_CANCELLATION_POLICY,
      penaltyStatus: "pending_investigation",
      policyAmountPaise: policy.amountPaise,
      penaltyAmountPaise: policy.amountPaise,
      penaltyAmount: paiseToRupees(policy.amountPaise),
      faultParty: "technician",
    };
  } else if (catMeta?.penaltyPolicy && againstType !== "platform") {
    const partyId = againstType === "customer" ? effectiveCustomerId : bookingTechId;
    const prevStrikes = partyId ? await getActiveStrikeCount(againstType, partyId) : 0;
    const rule = await resolvePenaltyRule({
      party: againstType,
      event: catMeta.penaltyPolicy,
      stage: resolvedStage || "any",
      offenceNo: prevStrikes + 1,
    });
    if (rule) {
      penaltySnapshot = {
        penaltyPolicy: rule.event,
        penaltyPolicyId: rule._id,
        penaltyStatus: "pending_investigation",
        policyAmountPaise: rule.amountPaise,
        penaltyAmountPaise: rule.amountPaise,
        penaltyAmount: paiseToRupees(rule.amountPaise),
        compensationPaise: rule.compensationPaise || 0,
        faultParty: againstType,
      };
    }
  }

  const payment = await Payment.findOne({
    $or: [{ bookingId }, { providerOrderId: booking?.providerOrderId || "" }],
  }).lean();
  const recommendedOutcome = await buildClassARecommendation({
    category: resolvedCategory,
    booking,
    payment,
  });

  const { slaHours, techResponseHours } = await getComplaintTimingSettings();
  const sla = await resolveComplaintSla(resolvedCategory);
  const now = Date.now();
  const evidenceList = Array.isArray(evidence) ? evidence.filter(Boolean) : [];
  if (image && !evidenceList.includes(image)) evidenceList.unshift(image);

  const report = await Report.create({
    bookingId,
    bookingType,
    productId,
    serviceId,
    technicianId: bookingTechId,
    customerId: effectiveCustomerId,
    reporterType,
    reporterId: effectiveReporterId,
    againstType,
    againstId,
    stageAtEvent: resolvedStage,
    complaint,
    image: image || evidenceList[0] || null,
    customerEvidence: evidenceList,
    category: resolvedCategory,
    recommendedOutcome,
    status: "open",
    subStatus: "none",
    slaSeverity: sla.severity,
    slaHours: sla.slaHours,
    slaDeadline: new Date(now + sla.slaHours * 3600 * 1000),
    technicianResponseDueAt:
      againstType === "technician" && bookingTechId
        ? new Date(now + techResponseHours * 3600 * 1000)
        : null,
    ...penaltySnapshot,
  });

  // Only freeze technician reserve / exposure lien when the complaint is against the technician/booking
  if (reporterType === "customer" && bookingTechId) {
    try {
      const freeze = await freezeForComplaint({
        bookingId,
        technicianId: bookingTechId,
        reportId: report._id,
      });
      report.frozeReserve = freeze.frozeReserve;
      report.payoutBlocked = freeze.payoutBlocked;
      report.lienPaise = freeze.lienPaise || 0;
      await report.save();
    } catch (freezeErr) {
      console.error("Complaint freeze error (non-fatal):", freezeErr.message);
    }
  }

  try {
    if (effectiveCustomerId && reporterType === "customer") {
      await notify({
        eventType: "COMPLAINT_RECEIVED",
        recipientId: effectiveCustomerId,
        recipientType: "customer",
        data: { reportId: String(report._id), bookingId: String(bookingId) },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:received:customer:${effectiveCustomerId}`,
      });
    }

    if (bookingTechId && againstType === "technician") {
      await notify({
        eventType: "COMPLAINT_FILED_AGAINST_YOU",
        recipientId: bookingTechId,
        recipientType: "technician",
        data: { reportId: String(report._id), bookingId: String(bookingId) },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:filed:technician:${bookingTechId}`,
      });
    }
  } catch (notifErr) {
    console.error("Notification dispatch error:", notifErr.message);
  }

  try {
    await writeAuditLog({
      action: "COMPLAINT_FILED",
      targetType: "Report",
      targetId: report._id,
      actor: effectiveReporterId,
      actorRole: reporterType === "customer" ? "Customer" : reporterType === "technician" ? "Technician" : "Admin",
      after: {
        bookingId,
        category: resolvedCategory,
        reporterType,
        againstType,
        frozeReserve: report.frozeReserve,
        lienPaise: report.lienPaise,
      },
    });
  } catch (auditErr) {
    console.error("Audit log error:", auditErr.message);
  }

  broadcastAdminUnreadCounts(getIo());
  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_NEW, {
    reportId: String(report._id),
    status: report.status,
    category: report.category,
  });

  return report;
};

export const listReportCategoriesInternal = async ({ filedBy = null } = {}) => {
  return getReportCategories({ filedBy });
};

export const getMyReportsInternal = async (customerId) => {
  // Only what this customer filed: complaints raised against them by a
  // technician or by staff are internal.
  const reports = await Report.find({ customerId, reporterType: { $in: ["customer", null] } })
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate({
      path: "technicianId",
      select: "userId",
      populate: { path: "userId", select: "fname lname" },
    })
    .populate("refundId", "status netRefundPaise")
    .sort({ createdAt: -1 })
    .lean();
  return reports.map(toCustomerReport);
};

const REPORT_STATUS_VALUES = Object.freeze([
  "open",
  "under_review",
  "resolved_refunded",
  "resolved_no_refund",
  "withdrawn",
  "expired",
]);
const REPORT_SEVERITY_VALUES = Object.freeze(["critical", "high", "normal"]);
const REPORT_BOOKING_TYPE_VALUES = Object.freeze(["service", "product"]);
const REPORT_FAULT_PARTY_VALUES = Object.freeze([
  "technician",
  "customer",
  "company",
  "platform",
]);
const MAX_COMPLAINT_SEARCH_LENGTH = 100;

const complaintQueryError = (message, code = "INVALID_QUERY_PARAM") => {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  return err;
};

const normalizeEnumQuery = (value, allowed, name) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw complaintQueryError(`Invalid ${name}`);
  }
  return value;
};

const populateAdminComplaintQuery = (query) =>
  query
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname email mobileNumber")
    .populate("assignedAdminId", "fname lname email role")
    .populate({
      path: "technicianId",
      populate: { path: "userId", select: "fname lname mobileNumber" },
    });

// Work queues for the admin Complaints screen. Each is a filter on top of the
// usual search / district / category filters.
const COMPLAINT_ACTIVE_STATUSES = ["open", "under_review"];
const COMPLAINT_CLOSED_STATUSES = ["resolved_refunded", "resolved_no_refund", "withdrawn", "expired"];
const COMPLAINT_QUEUE_KEYS = ["active", "new", "mine", "waiting_info", "waiting_owner", "resolved", "overdue"];
const WAITING_OWNER_CLAUSE = {
  $or: [
    { status: { $in: COMPLAINT_ACTIVE_STATUSES }, subStatus: "pending_approval" },
    { penaltyStatus: { $in: ["pending_owner_approval", "reversal_recommended"] } },
    { "appeal.status": "pending" },
  ],
};
const buildComplaintQueueClause = (queue, userObjectId) => {
  switch (queue) {
    case "active":
      return { status: { $in: COMPLAINT_ACTIVE_STATUSES } };
    case "new":
      return {
        status: "open",
        $or: [{ assignedAdminId: null }, { assignedAdminId: { $exists: false } }],
      };
    case "mine":
      return {
        status: { $in: COMPLAINT_ACTIVE_STATUSES },
        assignedAdminId: userObjectId || new mongoose.Types.ObjectId("000000000000000000000000"),
      };
    case "waiting_info":
      return { status: { $in: COMPLAINT_ACTIVE_STATUSES }, subStatus: "awaiting_info" };
    case "waiting_owner":
      return WAITING_OWNER_CLAUSE;
    case "resolved":
      return { status: { $in: COMPLAINT_CLOSED_STATUSES } };
    case "overdue":
      return { status: { $in: COMPLAINT_ACTIVE_STATUSES }, slaDeadline: { $lte: new Date() } };
    default:
      return {};
  }
};
const countComplaintQueues = async (baseQuery, userObjectId) => {
  const keys = COMPLAINT_QUEUE_KEYS;
  const counts = await Promise.all(
    keys.map((key) =>
      Report.countDocuments({
        ...baseQuery,
        $and: [...(baseQuery.$and || []), buildComplaintQueueClause(key, userObjectId)],
      })
    )
  );
  return Object.fromEntries(keys.map((key, i) => [key, counts[i]]));
};

const summarizeComplaintRows = (summaryQuery, penaltyQuery) =>
  Promise.all([
    Report.countDocuments(summaryQuery),
    Report.aggregate([
      { $match: summaryQuery },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    Report.aggregate([
      { $match: summaryQuery },
      { $group: { _id: "$bookingType", count: { $sum: 1 } } },
    ]),
    Report.aggregate([
      { $match: summaryQuery },
      { $group: { _id: "$faultParty", count: { $sum: 1 } } },
    ]),
    Report.countDocuments(penaltyQuery),
  ]);

export const adminListComplaintsInternal = async ({
  status = "open",
  search,
  category = null,
  assignedAdminId = null,
  customerId = null,
  technicianId = null,
  from = null,
  to = null,
  scopedDistrictIds = null,
  overdue = false,
  severity = null,
  bookingType = null,
  faultParty = null,
  penaltyOnly = false,
  queue = null,
  queueUserId = null,
  page = null,
  limit = null,
} = {}) => {
  const normalizedQueue =
    typeof queue === "string" && COMPLAINT_QUEUE_KEYS.includes(queue.trim().toLowerCase())
      ? queue.trim().toLowerCase()
      : null;
  if (queue && !normalizedQueue) throw complaintQueryError("Invalid complaint queue");
  if (normalizedQueue) status = "all";
  const normalizedRawStatus = typeof status === "string" ? status.trim().toLowerCase() : status;
  const wantsActiveGroup =
    !overdue && (normalizedRawStatus === "active" || normalizedRawStatus === "open,under_review");
  const normalizedStatus = overdue || wantsActiveGroup
    ? null
    : status === "all"
      ? null
      : status;

  if (
    normalizedStatus !== null &&
    (typeof normalizedStatus !== "string" ||
      !REPORT_STATUS_VALUES.includes(normalizedStatus))
  ) {
    throw complaintQueryError("Invalid complaint status");
  }

  let normalizedCategory = category;
  if (normalizedCategory !== null && normalizedCategory !== undefined && normalizedCategory !== "") {
    if (typeof normalizedCategory !== "string") {
      throw complaintQueryError("Invalid complaint category");
    }
    normalizedCategory = normalizedCategory.trim().slice(0, 64) || null;
  } else {
    normalizedCategory = null;
  }

  let normalizedAssignedAdminId = null;
  let unassignedOnly = false;
  if (assignedAdminId !== null && assignedAdminId !== undefined && String(assignedAdminId).trim() !== "") {
    const rawAssigned = String(assignedAdminId).trim();
    if (rawAssigned.toLowerCase() === "unassigned") {
      unassignedOnly = true;
    } else {
      normalizedAssignedAdminId = parseObjectIdParam(rawAssigned, "assigned admin id");
    }
  }

  const parsedCustomerId = parseObjectIdParam(customerId, "customer id");
  const parsedTechnicianId = parseObjectIdParam(technicianId, "technician id");
  const parsedFrom = parseDateBound(from, { name: "from date" });
  const parsedTo = parseDateBound(to, { endOfDay: true, name: "to date" });

  const normalizedSearch = (() => {
    if (search === undefined || search === null) return "";
    if (typeof search !== "string") {
      throw complaintQueryError("Invalid search query");
    }
    return search.trim().slice(0, MAX_COMPLAINT_SEARCH_LENGTH);
  })();

  const normalizedSeverity = normalizeEnumQuery(
    severity,
    REPORT_SEVERITY_VALUES,
    "complaint severity"
  );
  const normalizedBookingType = normalizeEnumQuery(
    bookingType,
    REPORT_BOOKING_TYPE_VALUES,
    "booking type"
  );
  const normalizedFaultParty = normalizeEnumQuery(
    faultParty,
    REPORT_FAULT_PARTY_VALUES,
    "fault party"
  );

  const summaryQuery = {};
  if (overdue) {
    summaryQuery.status = { $in: ["open", "under_review"] };
    summaryQuery.slaDeadline = { $lte: new Date() };
  } else if (wantsActiveGroup) {
    summaryQuery.status = { $in: ["open", "under_review"] };
  } else if (normalizedStatus !== null) {
    summaryQuery.status = normalizedStatus;
  }
  if (normalizedCategory) summaryQuery.category = normalizedCategory;
  if (unassignedOnly) {
    summaryQuery.$and = [
      ...(summaryQuery.$and || []),
      { $or: [{ assignedAdminId: null }, { assignedAdminId: { $exists: false } }] },
    ];
  } else if (normalizedAssignedAdminId) {
    summaryQuery.assignedAdminId = normalizedAssignedAdminId;
  }
  if (parsedCustomerId) summaryQuery.customerId = parsedCustomerId;
  if (parsedTechnicianId) summaryQuery.technicianId = parsedTechnicianId;
  if (parsedFrom || parsedTo) {
    summaryQuery.createdAt = {
      ...(parsedFrom ? { $gte: parsedFrom } : {}),
      ...(parsedTo ? { $lte: parsedTo } : {}),
    };
  }
  if (normalizedSeverity) summaryQuery.slaSeverity = normalizedSeverity;
  if (normalizedSearch) {
    // Staff search with what they see: complaint text, the complaint or
    // booking short id ("#C-8F2E" / "8F2E"), or the customer's / technician's
    // name or phone. Kept under $and because the district scope filter below
    // sets its own $or.
    const term = normalizedSearch.replace(/^#?C-/i, "");
    const refs = await resolveAdminSearchRefs(term, { services: false });
    const or = [
      { complaint: containsRegex(normalizedSearch) },
      ...buildIdClauses(term, "_id"),
      ...buildIdClauses(term, "bookingId"),
    ];
    if (refs.userIds.length) or.push({ customerId: { $in: refs.userIds } });
    if (refs.technicianIds.length) or.push({ technicianId: { $in: refs.technicianIds } });
    summaryQuery.$and = [...(summaryQuery.$and || []), { $or: or }];
  }

  const scopeFilter = await buildComplaintDistrictScopeFilter(scopedDistrictIds);
  if (scopeFilter) Object.assign(summaryQuery, scopeFilter);

  const query = { ...summaryQuery };
  if (normalizedBookingType) query.bookingType = normalizedBookingType;
  if (normalizedFaultParty) query.faultParty = normalizedFaultParty;
  if (penaltyOnly) {
    query.penaltyStatus = { $exists: true, $ne: "none" };
  }
  const queueUserObjectId =
    queueUserId && mongoose.isValidObjectId(String(queueUserId))
      ? new mongoose.Types.ObjectId(String(queueUserId))
      : null;
  if (normalizedQueue) {
    query.$and = [
      ...(query.$and || []),
      buildComplaintQueueClause(normalizedQueue, queueUserObjectId),
    ];
  }

  const paginated =
    (page !== undefined && page !== null) ||
    (limit !== undefined && limit !== null);
  const safePage = clampPage(page);
  const safeLimit = clampLimit(limit, 20, 100);

  const findQuery = populateAdminComplaintQuery(Report.find(query))
    .sort({ slaDeadline: 1, createdAt: -1, _id: -1 });

  if (!paginated) {
    return findQuery.lean();
  }

  const penaltyQuery = {
    ...summaryQuery,
    penaltyStatus: { $exists: true, $ne: "none" },
  };

  const listHasExtraFilters = Object.keys(query).length !== Object.keys(summaryQuery).length ||
    Boolean(normalizedQueue);
  const [
    reports,
    [total, statusRows, bookingTypeRows, faultPartyRows, penaltyCount],
    listTotal,
    queueCounts,
  ] = await Promise.all([
    findQuery.skip((safePage - 1) * safeLimit).limit(safeLimit).lean(),
    summarizeComplaintRows(summaryQuery, penaltyQuery),
    listHasExtraFilters ? Report.countDocuments(query) : null,
    countComplaintQueues(summaryQuery, queueUserObjectId),
  ]);

  const byStatus = Object.fromEntries(
    REPORT_STATUS_VALUES.map((value) => [value, 0])
  );
  for (const row of statusRows) {
    if (row?._id && byStatus[row._id] !== undefined) {
      byStatus[row._id] = row.count;
    }
  }

  const byBookingType = Object.fromEntries(
    REPORT_BOOKING_TYPE_VALUES.map((value) => [value, 0])
  );
  for (const row of bookingTypeRows) {
    if (row?._id && byBookingType[row._id] !== undefined) {
      byBookingType[row._id] = row.count;
    }
  }

  const byFaultParty = Object.fromEntries(
    REPORT_FAULT_PARTY_VALUES.map((value) => [value, 0])
  );
  for (const row of faultPartyRows) {
    if (row?._id && byFaultParty[row._id] !== undefined) {
      byFaultParty[row._id] = row.count;
    }
  }

  const pageTotal = listTotal ?? total;
  const totalPages = Math.max(1, Math.ceil(pageTotal / safeLimit));

  return {
    reports,
    pagination: {
      total: pageTotal,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasNext: safePage < totalPages,
      hasPrevious: safePage > 1,
    },
    summary: {
      total,
      byStatus,
      byBookingType,
      byFaultParty,
      penaltyCount,
      queueCounts,
    },
  };
};

export const adminGetComplaintInternal = async (reportId) => {
  const report = await Report.findById(reportId)
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname email mobileNumber customerDuesPaise strikeCount")
    .populate("assignedAdminId", "fname lname email role")
    .populate({
      path: "technicianId",
      populate: { path: "userId", select: "fname lname mobileNumber" },
    })
    .populate("refundId")
    .lean();

  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  const BookingModel = report.bookingType === "product" ? ProductBooking : ServiceBooking;
  const booking = await BookingModel.findById(report.bookingId).lean();
  const holds = await ReserveHold.find({ bookingId: report.bookingId }).lean();
  const payment = await Payment.findOne({
    $or: [{ bookingId: report.bookingId }, { providerOrderId: booking?.providerOrderId || "" }],
  }).lean();

  const populatedRefund = report.refundId && report.refundId._id ? report.refundId : null;
  const linkedRefund =
    populatedRefund ||
    (report.refundId
      ? await Refund.findById(report.refundId).lean()
      : await Refund.findOne({ reportId: report._id }).sort({ createdAt: -1 }).lean());
  const customerPayout = linkedRefund
    ? await CustomerRefundPayout.findOne({ refundId: linkedRefund._id }).lean()
    : null;

  let defaultRefundPaise = 0;
  if (payment) {
    const capturedPaise = payment.capturedAmountPaise ?? payment.totalAmountPaise ?? 0;
    const refundedPaise = payment.amountRefundedPaise ?? 0;
    defaultRefundPaise = Math.max(0, capturedPaise - refundedPaise);
  } else if (booking) {
    defaultRefundPaise = Math.round(Number(booking.totalAmount || booking.totalPrice || booking.amount || booking.price || 0) * 100);
  }

  let defaultPenaltyPaise = 0;
  if (report.penaltyPolicy) {
    defaultPenaltyPaise = Math.max(0, Number(report.policyAmountPaise || 0));
  } else if (holds && holds.length > 0) {
    defaultPenaltyPaise = holds.reduce((acc, h) => acc + (h.amountPaise || 0), 0);
  } else {
    defaultPenaltyPaise = defaultRefundPaise;
  }

  const resolvedRefundPaise = (report.refundAmountPaise || 0) > 0
    ? report.refundAmountPaise
    : ((report.refundAmount || 0) > 0 ? rupeesToPaise(report.refundAmount) : defaultRefundPaise);
  const resolvedPenaltyPaise = (report.penaltyAmountPaise || 0) > 0
    ? report.penaltyAmountPaise
    : ((report.penaltyAmount || 0) > 0 ? rupeesToPaise(report.penaltyAmount) : defaultPenaltyPaise);

  return {
    report,
    booking,
    payment,
    reserveHolds: holds,
    refund: linkedRefund,
    customerPayout,
    defaults: {
      refundAmountPaise: resolvedRefundPaise,
      penaltyAmountPaise: resolvedPenaltyPaise,
      refundAmount: paiseToRupees(resolvedRefundPaise),
      penaltyAmount: paiseToRupees(resolvedPenaltyPaise),
      faultParty: normalizeRefundFaultParty(report.faultParty || report.againstType),
      refundRail: linkedRefund?.rail || null,
      refundStatus: linkedRefund?.status || null,
      utr: customerPayout?.utr || linkedRefund?.manualReference || null,
    },
  };
};

/**
 * Admin updates complaint status via state machine.
 * Financial rule: never sets `resolved_refunded` when refund is unapproved!
 * If refund is drafted here, complaint stays `under_review` with `subStatus: "pending_approval"`
 * until an authorized approver approves the refund in `refundEngine.approveRefund`.
 */
export const adminUpdateComplaintStatusInternal = async ({
  reportId,
  status,
  resolutionNote,
  refundId,
  refundAmountPaise,
  refundAmount,
  penaltyAmountPaise,
  penaltyAmount,
  faultParty,
  adminUser,
}) => {
  const ALLOWED = ["open", "under_review", "resolved_refunded", "resolved_no_refund", "withdrawn", "expired"];
  if (!ALLOWED.includes(status)) {
    const err = new Error("Invalid status");
    err.statusCode = 400;
    throw err;
  }

  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  if (report.status === status && !refundAmountPaise && !refundAmount && !refundId) {
    return { report, noChange: true };
  }

  const resolvedRefundPaise = refundAmountPaise != null
    ? Math.max(0, Math.round(Number(refundAmountPaise)))
    : (refundAmount != null ? Math.max(0, rupeesToPaise(refundAmount)) : report.refundAmountPaise || 0);

  const resolvedPenaltyPaise = penaltyAmountPaise != null
    ? Math.max(0, Math.round(Number(penaltyAmountPaise)))
    : (penaltyAmount != null ? Math.max(0, rupeesToPaise(penaltyAmount)) : report.penaltyAmountPaise || 0);

  const prev = report.status;
  if (resolutionNote) report.resolutionNote = resolutionNote;
  if (refundId && mongoose.Types.ObjectId.isValid(refundId)) report.refundId = refundId;
  report.refundAmountPaise = resolvedRefundPaise;
  report.refundAmount = paiseToRupees(resolvedRefundPaise);
  report.penaltyAmountPaise = resolvedPenaltyPaise;
  report.penaltyAmount = paiseToRupees(resolvedPenaltyPaise);
  if (faultParty) report.faultParty = faultParty;

  if (status === "under_review") {
    if (prev !== "under_review") {
      transition(report, "status", REPORT_TRANSITIONS, "under_review");
    }
    if (!report.firstResponseAt) report.firstResponseAt = new Date();
    await report.save();
    try {
      if (report.customerId) {
        await notify({
          eventType: "COMPLAINT_UNDER_REVIEW",
          recipientId: report.customerId,
          recipientType: "customer",
          data: { reportId: String(report._id), status: "under_review" },
          source: { type: "report", id: String(report._id) },
          correlationId: String(report._id),
          idempotencyKey: `complaint:${report._id}:under_review:customer:${report.customerId}`,
        });
      }
      await writeAuditLog({
        action: "COMPLAINT_UNDER_REVIEW",
        targetType: "Report",
        targetId: report._id,
        actor: adminUser?.userId || null,
        actorRole: adminUser?.role || "Admin",
        before: { status: prev },
        after: { status: "under_review" },
      });
    } catch (e) {
      console.error("Status update notification/audit error:", e.message);
    }
    emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
      reportId: String(report._id),
      status: report.status,
    });
    return { report, noChange: false };
  }

  if (["resolved_no_refund", "withdrawn", "expired"].includes(status) && !TERMINAL_STATUSES.includes(prev)) {
    await closeLinkedRefund(report, {
      actorId: adminUser?.userId,
      actorRole: adminUser?.role || "Admin",
      reason: resolutionNote || "Complaint closed without a refund",
    });
  }

  // A rejected or cancelled refund is final; a new one can be drafted.
  if (status === "resolved_refunded" && report.refundId) {
    const dead = await Refund.exists({ _id: report.refundId, status: { $in: ["rejected", "abandoned"] } });
    if (dead) {
      await Report.updateOne({ _id: report._id }, { $set: { refundId: null } });
      report.refundId = null;
    }
  }

  // Refund resolution path: must NEVER resolve before Refund approval!
  if (status === "resolved_refunded") {
    if (report.refundId) {
      const existingRefund = await Refund.findById(report.refundId).lean();
      if (!existingRefund) {
        const err = new Error("Linked refund not found");
        err.statusCode = 404;
        throw err;
      }
      if (!["approved", "executing", "initiated", "processed"].includes(existingRefund.status)) {
        const err = new Error(
          `Refund (${existingRefund._id}) is in '${existingRefund.status}' state and must be approved before complaint can become resolved_refunded`
        );
        err.statusCode = 409;
        throw err;
      }
      if (existingRefund.rail === "manual_bank" && existingRefund.status !== "processed") {
        const err = new Error(
          "Record the manual bank transfer (UTR) before resolving this complaint"
        );
        err.statusCode = 409;
        err.code = "MANUAL_REFUND_NOT_RECORDED";
        throw err;
      }
    } else {
      // No approved refund yet: verify payment, create a DRAFT refund, keep complaint under_review!
      const payment = await Payment.findOne({ bookingId: report.bookingId, status: "success" }).lean();
      if (!payment) {
        const err = new Error("No captured payment found for this booking to draft a refund");
        err.statusCode = 409;
        throw err;
      }
      if (!(resolvedRefundPaise > 0)) {
        const err = new Error(
          "Refund amount is required to resolve a complaint with a refund"
        );
        err.statusCode = 400;
        err.code = "REFUND_AMOUNT_REQUIRED";
        throw err;
      }
      const requestedPaise = resolvedRefundPaise;

      if (prev === "open") {
        transition(report, "status", REPORT_TRANSITIONS, "under_review");
      }
      const draftRefund = await createRefund({
        paymentId: payment._id,
        requestedPaise,
        reason: resolutionNote || "Complaint resolved in customer favor",
        faultParty: normalizeRefundFaultParty(faultParty || report.faultParty || report.againstType),
        reportId: report._id,
        initiatedBy: adminUser?.userId,
        actorRole: adminUser?.role || "Admin",
      });
      report.refundId = draftRefund._id;
      report.subStatus = "pending_approval";
      report.reviewedBy = adminUser?.userId || null;
      report.reviewedAt = new Date();
      if (!report.firstResponseAt) report.firstResponseAt = new Date();
      await report.save();

      await writeAuditLog({
        action: "COMPLAINT_REFUND_DRAFTED",
        targetType: "Report",
        targetId: report._id,
        actor: adminUser?.userId || null,
        actorRole: adminUser?.role || "Admin",
        before: { status: prev },
        after: { status: report.status, subStatus: "pending_approval", refundId: draftRefund._id, refundAmountPaise: requestedPaise },
      }).catch(() => {});

      emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
        reportId: String(report._id),
        status: report.status,
        subStatus: report.subStatus,
      });

      return { report, noChange: false, awaitingRefundApproval: true, refund: draftRefund };
    }
  }

  transition(report, "status", REPORT_TRANSITIONS, status);
  report.subStatus = "none";
  if (!report.firstResponseAt) report.firstResponseAt = new Date();
  if (TERMINAL_STATUSES.includes(status)) report.resolvedAt = new Date();
  if (status === "resolved_refunded") report.resolutionType = "refunded";
  else if (status === "resolved_no_refund") report.resolutionType = "no_refund";
  else if (status === "expired") report.resolutionType = "expired";

  if (TERMINAL_STATUSES.includes(status)) {
    closePendingPenalty(report, {
      decision: "reject",
      note: resolutionNote || "Complaint closed before penalty approval",
      adminUser,
    });
  }
  report.reviewedBy = adminUser?.userId || null;
  report.reviewedAt = new Date();
  await report.save();

  try {
    await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id });
  } catch (relErr) {
    console.error("Release on resolution error:", relErr.message);
  }

  const inFavour = status === "resolved_refunded";
  const filedByCustomer = report.reporterType === "customer";
  const resolvedEvent = inFavour ? "COMPLAINT_RESOLVED_IN_FAVOUR" : "COMPLAINT_REJECTED";
  // What is good news for the customer is bad news for the technician.
  const technicianEvent =
    filedByCustomer && status === "resolved_no_refund" ? "COMPLAINT_RESOLVED_IN_FAVOUR" : "COMPLAINT_REJECTED";
  const technicianNote = !filedByCustomer
    ? report.resolutionNote || undefined
    : inFavour
      ? "The complaint on your job was decided in the customer's favour."
      : status === "resolved_no_refund"
        ? "The complaint on your job was closed with no refund."
        : "The complaint on your job was closed.";

  try {
    if (report.customerId && filedByCustomer) {
      await notify({
        eventType: resolvedEvent,
        recipientId: report.customerId,
        recipientType: "customer",
        data: {
          reportId: String(report._id),
          status,
          resolutionNote: report.resolutionNote,
          refundAmount: report.refundAmount,
          refundAmountPaise: report.refundAmountPaise,
        },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:resolved${cycleOf(report)}:customer:${report.customerId}`,
      });
    }

    if (report.technicianId) {
      await notify({
        eventType: technicianEvent,
        recipientId: report.technicianId,
        recipientType: "technician",
        data: {
          reportId: String(report._id),
          status,
          resolutionNote: technicianNote,
          penaltyAmount: report.penaltyAmount,
          penaltyAmountPaise: report.penaltyAmountPaise,
        },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:resolved${cycleOf(report)}:technician:${report.technicianId}`,
      });
    }

    await writeAuditLog({
      action: "COMPLAINT_STATUS_UPDATED",
      targetType: "Report",
      targetId: report._id,
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      before: { status: prev },
      after: {
        status,
        resolutionType: report.resolutionType,
        resolutionNote: report.resolutionNote,
        refundId: report.refundId,
        refundAmountPaise: report.refundAmountPaise,
        penaltyAmountPaise: report.penaltyAmountPaise,
        faultParty: report.faultParty,
      },
    });
  } catch (e) {
    console.error("Terminal resolution notify/audit error:", e.message);
  }

  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(report._id),
    status: report.status,
    subStatus: report.subStatus,
  });

  return { report, noChange: false };
};

export const resolveLegacyReportInternal = async ({ reportId, inputStatus, resolutionNote, refundId, adminUser }) => {
  const isOwner = ["owner", "finance_approver"].includes(String(adminUser?.role || "").toLowerCase());
  if (!isOwner && (inputStatus === "resolved_refunded" || refundId)) {
    const err = new Error("Owner access required for refund or financial actions");
    err.statusCode = 403;
    throw err;
  }

  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Report not found");
    err.statusCode = 404;
    throw err;
  }

  if (TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error(`Complaint already in terminal state (${report.status}) — use the canonical status-update path`);
    err.statusCode = 409;
    throw err;
  }

  let targetStatus = "resolved_no_refund";
  if (inputStatus === "resolved_refunded" || refundId) {
    if (!refundId) {
      const err = new Error("Approved refundId is required for resolved_refunded");
      err.statusCode = 409;
      throw err;
    }
    targetStatus = "resolved_refunded";
  } else if (inputStatus && inputStatus !== "resolved" && TERMINAL_STATUSES.includes(inputStatus)) {
    targetStatus = inputStatus;
  }

  const prev = report.status;
  if (targetStatus !== "resolved_refunded") {
    await closeLinkedRefund(report, {
      actorId: adminUser?.userId,
      actorRole: adminUser?.role || "Admin",
      reason: resolutionNote || "Complaint closed without a refund",
    });
  }
  transition(report, "status", REPORT_TRANSITIONS, targetStatus);
  report.resolutionType = targetStatus === "resolved_refunded" ? "refunded" : "no_refund";
  if (resolutionNote) report.resolutionNote = resolutionNote;
  if (refundId && mongoose.Types.ObjectId.isValid(refundId)) report.refundId = refundId;
  if (adminUser?.userId) {
    report.reviewedBy = adminUser.userId;
    report.reviewedAt = new Date();
  }
  if (!report.firstResponseAt) report.firstResponseAt = new Date();
  report.resolvedAt = new Date();
  closePendingPenalty(report, {
    decision: "reject",
    note: resolutionNote || "Complaint resolved through legacy endpoint",
    adminUser,
  });

  await report.save();

  try {
    await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id });
  } catch (relErr) {
    console.error("Release reserve error on legacy resolve:", relErr.message);
  }

  try {
    await writeAuditLog({
      action: "COMPLAINT_STATUS_UPDATED",
      targetType: "Report",
      targetId: report._id,
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      before: { status: prev },
      after: { status: targetStatus, resolutionNote: report.resolutionNote },
    });
  } catch (e) {
    console.error("Legacy resolve audit error:", e.message);
  }

  return report;
};

export const adminRejectComplaintInternal = async ({ reportId, reason, adminUser }) => {
  if (!reason) {
    const err = new Error("A rejection reason is required");
    err.statusCode = 400;
    throw err;
  }

  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  if (!TERMINAL_STATUSES.includes(report.status)) {
    await closeLinkedRefund(report, { actorId: adminUser.userId, actorRole: adminUser.role, reason });
  }
  transition(report, "status", REPORT_TRANSITIONS, "resolved_no_refund");
  report.subStatus = "none";
  report.resolutionType = "rejected";
  report.reviewedBy = adminUser.userId;
  report.reviewedAt = new Date();
  if (!report.firstResponseAt) report.firstResponseAt = new Date();
  report.resolvedAt = new Date();
  report.resolutionNote = reason;
  closePendingPenalty(report, { decision: "reject", note: reason, adminUser });
  await report.save();

  try {
    await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id });
  } catch (relErr) {
    console.error("Release reserve error:", relErr.message);
  }

  const filedByCustomer = report.reporterType === "customer";
  try {
    if (report.customerId && filedByCustomer) {
      await notify({
        eventType: "COMPLAINT_REJECTED",
        recipientId: report.customerId,
        recipientType: "customer",
        data: { reportId: String(report._id), resolutionNote: reason },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:reject${cycleOf(report)}:customer:${report.customerId}`,
      });
    }

    if (report.technicianId) {
      await notify({
        eventType: filedByCustomer ? "COMPLAINT_RESOLVED_IN_FAVOUR" : "COMPLAINT_REJECTED",
        recipientId: report.technicianId,
        recipientType: "technician",
        data: { reportId: String(report._id), resolutionNote: filedByCustomer ? undefined : reason },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:reject${cycleOf(report)}:technician:${report.technicianId}`,
      });
    }

    await writeAuditLog({
      action: "COMPLAINT_REJECTED",
      targetType: "Report",
      targetId: report._id,
      actor: adminUser.userId,
      actorRole: adminUser.role,
      after: { reason, resolutionType: "rejected" },
    });
  } catch (e) {
    console.error("Reject complaint notify/audit error:", e.message);
  }

  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(report._id),
    status: report.status,
  });

  return report;
};

export const customerWithdrawComplaintInternal = async ({ customerId, reportId, reason }) => {
  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  if (String(report.customerId) !== String(customerId)) {
    const err = new Error("This complaint does not belong to you");
    err.statusCode = 403;
    throw err;
  }

  if (report.reporterType !== "customer") {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  const prevStatus = report.status;
  if (!TERMINAL_STATUSES.includes(prevStatus)) {
    await closeLinkedRefund(report, {
      actorId: customerId,
      actorRole: "Customer",
      reason: "Customer withdrew the complaint",
    });
  }
  transition(report, "status", REPORT_TRANSITIONS, "withdrawn");
  report.subStatus = "none";
  report.withdrawnAt = new Date();
  report.withdrawalReason = reason || "Customer withdrew complaint";
  if (!report.firstResponseAt) report.firstResponseAt = new Date();
  report.resolvedAt = new Date();
  closePendingPenalty(report, {
    decision: "waive",
    note: "Complaint withdrawn by customer",
  });
  await report.save();

  try {
    await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id });
  } catch (relErr) {
    console.error("Release reserve error on withdrawal:", relErr.message);
  }

  try {
    if (report.technicianId) {
      await notify({
        eventType: "COMPLAINT_WITHDRAWN",
        recipientId: report.technicianId,
        recipientType: "technician",
        data: { reportId: String(report._id), bookingId: String(report.bookingId) },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:withdrawn:technician:${report.technicianId}`,
      });
    }

    await writeAuditLog({
      action: "COMPLAINT_WITHDRAWN",
      targetType: "Report",
      targetId: report._id,
      actor: customerId,
      actorRole: "Customer",
      before: { status: prevStatus },
      after: { status: "withdrawn", withdrawalReason: report.withdrawalReason },
    });
  } catch (e) {
    console.error("Withdrawal notify/audit error:", e.message);
  }

  broadcastAdminUnreadCounts(getIo());
  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(report._id),
    status: report.status,
  });

  return report;
};

export const addCustomerEvidenceInternal = async ({ customerId, reportId, images = [], message = null }) => {
  const reply = String(message || "").trim().slice(0, 1000);
  if ((!Array.isArray(images) || images.length === 0) && !reply) {
    const err = new Error("Add a photo or a message");
    err.statusCode = 400;
    throw err;
  }
  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  if (String(report.customerId) !== String(customerId) || report.reporterType !== "customer") {
    const err = new Error("This complaint does not belong to you");
    err.statusCode = 403;
    throw err;
  }
  if (TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error("Cannot add evidence to a resolved complaint");
    err.statusCode = 409;
    throw err;
  }
  report.customerEvidence = Array.from(new Set([...(report.customerEvidence || []), ...(images || []).filter(Boolean)]));
  if (reply) {
    report.internalNotes.push({
      note: `${CUSTOMER_REPLY_PREFIX}${reply}`,
      addedBy: customerId,
      addedByRole: "Customer",
      createdAt: new Date(),
    });
  }
  if (report.subStatus === "awaiting_info") report.subStatus = "none";
  await report.save();

  await writeAuditLog({
    action: "COMPLAINT_EVIDENCE_ADDED",
    targetType: "Report",
    targetId: report._id,
    actor: customerId,
    actorRole: "Customer",
    after: { imageCount: report.customerEvidence.length },
  }).catch(() => {});

  return report;
};

const BLOCKING_REFUND_STATUSES = [
  "draft",
  "verified",
  "approved",
  "pending_execution",
  "executing",
  "initiated",
  "retrying",
  "manual_review",
];

const assertNoInFlightRefundForReopen = async (report, session = null) => {
  const opts = session ? { session } : {};
  const refund = report?.refundId
    ? await Refund.findById(report.refundId).session(session || null).lean()
    : null;
  if (refund && BLOCKING_REFUND_STATUSES.includes(refund.status)) {
    const err = new Error(`Refund ${refund._id} is still in flight (${refund.status})`);
    err.statusCode = 409;
    err.code = "REFUND_IN_PROGRESS";
    throw err;
  }
  if (refund) {
    const [payout, outbox] = await Promise.all([
      CustomerRefundPayout.findOne({ refundId: refund._id }, null, opts).lean(),
      RefundOutbox.findOne({ refundId: refund._id }, null, opts).lean(),
    ]);
    if (payout && ["pending_approval", "approved", "processing"].includes(payout.status)) {
      const err = new Error(`Customer refund payout is still in flight (${payout.status})`);
      err.statusCode = 409;
      err.code = "REFUND_PAYOUT_IN_PROGRESS";
      throw err;
    }
    if (outbox?.status === "processing") {
      const err = new Error("Refund outbox is currently processing; reconcile it before reopening");
      err.statusCode = 409;
      err.code = "REFUND_IN_PROGRESS";
      throw err;
    }
  }
};

/**
 * Single canonical terminal -> under_review transition. Used by appeals and
 * Owner manual reopen. Resets the SLA cycle and restores technician exposure
 * protection exactly once per reopen cycle.
 */
export const reopenComplaintCore = async ({
  reportId,
  reason,
  actorId,
  actorRole = "Owner",
  source = "owner_reopen",
  session = null,
  requireNoPendingAppeal = true,
  allowInFlightRefund = false,
  skipHoldRestore = false,
}) => {
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) {
    const err = new Error("Reopen reason is required");
    err.statusCode = 400;
    throw err;
  }

  const opts = session ? { session } : {};
  const existing = await Report.findById(reportId)
    .select("status appeal bookingId category refundId")
    .session(session || null)
    .lean();
  if (!existing) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  if (!TERMINAL_STATUSES.includes(existing.status)) {
    const err = new Error("Only terminal complaints can be reopened");
    err.statusCode = 409;
    throw err;
  }
  if (requireNoPendingAppeal && existing.appeal?.status === "pending") {
    const err = new Error("Cannot reopen while an appeal is pending");
    err.statusCode = 409;
    err.code = "APPEAL_PENDING";
    throw err;
  }
  if (!allowInFlightRefund) {
    await assertNoInFlightRefundForReopen(existing, session);
  }

  const now = new Date();
  const sla = await resolveComplaintSla(existing.category);
  const report = await Report.findOneAndUpdate(
    { _id: reportId, status: { $in: TERMINAL_STATUSES } },
    {
      $set: {
        status: "under_review",
        subStatus: "none",
        resolutionType: null,
        resolvedAt: null,
        reopenedAt: now,
        reopenedBy: actorId,
        reopenReason: cleanReason,
        slaSeverity: sla.severity,
        slaHours: sla.slaHours,
        slaDeadline: new Date(now.getTime() + sla.slaHours * 36e5),
        slaResetAt: now,
        slaBreached: false,
        slaBreachedAt: null,
        slaEscalatedAt: null,
        holdReleasedAt: null,
        refundAmountPaise: 0,
        refundAmount: 0,
      },
      $inc: { reopenCount: 1 },
    },
    { returnDocument: "after", ...opts }
  );
  if (!report) {
    const err = new Error("Complaint changed state; refresh and retry");
    err.statusCode = 409;
    throw err;
  }

  let hold = { restored: false, reason: "NOT_ATTEMPTED" };
  if (!skipHoldRestore) {
    try {
      hold = await restoreFinancialProtectionForReopen({
        bookingId: report.bookingId,
        reportId,
        session,
      });
    } catch (holdErr) {
      console.error("Reopen hold restoration error:", holdErr.message);
      throw holdErr;
    }
  } else {
    hold = { restored: false, reason: "DEFERRED" };
  }

  await writeAuditLog({
    action: "COMPLAINT_REOPENED",
    targetType: "Report",
    targetId: report._id,
    actor: actorId,
    actorRole,
    before: { status: existing.status },
    after: {
      status: "under_review",
      reason: cleanReason,
      source,
      holdRestored: hold?.restored || false,
      holdReason: hold?.reason || null,
    },
    session,
  }).catch(() => {});

  return { report, hold };
};

export const submitAppealInternal = async ({ actorId, actorRole, technicianProfileId = null, reportId, reason, evidence = [] }) => {
  if (!reason || !String(reason).trim()) {
    const err = new Error("Appeal reason is required");
    err.statusCode = 400;
    throw err;
  }
  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  if (!TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error("Appeals are only allowed after complaint resolution");
    err.statusCode = 409;
    throw err;
  }
  if (report.appeal?.status && report.appeal.status !== "none") {
    const err = new Error("Only one appeal is permitted per complaint");
    err.statusCode = 409;
    throw err;
  }
  const existingPending = await ApprovalRequest.findOne({
    type: "appeal",
    entityType: "Report",
    entityId: report._id,
    status: { $in: ["pending", "verified", "approved"] },
  }).lean();
  if (existingPending) {
    const err = new Error("An appeal is already pending review");
    err.statusCode = 409;
    throw err;
  }

  const isCustomer =
    report.reporterType === "customer" && String(report.customerId) === String(actorId);
  const isTech = technicianProfileId && String(report.technicianId) === String(technicianProfileId);
  if (!isCustomer && !isTech) {
    const err = new Error("Only booking participants may file an appeal");
    err.statusCode = 403;
    throw err;
  }

  report.appeal = {
    status: "pending",
    reason: String(reason).trim(),
    evidence: Array.isArray(evidence) ? evidence.filter(Boolean) : [],
    appealedBy: actorId,
    appealedAt: new Date(),
  };
  await report.save();

  await ApprovalRequest.create({
    type: "appeal",
    entityType: "Report",
    entityId: report._id,
    amountPaise: report.refundAmountPaise || report.penaltyAmountPaise || 0,
    requestedBy: actorId,
    status: "pending",
    decisions: [{ step: "request", actorId, actorRole: actorRole || "Participant", note: report.appeal.reason, at: new Date() }],
  });

  await writeAuditLog({
    action: "COMPLAINT_APPEALED",
    targetType: "Report",
    targetId: report._id,
    actor: actorId,
    actorRole: actorRole || "User",
    after: { reason: report.appeal.reason },
  }).catch(() => {});

  return report;
};

export const decideAppealInternal = async ({ reportId, decision, note = null, adminUser }) => {
  if (!["approved", "rejected"].includes(decision)) {
    const err = new Error("decision must be 'approved' or 'rejected'");
    err.statusCode = 400;
    throw err;
  }

  const outcome = await runComplaintTxn(async (session) => {
    const report = await Report.findById(reportId).session(session);
    if (!report) {
      const err = new Error("Complaint not found");
      err.statusCode = 404;
      throw err;
    }
    if (report.appeal?.status !== "pending") {
      const err = new Error("No pending appeal on this complaint");
      err.statusCode = 409;
      throw err;
    }

    assertDistinctActors(
      [["Appeal decider", adminUser.userId, "Appellant", report.appeal.appealedBy]],
      "The appeal decider must be distinct from the appellant"
    );

    report.appeal.status = decision;
    report.appeal.decidedBy = adminUser.userId;
    report.appeal.decidedAt = new Date();
    report.appeal.decisionNote = note || null;
    if (!report.firstResponseAt) report.firstResponseAt = new Date();
    await report.save(session ? { session } : {});

    let reopened = null;
    let hold = null;
    if (decision === "approved") {
      const result = await reopenComplaintCore({
        reportId,
        reason: `Appeal approved: ${note || report.appeal.reason}`,
        actorId: adminUser.userId,
        actorRole: adminUser.role,
        source: "appeal",
        session,
        requireNoPendingAppeal: false,
      });
      reopened = result.report;
      hold = result.hold;
    }

    await ApprovalRequest.updateOne(
      { entityType: "Report", entityId: report._id, type: "appeal", status: "pending" },
      {
        $set: {
          status: decision === "approved" ? "approved" : "rejected",
          approvedBy: decision === "approved" ? adminUser.userId : null,
          rejectedBy: decision === "rejected" ? adminUser.userId : null,
        },
        $push: {
          decisions: {
            step: decision === "approved" ? "approve" : "reject",
            actorId: adminUser.userId,
            actorRole: adminUser.role,
            note,
            at: new Date(),
          },
        },
      },
      session ? { session } : {}
    );

    await writeAuditLog({
      action: decision === "approved" ? "COMPLAINT_APPEAL_APPROVED" : "COMPLAINT_APPEAL_REJECTED",
      targetType: "Report",
      targetId: report._id,
      actor: adminUser.userId,
      actorRole: adminUser.role,
      after: {
        decision,
        status: reopened?.status || report.status,
        note,
        holdRestored: hold?.restored || false,
      },
      session,
    }).catch(() => {});

    return { report: reopened || report, reopened: Boolean(reopened), hold };
  });

  // Notifications are best-effort post-commit.
  try {
    if (outcome.reopened) {
      if (outcome.report.customerId) {
        await notify({
          eventType: "COMPLAINT_REOPENED",
          recipientId: outcome.report.customerId,
          recipientType: "customer",
          data: { reportId: String(outcome.report._id), status: "under_review" },
          source: { type: "report", id: String(outcome.report._id) },
          correlationId: String(outcome.report._id),
          idempotencyKey: `complaint:${outcome.report._id}:appeal-approved:customer:${outcome.report.customerId}`,
        });
      }
      if (outcome.report.technicianId) {
        await notify({
          eventType: "COMPLAINT_REOPENED",
          recipientId: outcome.report.technicianId,
          recipientType: "technician",
          data: { reportId: String(outcome.report._id), status: "under_review" },
          source: { type: "report", id: String(outcome.report._id) },
          correlationId: String(outcome.report._id),
          idempotencyKey: `complaint:${outcome.report._id}:appeal-approved:technician:${outcome.report.technicianId}`,
        });
      }
    }
  } catch (e) {
    console.error("Appeal decision notify error:", e.message);
  }

  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(outcome.report._id),
    status: outcome.report.status,
  });

  return outcome.report;
};

export const ownerReopenComplaintInternal = async ({ reportId, reason, adminUser }) => {
  const outcome = await runComplaintTxn(async (session) =>
    reopenComplaintCore({
      reportId,
      reason,
      actorId: adminUser.userId,
      actorRole: adminUser.role,
      source: "owner_reopen",
      session,
    })
  );

  try {
    if (outcome.report.customerId) {
      await notify({
        eventType: "COMPLAINT_REOPENED",
        recipientId: outcome.report.customerId,
        recipientType: "customer",
        data: { reportId: String(outcome.report._id), status: "under_review" },
        source: { type: "report", id: String(outcome.report._id) },
        correlationId: String(outcome.report._id),
        idempotencyKey: `complaint:${outcome.report._id}:reopened:customer:${outcome.report.customerId}:${outcome.report.reopenCount}`,
      });
    }
    if (outcome.report.technicianId) {
      await notify({
        eventType: "COMPLAINT_REOPENED",
        recipientId: outcome.report.technicianId,
        recipientType: "technician",
        data: { reportId: String(outcome.report._id), status: "under_review" },
        source: { type: "report", id: String(outcome.report._id) },
        correlationId: String(outcome.report._id),
        idempotencyKey: `complaint:${outcome.report._id}:reopened:technician:${outcome.report.technicianId}:${outcome.report.reopenCount}`,
      });
    }
  } catch (e) {
    console.error("Complaint reopen notify error:", e.message);
  }

  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(outcome.report._id),
    status: outcome.report.status,
  });

  return outcome.report;
};

export const adminAssignComplaintInternal = async ({ reportId, assignedAdminId, adminUser }) => {
  const report = await Report.findByIdAndUpdate(
    reportId,
    { $set: { assignedAdminId } },
    { returnDocument: "after" }
  ).lean();
  await Report.updateOne({ _id: reportId, firstResponseAt: null }, { $set: { firstResponseAt: new Date() } });
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  await writeAuditLog({
    action: "COMPLAINT_ASSIGNED",
    targetType: "Report",
    targetId: report._id,
    actor: adminUser.userId,
    actorRole: adminUser.role,
    after: { assignedAdminId },
  }).catch(() => {});
  return report;
};

export const adminAddInternalNoteInternal = async ({ reportId, note, adminUser }) => {
  if (!note || !String(note).trim()) {
    const err = new Error("Note cannot be empty");
    err.statusCode = 400;
    throw err;
  }
  const report = await Report.findByIdAndUpdate(
    reportId,
    {
      $push: {
        internalNotes: {
          note: String(note).trim(),
          addedBy: adminUser.userId,
          addedByRole: adminUser.role,
          createdAt: new Date(),
        },
      },
    },
    { returnDocument: "after" }
  ).lean();
  await Report.updateOne({ _id: reportId, firstResponseAt: null }, { $set: { firstResponseAt: new Date() } });
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  return report;
};

export const adminRequestInfoInternal = async ({ reportId, note, adminUser }) => {
  if (!note || !String(note).trim()) {
    const err = new Error("Information request message is required");
    err.statusCode = 400;
    throw err;
  }
  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }
  if (TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error("Cannot request info on a closed complaint");
    err.statusCode = 409;
    throw err;
  }
  if (report.status === "open") {
    transition(report, "status", REPORT_TRANSITIONS, "under_review");
  }
  if (!report.firstResponseAt) report.firstResponseAt = new Date();
  report.subStatus = "awaiting_info";
  report.infoRequest = String(note).trim();
  report.internalNotes.push({
    note: `Info requested: ${String(note).trim()}`,
    addedBy: adminUser.userId,
    addedByRole: adminUser.role,
    createdAt: new Date(),
  });
  await report.save();

  if (report.customerId) {
    await notify({
      eventType: "COMPLAINT_UNDER_REVIEW",
      recipientId: report.customerId,
      recipientType: "customer",
      data: { reportId: String(report._id), message: String(note).trim() },
      source: { type: "report", id: String(report._id) },
      correlationId: String(report._id),
      idempotencyKey: `complaint:${report._id}:info:${Date.now()}:customer:${report.customerId}`,
    }).catch(() => {});
  }

  return report;
};

export const getComplaintSettingsInternal = async () => {
  const [refundPolicy, timings, strikeConfig] = await Promise.all([
    getRefundPolicy(),
    getComplaintTimingSettings(),
    getStrikeConfig(),
  ]);
  return {
    complaintWindowHours: refundPolicy.COMPLAINT_WINDOW_HOURS,
    refundDualApprovalAbovePaise: refundPolicy.REFUND_DUAL_APPROVAL_ABOVE_PAISE,
    complaintHoldMaxHours: refundPolicy.COMPLAINT_HOLD_MAX_HOURS,
    slaHours: timings.slaHours,
    slaHoursBySeverity: timings.bySeverity,
    slaHoursByCategory: timings.byCategory,
    techResponseHours: timings.techResponseHours,
    strikeWindowDays: strikeConfig.windowDays,
    strikeThreshold: strikeConfig.threshold,
  };
};

export const updateComplaintSettingsInternal = async (updates = {}, adminUser = null) => {
  const ops = [];
  if (updates.slaHours != null) {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "complaint.slaHours" },
        { $set: { value: Math.max(1, Number(updates.slaHours)), updatedBy: adminUser?.userId || null } },
        { upsert: true }
      )
    );
  }
  if (updates.slaHoursBySeverity != null && typeof updates.slaHoursBySeverity === "object") {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "complaint.slaHoursBySeverity" },
        {
          $set: {
            value: updates.slaHoursBySeverity,
            updatedBy: adminUser?.userId || null,
          },
        },
        { upsert: true }
      )
    );
  }
  if (updates.slaHoursByCategory != null && typeof updates.slaHoursByCategory === "object") {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "complaint.slaHoursByCategory" },
        {
          $set: {
            value: updates.slaHoursByCategory,
            updatedBy: adminUser?.userId || null,
          },
        },
        { upsert: true }
      )
    );
  }
  if (updates.techResponseHours != null) {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "complaint.techResponseHours" },
        { $set: { value: Math.max(1, Number(updates.techResponseHours)), updatedBy: adminUser?.userId || null } },
        { upsert: true }
      )
    );
  }
  if (updates.strikeWindowDays != null) {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "penalty.strikeWindowDays" },
        { $set: { value: Math.max(1, Number(updates.strikeWindowDays)), updatedBy: adminUser?.userId || null } },
        { upsert: true }
      )
    );
  }
  if (updates.strikeThreshold != null) {
    ops.push(
      GlobalSetting.findOneAndUpdate(
        { key: "penalty.strikeThreshold" },
        { $set: { value: Math.max(1, Number(updates.strikeThreshold)), updatedBy: adminUser?.userId || null } },
        { upsert: true }
      )
    );
  }

  const refundUpdates = {};
  if (updates.complaintWindowHours != null) refundUpdates.COMPLAINT_WINDOW_HOURS = Number(updates.complaintWindowHours);
  if (updates.refundDualApprovalAbovePaise != null) refundUpdates.REFUND_DUAL_APPROVAL_ABOVE_PAISE = Number(updates.refundDualApprovalAbovePaise);
  if (updates.complaintHoldMaxHours != null) refundUpdates.COMPLAINT_HOLD_MAX_HOURS = Number(updates.complaintHoldMaxHours);
  if (Object.keys(refundUpdates).length > 0) {
    const existing = await getRefundPolicy();
    ops.push(setRefundPolicy({ ...existing, ...refundUpdates }));
  }

  await Promise.all(ops);
  await writeAuditLog({
    action: "COMPLAINT_SETTINGS_UPDATED",
    targetType: "GlobalSetting",
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Owner",
    after: updates,
  }).catch(() => {});

  return getComplaintSettingsInternal();
};

export const getComplaintAnalyticsInternal = async () => {
  const now = new Date();
  const [byStatus, byCategory, slaStats, financials, topTechnicians, bySeverity, overdueStats] =
    await Promise.all([
      Report.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      Report.aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }]),
      Report.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            breached: { $sum: { $cond: ["$slaBreached", 1, 0] } },
            ownerEscalated: {
              $sum: {
                $cond: [{ $ne: [{ $ifNull: ["$slaOwnerEscalatedAt", null] }, null] }, 1, 0],
              },
            },
            avgResolutionMs: {
              $avg: {
                $cond: [
                  {
                    $and: [
                      { $ne: [{ $ifNull: ["$resolvedAt", "$reviewedAt"] }, null] },
                      { $ne: ["$createdAt", null] },
                    ],
                  },
                  { $subtract: [{ $ifNull: ["$resolvedAt", "$reviewedAt"] }, "$createdAt"] },
                  null,
                ],
              },
            },
            avgInvestigationMs: {
              $avg: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$firstResponseAt", null] },
                      { $ne: ["$createdAt", null] },
                    ],
                  },
                  { $subtract: ["$firstResponseAt", "$createdAt"] },
                  null,
                ],
              },
            },
          },
        },
      ]),
      Report.aggregate([
        {
          $group: {
            _id: null,
            totalRefundedPaise: { $sum: { $ifNull: ["$refundAmountPaise", 0] } },
            totalPenaltiesAppliedPaise: { $sum: { $ifNull: ["$penaltyAppliedPaise", 0] } },
          },
        },
      ]),
      Report.aggregate([
        { $match: { technicianId: { $ne: null } } },
        { $group: { _id: "$technicianId", complaints: { $sum: 1 } } },
        { $sort: { complaints: -1 } },
        { $limit: 10 },
      ]),
      Report.aggregate([
        {
          $group: {
            _id: { $ifNull: ["$slaSeverity", "normal"] },
            count: { $sum: 1 },
            breached: { $sum: { $cond: ["$slaBreached", 1, 0] } },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Report.aggregate([
        {
          $match: {
            status: { $in: ["open", "under_review"] },
            slaDeadline: { $lte: now },
          },
        },
        { $group: { _id: null, count: { $sum: 1 } } },
      ]),
    ]);

  const sla = slaStats[0] || {
    total: 0,
    breached: 0,
    ownerEscalated: 0,
    avgResolutionMs: 0,
    avgInvestigationMs: 0,
  };
  const fin = financials[0] || { totalRefundedPaise: 0, totalPenaltiesAppliedPaise: 0 };
  return {
    byStatus,
    byCategory,
    bySeverity,
    totalComplaints: sla.total || 0,
    slaBreachRatePct: sla.total ? Math.round((sla.breached / sla.total) * 10000) / 100 : 0,
    slaBreachCount: sla.breached || 0,
    ownerEscalatedComplaints: sla.ownerEscalated || 0,
    overdueComplaints: overdueStats[0]?.count || 0,
    avgInvestigationHours: sla.avgInvestigationMs
      ? Math.round((sla.avgInvestigationMs / 36e5) * 100) / 100
      : 0,
    avgResolutionHours: sla.avgResolutionMs
      ? Math.round((sla.avgResolutionMs / 36e5) * 100) / 100
      : 0,
    totalRefundedPaise: fin.totalRefundedPaise || 0,
    totalPenaltiesAppliedPaise: fin.totalPenaltiesAppliedPaise || 0,
    topComplainedTechnicians: topTechnicians,
  };
};

export const getFilteredAuditLogsInternal = async ({ targetType = null, action = null, actor = null, limit = 100 } = {}) => {
  const query = {};
  if (targetType) query.targetType = targetType;
  if (action) query.action = action;
  if (actor) query.actor = actor;
  return AuditLog.find(query)
    .sort({ createdAt: -1 })
    .limit(Math.min(500, Math.max(1, Number(limit) || 100)))
    .lean();
};

export const technicianListMyComplaintsInternal = async (technicianProfileId) => {
  if (!technicianProfileId) return [];
  const reports = await Report.find({
    $or: [
      { technicianId: technicianProfileId },
      { reporterType: "technician", reporterId: technicianProfileId },
    ],
  })
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname")
    .sort({ createdAt: -1 })
    .lean();
  return reports.filter(visibleToTechnician).map(toTechnicianReport);
};

// Staff-raised flags (for example "false complaint") stay internal.
const visibleToTechnician = (r) => r.reporterType !== "admin" || r.againstType === "technician";

export const technicianGetComplaintDetailInternal = async ({ technicianProfileId, reportId }) => {
  const report = await Report.findById(reportId)
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname")
    .lean();

  if (!report || !visibleToTechnician(report)) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  const isParticipant =
    String(report.technicianId) === String(technicianProfileId) ||
    (report.reporterType === "technician" && String(report.reporterId) === String(technicianProfileId));
  if (!isParticipant) {
    const err = new Error("Access denied — this complaint is not associated with your profile");
    err.statusCode = 403;
    throw err;
  }

  const BookingModel = report.bookingType === "product" ? ProductBooking : ServiceBooking;
  const booking = await BookingModel.findById(report.bookingId)
    .select("status bookingCode scheduledAt completedAt cancelledAt createdAt")
    .lean();
  return { report: toTechnicianReport(report), booking };
};

export const technicianRespondToComplaintInternal = async ({ technicianProfileId, reportId, response, images = [] }) => {
  if (!response || !response.trim()) {
    const err = new Error("A written explanation is required");
    err.statusCode = 400;
    throw err;
  }

  const report = await Report.findById(reportId);
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  if (String(report.technicianId) !== String(technicianProfileId)) {
    const err = new Error("Access denied — this complaint is not associated with your profile");
    err.statusCode = 403;
    throw err;
  }

  if (TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error("Cannot submit response for a resolved or closed complaint");
    err.statusCode = 409;
    throw err;
  }

  report.technicianResponse = response.trim();
  if (Array.isArray(images) && images.length > 0) {
    report.technicianImages = images;
  }
  report.technicianRespondedAt = new Date();
  if (report.subStatus === "awaiting_info") report.subStatus = "none";
  await report.save();

  try {
    if (report.customerId) {
      await notify({
        eventType: "TECHNICIAN_RESPONSE_RECEIVED",
        recipientId: report.customerId,
        recipientType: "customer",
        data: { reportId: String(report._id), bookingId: String(report.bookingId) },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:tech_responded:customer:${report.customerId}`,
      });
    }

    await writeAuditLog({
      action: "COMPLAINT_TECHNICIAN_RESPONDED",
      targetType: "Report",
      targetId: report._id,
      actor: technicianProfileId,
      actorRole: "Technician",
      after: { technicianResponse: report.technicianResponse, imageCount: report.technicianImages?.length || 0 },
    });
  } catch (e) {
    console.error("Technician response notify/audit error:", e.message);
  }

  broadcastAdminUnreadCounts(getIo());
  emitAdminDashboardEvent(SOCKET_EVENTS.COMPLAINT_UPDATED, {
    reportId: String(report._id),
    status: report.status,
  });

  return report;
};

export const technicianGetMyRefundsInternal = async (technicianProfileId) => {
  return Refund.find({ technicianId: technicianProfileId })
    .sort({ createdAt: -1 })
    .select("netRefundPaise clawbackAppliedPaise clawbackFromReservePaise clawbackToDuesPaise status reason faultParty createdAt")
    .lean();
};
