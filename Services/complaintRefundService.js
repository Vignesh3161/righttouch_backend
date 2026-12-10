import Report from "../Schemas/Report.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Payment from "../Schemas/Payment.js";
import Refund from "../Schemas/Refund.js";
import RefundOutbox from "../Schemas/RefundOutbox.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import ApprovalRequest from "../Schemas/ApprovalRequest.js";
import User from "../Schemas/User.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import {
  createRefund,
  verifyRefund,
  approveRefund,
  recordManualCustomerPayout,
  parseManualTransferDate,
  refundReservationIsHeld,
} from "../Utils/refundEngine.js";
import { getRefundPolicy } from "../Utils/refundPolicy.js";
import { writeAuditLog } from "../Utils/audit.js";
import { toPaise, paiseToRupees } from "../Utils/money.js";
import { requestApproval, approveApproval } from "./approvalService.js";

const RefundError = (code, statusCode, message) => {
  const e = new Error(message || code);
  e.code = code;
  e.statusCode = statusCode;
  return e;
};

const MANUAL_REFUND_MODES = ["NEFT", "IMPS", "RTGS", "UPI"];
const MANUAL_UTR_RE = /^[A-Z0-9]{8,30}$/;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;
const normalizeManualUtr = (value) => String(value || "").trim().toUpperCase();

const normalizeFaultParty = (value) => {
  if (value === "company") return "platform";
  return ["technician", "platform", "customer", "none", "shared"].includes(value)
    ? value
    : "platform";
};

const DEAD_REFUND_STATUSES = ["rejected", "abandoned"];

const isCancelledBooking = (booking) =>
  ["cancelled", "canceled"].includes(String(booking?.status || "").toLowerCase());

const latestSuccessfulPayment = (bookingId) =>
  Payment.findOne({ bookingId, status: "success" }).sort({ createdAt: -1 });

const syncCancellationBooking = async (bookingId, refund) => {
  if (!bookingId || !refund?._id) return;
  await ServiceBooking.updateOne(
    { _id: bookingId },
    {
      $set: {
        cancellationRefundId: refund._id,
        cancellationRefundStatus: refund.status,
      },
    }
  );
};

const createPayout = async ({ refund, destination, actor, actorRole, note }) => {
  const policy = await getRefundPolicy();
  if (refund.netRefundPaise > policy.MAX_CUSTOMER_PAYOUT_REFUND_PAISE) {
    throw RefundError(
      "AMOUNT_EXCEEDS_MANUAL_THRESHOLD",
      422,
      "Amount exceeds manual finance threshold"
    );
  }

  const customer = await User.findById(refund.customerId).select("fname").lean();
  const destinationName = String(destination.accountName || "");
  const nameMatch =
    !!customer &&
    !!destinationName &&
    destinationName.toLowerCase().includes(String(customer.fname || "").toLowerCase());

  const payout = await CustomerRefundPayout.create({
    refundId: refund._id,
    customerId: refund.customerId,
    amountPaise: refund.netRefundPaise,
    destination,
    nameMatch,
    rail: "manual_bank",
    status: "pending_approval",
    idempotencyKey: `crp:${refund._id}`,
  });

  await requestApproval({
    type: "customer_payout",
    entityType: "CustomerRefundPayout",
    entityId: payout._id,
    amountPaise: payout.amountPaise,
    requestedBy: actor.userId,
    actorRole,
    requiresDualApproval: false,
    note,
  });

  refund.rail = "manual_bank";
  refund.status = "manual_review";
  await refund.save();
  return payout;
};

/**
 * Record an already-completed customer transfer for a complaint or a
 * cancellation refund. This never initiates a gateway refund.
 *
 * Complaint refunds keep the existing one-step Owner flow. Cancellations only
 * allow one-step settlement at or below the dual-approval threshold; larger
 * amounts are left in draft/verified state for Owner/Finance approval.
 */
