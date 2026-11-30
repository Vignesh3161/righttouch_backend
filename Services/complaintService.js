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
import { createRefund } from "../Utils/refundEngine.js";
import { freezeForComplaint, releaseOnResolution } from "../Utils/complaintFreeze.js";
import { getRefundPolicy, setRefundPolicy, withinComplaintWindow } from "../Utils/refundPolicy.js";
import { getReportCategories, getCategoryMeta, isValidCategory } from "../Utils/reportCategories.js";
import { writeAuditLog } from "../Utils/audit.js";
import { notify } from "./notificationService.js";
import { broadcastAdminUnreadCounts } from "../Controllers/adminNotificationController.js";
import { getIo } from "../Utils/ioAccess.js";
import { transition, REPORT_TRANSITIONS } from "../Utils/stateMachine.js";
import {
  getPenaltyPolicy,
  resolvePenaltyRule,
  POST_COMPLETION_CANCELLATION_POLICY,
} from "./penaltyPolicyService.js";
import { getActiveStrikeCount, getStrikeConfig } from "./strikeService.js";
import { paiseToRupees, rupeesToPaise, toPaise } from "../Utils/money.js";

const TERMINAL_STATUSES = ["resolved_refunded", "resolved_no_refund", "withdrawn", "expired"];

const getComplaintTimingSettings = async () => {
  const [slaDoc, respDoc] = await Promise.all([
    GlobalSetting.findOne({ key: "complaint.slaHours" }).lean(),
    GlobalSetting.findOne({ key: "complaint.techResponseHours" }).lean(),
  ]);
  const slaHours = Math.max(1, Number(slaDoc?.value ?? 24) || 24);
  const techResponseHours = Math.max(1, Number(respDoc?.value ?? 24) || 24);
  return { slaHours, techResponseHours };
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
  if (booking.status === "arrived") return "arrived";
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
    slaDeadline: new Date(now + slaHours * 3600 * 1000),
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
    if (effectiveCustomerId) {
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

  return report;
};

export const listReportCategoriesInternal = async ({ filedBy = null } = {}) => {
  return getReportCategories({ filedBy });
};

export const getMyReportsInternal = async (customerId) => {
  return Report.find({ customerId })
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate({
      path: "technicianId",
      populate: { path: "userId", select: "fname lname mobileNumber" },
    })
    .populate("refundId")
    .sort({ createdAt: -1 })
    .lean();
};

export const adminListComplaintsInternal = async ({ status = "open", search, category = null, assignedAdminId = null }) => {
  const query = status === "all" ? {} : { status };
  if (category) query.category = category;
  if (assignedAdminId) query.assignedAdminId = assignedAdminId;
  if (search) {
    query.$or = [{ complaint: { $regex: search, $options: "i" } }];
  }
  return Report.find(query)
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname email mobileNumber")
    .populate("assignedAdminId", "fname lname email role")
    .populate({
      path: "technicianId",
      populate: { path: "userId", select: "fname lname mobileNumber" },
    })
    .sort({ slaDeadline: 1, createdAt: -1 })
    .lean();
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
    defaults: {
      refundAmountPaise: resolvedRefundPaise,
      penaltyAmountPaise: resolvedPenaltyPaise,
      refundAmount: paiseToRupees(resolvedRefundPaise),
      penaltyAmount: paiseToRupees(resolvedPenaltyPaise),
      faultParty: report.faultParty || "technician",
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
    return { report, noChange: false };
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
    } else {
      // No approved refund yet: verify payment, create a DRAFT refund, keep complaint under_review!
      const payment = await Payment.findOne({ bookingId: report.bookingId, status: "success" }).lean();
      if (!payment) {
        const err = new Error("No captured payment found for this booking to draft a refund");
        err.statusCode = 409;
        throw err;
      }
      const requestedPaise = resolvedRefundPaise > 0
        ? resolvedRefundPaise
        : toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);

      if (prev === "open") {
        transition(report, "status", REPORT_TRANSITIONS, "under_review");
      }
      const draftRefund = await createRefund({
        paymentId: payment._id,
        requestedPaise,
        reason: resolutionNote || "Complaint resolved in customer favor",
        faultParty: faultParty || "technician",
        reportId: report._id,
        initiatedBy: adminUser?.userId,
        actorRole: adminUser?.role || "Admin",
      });
      report.refundId = draftRefund._id;
      report.subStatus = "pending_approval";
      report.reviewedBy = adminUser?.userId || null;
      report.reviewedAt = new Date();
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

      return { report, noChange: false, awaitingRefundApproval: true, refund: draftRefund };
    }
  }

  transition(report, "status", REPORT_TRANSITIONS, status);
  report.subStatus = "none";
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
  const resolvedEvent = inFavour ? "COMPLAINT_RESOLVED_IN_FAVOUR" : "COMPLAINT_REJECTED";

  try {
    if (report.customerId) {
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
        idempotencyKey: `complaint:${report._id}:resolved:customer:${report.customerId}`,
      });
    }

    if (report.technicianId) {
      await notify({
        eventType: resolvedEvent,
        recipientId: report.technicianId,
        recipientType: "technician",
        data: {
          reportId: String(report._id),
          status,
          penaltyAmount: report.penaltyAmount,
          penaltyAmountPaise: report.penaltyAmountPaise,
        },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:resolved:technician:${report.technicianId}`,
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
  transition(report, "status", REPORT_TRANSITIONS, targetStatus);
  report.resolutionType = targetStatus === "resolved_refunded" ? "refunded" : "no_refund";
  if (resolutionNote) report.resolutionNote = resolutionNote;
  if (refundId && mongoose.Types.ObjectId.isValid(refundId)) report.refundId = refundId;
  if (adminUser?.userId) {
    report.reviewedBy = adminUser.userId;
    report.reviewedAt = new Date();
  }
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

  transition(report, "status", REPORT_TRANSITIONS, "resolved_no_refund");
  report.subStatus = "none";
  report.resolutionType = "rejected";
  report.reviewedBy = adminUser.userId;
  report.reviewedAt = new Date();
  report.resolutionNote = reason;
  closePendingPenalty(report, { decision: "reject", note: reason, adminUser });
  await report.save();

  try {
    await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id });
  } catch (relErr) {
    console.error("Release reserve error:", relErr.message);
  }

  try {
    if (report.customerId) {
      await notify({
        eventType: "COMPLAINT_REJECTED",
        recipientId: report.customerId,
        recipientType: "customer",
        data: { reportId: String(report._id), resolutionNote: reason },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:reject:customer:${report.customerId}`,
      });
    }

    if (report.technicianId) {
      await notify({
        eventType: "COMPLAINT_RESOLVED_IN_FAVOUR",
        recipientId: report.technicianId,
        recipientType: "technician",
        data: { reportId: String(report._id) },
        source: { type: "report", id: String(report._id) },
        correlationId: String(report._id),
        idempotencyKey: `complaint:${report._id}:reject:technician:${report.technicianId}`,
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

  const prevStatus = report.status;
  transition(report, "status", REPORT_TRANSITIONS, "withdrawn");
  report.subStatus = "none";
  report.withdrawnAt = new Date();
  report.withdrawalReason = reason || "Customer withdrew complaint";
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

  return report;
};

export const addCustomerEvidenceInternal = async ({ customerId, reportId, images = [] }) => {
  if (!Array.isArray(images) || images.length === 0) {
    const err = new Error("At least one evidence image URL is required");
    err.statusCode = 400;
    throw err;
  }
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
  if (TERMINAL_STATUSES.includes(report.status)) {
    const err = new Error("Cannot add evidence to a resolved complaint");
    err.statusCode = 409;
    throw err;
  }
  report.customerEvidence = Array.from(new Set([...(report.customerEvidence || []), ...images.filter(Boolean)]));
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

  const isCustomer = String(report.customerId) === String(actorId);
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
  const report = await Report.findById(reportId);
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

  report.appeal.status = decision;
  report.appeal.decidedBy = adminUser.userId;
  report.appeal.decidedAt = new Date();
  report.appeal.decisionNote = note || null;

  if (decision === "approved") {
    report.status = "under_review";
    report.resolutionType = null;
    report.reopenedAt = new Date();
    report.reopenedBy = adminUser.userId;
    report.reopenReason = `Appeal approved: ${note || report.appeal.reason}`;
  }
  await report.save();

  await ApprovalRequest.updateOne(
    { entityType: "Report", entityId: report._id, type: "appeal", status: "pending" },
    {
      $set: { status: decision === "approved" ? "approved" : "rejected", approvedBy: adminUser.userId },
      $push: { decisions: { step: decision === "approved" ? "approve" : "reject", actorId: adminUser.userId, actorRole: adminUser.role, note, at: new Date() } },
    }
  );

  await writeAuditLog({
    action: decision === "approved" ? "COMPLAINT_APPEAL_APPROVED" : "COMPLAINT_APPEAL_REJECTED",
    targetType: "Report",
    targetId: report._id,
    actor: adminUser.userId,
    actorRole: adminUser.role,
    after: { decision, status: report.status, note },
  }).catch(() => {});

  return report;
};

export const ownerReopenComplaintInternal = async ({ reportId, reason, adminUser }) => {
  if (!reason || !String(reason).trim()) {
    const err = new Error("Reopen reason is required");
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
    const err = new Error("Only terminal complaints can be reopened");
    err.statusCode = 409;
    throw err;
  }

  const prev = report.status;
  report.status = "under_review";
  report.resolutionType = null;
  report.reopenedAt = new Date();
  report.reopenedBy = adminUser.userId;
  report.reopenReason = String(reason).trim();
  await report.save();

  await writeAuditLog({
    action: "COMPLAINT_REOPENED",
    targetType: "Report",
    targetId: report._id,
    actor: adminUser.userId,
    actorRole: adminUser.role,
    before: { status: prev },
    after: { status: "under_review", reason: report.reopenReason },
  }).catch(() => {});

  return report;
};

export const adminAssignComplaintInternal = async ({ reportId, assignedAdminId, adminUser }) => {
  const report = await Report.findByIdAndUpdate(
    reportId,
    { $set: { assignedAdminId } },
    { new: true }
  ).lean();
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
    { new: true }
  ).lean();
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
  report.subStatus = "awaiting_info";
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
  const [byStatus, byCategory, slaStats, financials, topTechnicians] = await Promise.all([
    Report.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
    Report.aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }]),
    Report.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          breached: { $sum: { $cond: ["$slaBreached", 1, 0] } },
          avgResolutionMs: {
            $avg: {
              $cond: [
                { $and: [{ $ne: ["$reviewedAt", null] }, { $ne: ["$createdAt", null] }] },
                { $subtract: ["$reviewedAt", "$createdAt"] },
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
  ]);

  const sla = slaStats[0] || { total: 0, breached: 0, avgResolutionMs: 0 };
  const fin = financials[0] || { totalRefundedPaise: 0, totalPenaltiesAppliedPaise: 0 };
  return {
    byStatus,
    byCategory,
    totalComplaints: sla.total || 0,
    slaBreachRatePct: sla.total ? Math.round((sla.breached / sla.total) * 10000) / 100 : 0,
    avgResolutionHours: sla.avgResolutionMs ? Math.round((sla.avgResolutionMs / 36e5) * 100) / 100 : 0,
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
  return Report.find({
    $or: [
      { technicianId: technicianProfileId },
      { reporterType: "technician", reporterId: technicianProfileId },
    ],
  })
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname mobileNumber")
    .sort({ createdAt: -1 })
    .lean();
};

export const technicianGetComplaintDetailInternal = async ({ technicianProfileId, reportId }) => {
  const report = await Report.findById(reportId)
    .populate("serviceId", "serviceName")
    .populate("productId", "productName")
    .populate("customerId", "fname lname mobileNumber")
    .lean();

  if (!report) {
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
  const booking = await BookingModel.findById(report.bookingId).lean();
  return { report, booking };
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

  return report;
};

export const technicianGetMyRefundsInternal = async (technicianProfileId) => {
  return Refund.find({ technicianId: technicianProfileId })
    .sort({ createdAt: -1 })
    .select("netRefundPaise clawbackAppliedPaise clawbackFromReservePaise clawbackToDuesPaise status reason faultParty createdAt")
    .lean();
};