export const recordManualRefund = async ({
  mode = "complaint",
  reportId = null,
  bookingId = null,
  amountPaise = null,
  amount = null,
  faultParty = null,
  destination,
  utr,
  payoutMode = "NEFT",
  proofUrl = null,
  proof = null,
  transferDate = null,
  note = null,
  actor,
  actorRole = "Owner",
  allowSingleActor = false,
}) => {
  if (!actor?.userId) throw RefundError("ACTOR_REQUIRED", 401);
  if (!destination || typeof destination !== "object") {
    throw RefundError("DESTINATION_REQUIRED", 400, "Customer bank/UPI destination is required");
  }

  const refundMode = mode === "cancellation" ? "cancellation" : "complaint";
  const cleanUtr = normalizeManualUtr(utr);
  if (!MANUAL_UTR_RE.test(cleanUtr)) {
    throw RefundError("VALID_UTR_REQUIRED", 400, "UTR must be 8-30 uppercase alphanumeric characters");
  }

  const cleanProof = String(proofUrl || proof || "").trim().slice(0, 2048);
  if (!cleanProof) {
    throw RefundError("PROOF_REQUIRED", 400, "Transfer proof is required for manual refunds");
  }
  if (!HTTP_URL_RE.test(cleanProof)) {
    throw RefundError("INVALID_PROOF_URL", 400, "Transfer proof must be a valid http(s) link");
  }

  const normalizedMode = String(payoutMode || "").trim().toUpperCase();
  if (!MANUAL_REFUND_MODES.includes(normalizedMode)) {
    throw RefundError(
      "INVALID_PAYOUT_MODE",
      400,
      `payoutMode must be one of ${MANUAL_REFUND_MODES.join("|")}`
    );
  }

  let report = null;
  let booking = null;
  let refund = null;
  let idempotencyKey = null;
  let reason = null;
  let resolvedFaultParty = "platform";

  if (refundMode === "complaint") {
    if (!reportId) throw RefundError("COMPLAINT_NOT_FOUND", 404);
    report = await Report.findById(reportId);
    if (!report) throw RefundError("COMPLAINT_NOT_FOUND", 404);

    if (report.refundId) refund = await Refund.findById(report.refundId);
    if (!refund) {
      refund = await Refund.findOne({ reportId: report._id }).sort({ createdAt: -1 });
    }

    bookingId = report.bookingId;
    idempotencyKey = `complaint-manual-refund:${report._id}`;
    if (refund && DEAD_REFUND_STATUSES.includes(refund.status)) {
      // A rejected/abandoned refund is final; start a new one for this complaint.
      idempotencyKey += `:after:${refund._id}`;
      await Report.updateOne({ _id: report._id, refundId: refund._id }, { $set: { refundId: null } });
      report.refundId = null;
      refund = await Refund.findOne({ idempotencyKey });
    }
    reason = note || report.category || "Complaint resolved in customer favor";
    resolvedFaultParty = normalizeFaultParty(faultParty || report.faultParty || report.againstType);
  } else {
    if (!bookingId) throw RefundError("BOOKING_NOT_FOUND", 404);
    booking = await ServiceBooking.findById(bookingId);
    if (!booking) throw RefundError("BOOKING_NOT_FOUND", 404);
    if (!isCancelledBooking(booking)) {
      throw RefundError("BOOKING_NOT_CANCELLED", 409, "Only cancelled bookings can be refunded here");
    }

    if (booking.cancellationRefundId) {
      refund = await Refund.findById(booking.cancellationRefundId);
    }
    if (!refund) {
      refund = await Refund.findOne({
        idempotencyKey: `cancellation-manual-refund:${booking._id}`,
      });
    }
    if (!refund) {
      refund = await Refund.findOne({
        bookingId: booking._id,
        reportId: null,
        rail: "manual_bank",
      }).sort({ createdAt: -1 });
    }

    const expectedPaise = toPaise(booking.cancellationRefundAmountPaise || 0);
    if (expectedPaise <= 0) {
      throw RefundError(
        "CANCELLATION_REFUND_NOT_REQUIRED",
        409,
        "This cancellation has no customer refund to record"
      );
    }
    if (amountPaise != null && Math.round(Number(amountPaise)) !== expectedPaise) {
      throw RefundError(
        "REFUND_AMOUNT_MISMATCH",
        409,
        `Cancellation refund must be ₹${paiseToRupees(expectedPaise)}`
      );
    }
    const deadRefund = refund && DEAD_REFUND_STATUSES.includes(refund.status) ? refund : null;
    if (deadRefund) refund = null;
    if (!refund && !deadRefund && !["manual_refund_required", "manual_review", "failed", "unretryable"].includes(
      String(booking.cancellationRefundStatus || "")
    )) {
      throw RefundError(
        "CANCELLATION_REFUND_NOT_REQUIRED",
        409,
        `Cancellation refund is not awaiting manual action (current: ${booking.cancellationRefundStatus || "none"})`
      );
    }

    idempotencyKey = `cancellation-manual-refund:${booking._id}`;
    if (deadRefund) idempotencyKey += `:after:${deadRefund._id}`;
    reason = note || booking.cancelReason || "Cancellation refund";
    resolvedFaultParty = "platform";
  }

  if (refund && refund.status === "processed") {
    const existingPayout = await CustomerRefundPayout.findOne({ refundId: refund._id }).lean();
    if (existingPayout && normalizeManualUtr(existingPayout.utr) === cleanUtr) {
      return { refund, payout: existingPayout, idempotent: true };
    }
    throw RefundError(
      "REFUND_ALREADY_PROCESSED",
      409,
      "This refund is already processed; a different UTR cannot be recorded"
    );
  }

  // Check the transfer details before anything is approved or deducted, so a
  // typo cannot leave a half-finished refund behind.
  parseManualTransferDate(transferDate, new Date());
  const [customerUtrClash, withdrawalUtrClash] = await Promise.all([
    CustomerRefundPayout.findOne({
      utr: cleanUtr,
      ...(refund ? { refundId: { $ne: refund._id } } : {}),
    }).select("_id").lean(),
    WithdrawalRequest.findOne({ utr: cleanUtr }).select("_id").lean(),
  ]);
  if (customerUtrClash || withdrawalUtrClash) {
    throw RefundError("UTR_ALREADY_RECORDED", 409, "This UTR is already recorded on another payout");
  }

  const payment = await latestSuccessfulPayment(bookingId);
  if (!payment) {
    throw RefundError("PAYMENT_NOT_CAPTURED", 409, "No captured payment found for this booking");
  }

  const capturedPaise = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
  const alreadyRefundedPaise = toPaise(payment.amountRefundedPaise || 0);
  // An approved refund has already reserved its own amount; don't count it twice.
  const ownReservedPaise = refund && refundReservationIsHeld(refund) ? toPaise(refund.netRefundPaise) : 0;
  const refundablePaise = Math.max(0, capturedPaise - alreadyRefundedPaise + ownReservedPaise);
  const requestedPaise =
    refundMode === "cancellation"
      ? toPaise(booking.cancellationRefundAmountPaise || 0)
      : amountPaise != null
        ? Math.round(Number(amountPaise))
        : amount != null
          ? Math.round(Number(amount) * 100)
          : refundablePaise;

  if (!Number.isFinite(requestedPaise) || requestedPaise <= 0) {
    throw RefundError("INVALID_REFUND_AMOUNT", 400, "Refund amount must be greater than zero");
  }
  if (requestedPaise > refundablePaise) {
    throw RefundError(
      "REFUND_EXCEEDS_CAPTURED",
      422,
      `Refund amount cannot exceed the refundable ₹${paiseToRupees(refundablePaise)}`
    );
  }

  if (refundMode === "complaint" && !["open", "under_review"].includes(report.status)) {
    throw RefundError(
      "COMPLAINT_NOT_OPEN",
      409,
      "Only open or under-review complaints can be refunded"
    );
  }

  if (refund) {
    if (["abandoned", "rejected"].includes(refund.status)) {
      throw RefundError(
        "REFUND_NOT_ACTIVE",
        409,
        `The linked refund is '${refund.status}' and cannot be recorded`
      );
    }
    if (refund.providerRefundId) {
      throw RefundError(
        "RAIL_AUTHORITY_AMBIGUOUS",
        409,
        "Reverse refund already has a provider id; reconcile it before recording a manual transfer"
      );
    }
    const outbox = await RefundOutbox.findOne({ refundId: refund._id }).select("status").lean();
    if (outbox && ["processing", "done"].includes(outbox.status)) {
      throw RefundError(
        "RAIL_AUTHORITY_AMBIGUOUS",
        409,
        `Reverse outbox is '${outbox.status}'; reconcile provider status before recording a manual transfer`
      );
    }
    if (toPaise(refund.netRefundPaise) !== requestedPaise) {
      throw RefundError(
        "REFUND_AMOUNT_MISMATCH",
        409,
        `An existing refund draft is for ₹${paiseToRupees(refund.netRefundPaise)}; continue with that amount`
      );
    }
    if (refund.rail !== "manual_bank") {
      refund.rail = "manual_bank";
      await refund.save();
    }
  } else {
    refund = await createRefund({
      paymentId: payment._id,
      requestedPaise,
      reason,
      faultParty: resolvedFaultParty,
      reportId: report?._id || null,
      initiatedBy: actor.userId,
      actorRole,
      note,
      idempotencyKey,
      rail: "manual_bank",
    });
  }

  if (refundMode === "cancellation") {
    await syncCancellationBooking(booking._id, refund);
  }

  const policy = await getRefundPolicy();
  const threshold = Number(policy.REFUND_DUAL_APPROVAL_ABOVE_PAISE) || 500000;
  const role = String(actorRole || "").toLowerCase();
  const canSingleStep =
    allowSingleActor === true ||
    requestedPaise <= threshold ||
    (refundMode === "complaint" && role === "owner");

  if (!canSingleStep) {
    await writeAuditLog({
      action:
        refundMode === "cancellation"
          ? "CANCELLATION_MANUAL_REFUND_REQUESTED"
          : "COMPLAINT_MANUAL_REFUND_REQUESTED",
      targetType: refundMode === "cancellation" ? "ServiceBooking" : "Report",
      targetId: refundMode === "cancellation" ? booking._id : report._id,
      actor: actor.userId,
      actorRole,
      after: {
        refundId: refund._id,
        amountPaise: requestedPaise,
        refundStatus: refund.status,
        requiresApproval: true,
      },
      reason: note,
    }).catch(() => {});
    return {
      refund,
      payout: null,
      idempotent: false,
      requiresApproval: true,
      requiresVerification: refund.status === "draft",
    };
  }

  if (refund.status === "draft") {
    refund = await verifyRefund(refund._id, actor.userId, {
      actorRole,
      note,
      allowSingleActor: true,
    });
    if (refundMode === "cancellation") await syncCancellationBooking(booking._id, refund);
  }
  if (refund.status === "verified") {
    refund = await approveRefund(refund._id, actor.userId, {
      actorRole,
      note,
      allowSingleActor: true,
    });
    if (refundMode === "cancellation") await syncCancellationBooking(booking._id, refund);
  }
  if (!["approved", "manual_review"].includes(refund.status)) {
    throw RefundError(
      "REFUND_NOT_READY",
      409,
      `Refund is in '${refund.status}' state and cannot be recorded as a manual transfer`
    );
  }

  let payout = await CustomerRefundPayout.findOne({ refundId: refund._id });
  if (!payout) {
    payout = await createPayout({ refund, destination, actor, actorRole, note });
    if (refundMode === "cancellation") await syncCancellationBooking(booking._id, refund);
  }

  if (payout.status === "pending_approval") {
    const approval = await ApprovalRequest.findOne({
      entityType: "CustomerRefundPayout",
      entityId: payout._id,
    });

    payout.status = "approved";
    payout.approvedBy = actor.userId;
    payout.approvedAt = new Date();
    if (!payout.dualApprovedBy.some((id) => String(id) === String(actor.userId))) {
      payout.dualApprovedBy.push(actor.userId);
    }
    await payout.save();

    if (approval) {
      await approveApproval({
        approvalId: approval._id,
        approvedBy: actor.userId,
        actorRole,
        note,
        allowSingleActor: true,
      });
    }
  }

  if (payout.status === "paid") {
    if (normalizeManualUtr(payout.utr) !== cleanUtr) {
      throw RefundError(
        "PAYOUT_ALREADY_PAID",
        409,
        "Customer refund payout is already paid with a different UTR"
      );
    }
    return { refund, payout, idempotent: true };
  }

  if (payout.status !== "approved") {
    throw RefundError(
      "PAYOUT_NOT_APPROVED",
      409,
      `Customer payout must be approved before recording a transfer (current: ${payout.status})`
    );
  }

  const result = await recordManualCustomerPayout({
    payoutId: payout._id,
    utr: cleanUtr,
    payoutMode: normalizedMode,
    proofUrl: cleanProof,
    transferDate,
    recordedBy: actor.userId,
    actorRole,
    note,
    allowSingleActor: true,
  });

  await writeAuditLog({
    action:
      refundMode === "cancellation"
        ? "CANCELLATION_MANUAL_REFUND_RECORDED"
        : "COMPLAINT_MANUAL_REFUND_RECORDED",
    targetType: refundMode === "cancellation" ? "ServiceBooking" : "Report",
    targetId: refundMode === "cancellation" ? booking._id : report._id,
    actor: actor.userId,
    actorRole,
    after: {
      refundId: result.refund._id,
      payoutId: result.payout._id,
      amountPaise: result.refund.netRefundPaise,
      utr: cleanUtr,
      payoutMode: normalizedMode,
      singleActorOverride: Boolean(canSingleStep),
    },
    reason: note,
  }).catch(() => {});

  return { refund: result.refund, payout: result.payout, idempotent: result.idempotent };
};

export const recordComplaintManualRefund = async (args = {}) =>
  recordManualRefund({ ...args, mode: "complaint" });

export const recordCancellationManualRefund = async (args = {}) =>
  recordManualRefund({ ...args, mode: "cancellation" });
