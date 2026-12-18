import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import Payment from "../Schemas/Payment.js";
import Refund from "../Schemas/Refund.js";
import Report from "../Schemas/Report.js";
import CreditNote from "../Schemas/CreditNote.js";
import PlatformLedgerEntry from "../Schemas/PlatformLedgerEntry.js";
import RefundOutbox from "../Schemas/RefundOutbox.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import ApprovalRequest from "../Schemas/ApprovalRequest.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import Quotation from "../Schemas/Quotation.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";

import { postLedgerEntry } from "./ledger.js";
import { writeAuditLog } from "./audit.js";
import {
  getRefundPolicy,
  computeMdrLossPaise,
  isGstRecoverable,
  computeGstDeadline,
  defaultFaultParty,
} from "./refundPolicy.js";
import { applyClawback, reverseClawback } from "./refundClawback.js";
import { releaseOnResolution, restoreFinancialProtectionForReopen } from "./complaintFreeze.js";
import { createRazorpayRefund, fetchRazorpayRefund } from "./razorpay.js";
import { getIo } from "./ioAccess.js";
import { sendPushNotification } from "./sendNotification.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "./socketConstants.js";
import { toPaise, paiseToRupees } from "./money.js";
import { transition, REFUND_TRANSITIONS } from "./stateMachine.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";
import {
  requestApproval,
  verifyApproval,
  approveApproval,
  rejectApproval,
  markApprovalExecuted,
} from "../Services/approvalService.js";

const RefundError = (code, statusCode, message) => {
  const e = new Error(message || code);
  e.code = code;
  e.statusCode = statusCode;
  return e;
};

const MANUAL_REFUND_MODES = ["NEFT", "IMPS", "RTGS", "UPI"];
const MANUAL_UTR_RE = /^[A-Z0-9]{8,30}$/;
const normalizeManualUtr = (value) => String(value || "").trim().toUpperCase();
const HTTP_URL_RE = /^https?:\/\/\S+$/i;

const utcDayStart = (date) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

const IST_OFFSET_MS = 330 * 60 * 1000;

export const parseManualTransferDate = (value, now) => {
  if (!value) return { transferAt: now, dateOnly: false };
  const text = String(value).trim();
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnlyMatch) {
    const [, year, month, day] = dateOnlyMatch;
    const dayStart = new Date(
      Date.UTC(Number(year), Number(month) - 1, Number(day), 0, 0, 0, 0)
    );
    if (Number.isNaN(dayStart.getTime())) {
      throw RefundError("INVALID_TRANSFER_DATE", 400, "transferDate must be a valid date");
    }
    // The date is an Indian calendar day: after midnight IST it is still the
    // previous day in UTC, so allow the +05:30 offset.
    if (dayStart.getTime() > now.getTime() + IST_OFFSET_MS) {
      throw RefundError("INVALID_TRANSFER_DATE", 400, "transferDate cannot be in the future");
    }
    return {
      transferAt: new Date(
        Date.UTC(Number(year), Number(month) - 1, Number(day), 23, 59, 59, 999)
      ),
      dateOnly: true,
    };
  }

  const transferAt = new Date(text);
  if (Number.isNaN(transferAt.getTime())) {
    throw RefundError("INVALID_TRANSFER_DATE", 400, "transferDate must be a valid date");
  }
  if (transferAt.getTime() > now.getTime()) {
    throw RefundError("INVALID_TRANSFER_DATE", 400, "transferDate cannot be in the future");
  }
  return { transferAt, dateOnly: false };
};

const runTxn = async (fn, meta = {}) => {
  let session;
  try {
    session = await mongoose.startSession();
    return await session.withTransaction(() => fn(session));
  } catch (e) {
    if (/replica set|Transaction|mongos/.test(String(e?.message || ""))) {
      // 3A-3: previously SILENT non-transactional fallback. Standalone/dev
      // continuity is preserved (atomic reserve + idempotent keys still hold
      // per-operation), but the downgrade is now LOUD and actionable via the
      // existing reconciliation-exception contract — consistent with the
      // settlement standalone fallback (warn + verify + reconcile). Production
      // MUST run a replica set; every fallback instance is surfaced.
      console.error(
        `[Refund] NON-TRANSACTIONAL fallback for ${meta.op || "refund-op"} — replica set required for atomicity`
      );
      try {
        const { raiseReconciliationException } = await import("./paymentTransitions.js");
        await raiseReconciliationException({
          code: "REFUND_NON_TRANSACTIONAL_FALLBACK",
          severity: "critical",
          details: { op: meta.op || "refund-op", ...(meta.details || {}) },
        });
      } catch (raiseErr) {
        console.error("[Refund] fallback exception surfacing failed:", raiseErr?.message || raiseErr);
      }
      return await fn(null);
    }
    throw e;
  } finally {
    if (session) session.endSession();
  }
};

const getBookingParties = async (bookingId, itemType) => {
  if (itemType === "product") {
    try {
      const pb = await ProductBooking.findById(bookingId).lean();
      if (pb) return { technicianId: null, customerId: pb.userId || pb.customerId || null };
    } catch {}
  }
  const sb = await ServiceBooking.findById(bookingId).lean();
  if (sb) return { technicianId: sb.technicianId || null, customerId: sb.customerId || sb.userId || null };
  return { technicianId: null, customerId: null };
};

const emit = (roomId, event, payload) => {
  try {
    const io = getIo();
    if (io && roomId) io.to(roomId).emit(event, payload);
  } catch {}
};

const push = async (recipientId, title, body, data, opts) => {
  try {
    await sendPushNotification(recipientId, { title, body, data }, opts);
  } catch {}
};

/**
 * H9/H10: conditional, idempotent reservation release.
 * Decrements Payment.amountRefundedPaise ONLY when at least `netPaise` is
 * currently reserved ($gte guard), so racing failure paths (executeRefund,
 * worker catch, reconcile, webhook) cannot double-release below zero or
 * hand the same reserved amount to two retries.
 * @returns {boolean} true if the release was applied.
 */
export const releaseRefundReservation = async (paymentId, netPaise, session = null) => {
  const net = toPaise(netPaise || 0);
  if (!paymentId || !(net > 0)) return false;
  const res = await Payment.updateOne(
    { _id: paymentId, amountRefundedPaise: { $gte: net } },
    { $inc: { amountRefundedPaise: -net } },
    session ? { session } : {}
  );
  return (res.modifiedCount || 0) > 0;
};

// A hold is active either because this version marked it explicitly, or
// because the document predates the hold fields (legacy approved refund with
// side effects applied but neither settled nor released). This keeps the new
// exactly-once semantics safe while old in-flight refunds are drained.
// Refunds the system raised itself (cancellations) have no human maker, so the
// Owner may take one through every step. Staff-raised refunds still need
// different people.
const ownerMayActAlone = (doc, actorRole) =>
  !doc?.initiatedBy && String(actorRole || "").toLowerCase() === "owner";

export const refundReservationIsHeld = (refund) =>
  Boolean(refund?.reservationHeld) ||
  (Boolean(refund?.sideEffectsApplied) &&
    !refund?.reservationSettledAt &&
    !refund?.reservationReleasedAt);

export const refundClawbackIsHeld = (refund) =>
  toPaise(refund?.clawbackRequiredPaise || 0) > 0 &&
  (Boolean(refund?.clawbackHeld) ||
    (Boolean(refund?.sideEffectsApplied) &&
      !refund?.clawbackSettledAt &&
      !refund?.clawbackReversedAt));

/**
 * Verify that the refund's payment ceiling reservation and (when required)
 * technician clawback are still held before a manual bank transfer is recorded.
 */
export const ensureRefundFundsHeld = async (refundIdOrDoc, { session = null } = {}) => {
  const refund =
    typeof refundIdOrDoc === "object" && refundIdOrDoc?._id
      ? refundIdOrDoc
      : await Refund.findById(refundIdOrDoc)
          .session(session || null)
          .lean();
  if (!refund) throw RefundError("REFUND_NOT_FOUND", 404);
  if (!refundReservationIsHeld(refund)) {
    throw RefundError(
      "REFUND_FUNDS_NOT_HELD",
      409,
      "Refund reservation is not held; settle or re-establish the refund hold before recording a transfer"
    );
  }
  const payment = await Payment.findById(refund.paymentId)
    .select("amountRefundedPaise capturedAmountPaise totalAmountPaise")
    .session(session || null)
    .lean();
  if (!payment) throw RefundError("PAYMENT_NOT_FOUND", 404);
  const heldPaise = toPaise(payment.amountRefundedPaise || 0);
  if (heldPaise < toPaise(refund.netRefundPaise || 0)) {
    throw RefundError(
      "REFUND_FUNDS_NOT_HELD",
      409,
      "Payment refund ceiling does not contain this refund's reserved amount"
    );
  }
  if (
    toPaise(refund.clawbackRequiredPaise || 0) > 0 &&
    !refundClawbackIsHeld(refund)
  ) {
    throw RefundError(
      "REFUND_CLAWBACK_NOT_HELD",
      409,
      "Technician clawback is no longer held for this refund"
    );
  }
  return { refund, payment };
};

/**
 * Confirmed completion: settle (not release) both holds. The payment's
 * amountRefundedPaise stays permanently incremented — it is the cumulative
 * refunded ceiling. Only an explicit abandonment may release it.
 */
export const settleRefundHolds = (refund, now = new Date()) => {
  if (!refund) return refund;
  refund.reservationHeld = false;
  if (!refund.reservationSettledAt) refund.reservationSettledAt = now;
  if (toPaise(refund.clawbackRequiredPaise || 0) > 0) {
    refund.clawbackHeld = false;
    if (!refund.clawbackSettledAt) refund.clawbackSettledAt = now;
  }
  return refund;
};

const syncCancellationRefundStatus = async ({ bookingId, refundId, status }) => {
  if (!bookingId || !refundId) return;
  try {
    const { syncCancellationRefundStatus: sync } = await import("./cancellationSettlement.js");
    await sync({ bookingId, refundId, status });
  } catch (e) {
    console.error(`[Refund] cancellation status sync failed for ${refundId}: ${e?.message || e}`);
  }
};

const markPaymentRefundedIfFullySettled = async (paymentId, session = null) => {
  const payment = await Payment.findById(paymentId)
    .select("capturedAmountPaise totalAmountPaise itemType bookingId")
    .session(session || null)
    .lean();
  if (!payment) return false;
  const captured = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
  const pipeline = Refund.aggregate([
    { $match: { paymentId: new mongoose.Types.ObjectId(paymentId), status: "processed" } },
    { $group: { _id: null, settledPaise: { $sum: "$netRefundPaise" } } },
  ]);
  const rows = await (session ? pipeline.session(session) : pipeline);
  const settledPaise = toPaise(rows?.[0]?.settledPaise || 0);
  if (settledPaise < captured) return false;
  const opts = session ? { session } : {};
  await Payment.updateOne(
    { _id: paymentId, status: "success" },
    { $set: { status: "refunded" } },
    opts
  );
  if (payment.itemType === "product" && payment.bookingId) {
    try {
      const pb = await ProductBooking.findById(payment.bookingId)
        .select("quotationId quoteRequestId status")
        .session(session || null)
        .lean();
      await ProductBooking.updateOne(
        { _id: payment.bookingId, paymentStatus: { $ne: "refunded" } },
        { $set: { paymentStatus: "refunded" } },
        opts
      );
      if (pb?.quotationId) {
        await Quotation.updateOne(
          { _id: pb.quotationId, paymentStatus: { $ne: "refunded" } },
          { $set: { paymentStatus: "refunded" } },
          opts
        );
      }
      emit(SOCKET_ROOMS.ADMIN_DASHBOARD, SOCKET_EVENTS.PRODUCT_BOOKING_CHANGED, {
        action: "refunded",
        bookingId: String(payment.bookingId),
        quotationId: pb?.quotationId ? String(pb.quotationId) : null,
        requestId: pb?.quoteRequestId ? String(pb.quoteRequestId) : null,
        status: pb?.status || "active",
        paymentStatus: "refunded",
      });
    } catch (e) {
      console.error(`[Refund] product booking sync failed for payment ${paymentId}: ${e?.message || e}`);
    }
  }
  return true;
};

/**
 * Claim and release this specific refund's payment reservation exactly once.
 * The Refund document is the mutex: a second caller cannot release the same
 * amount even when reconciliation / worker / webhook paths race.
 */
const releaseRefundReservationFor = async (refund, session = null) => {
  if (!refund?._id) return false;
  if (refund.reservationReleasedAt || refund.reservationSettledAt) return false;
  if (!refundReservationIsHeld(refund)) return false;
  const now = new Date();
  const opts = session ? { session } : {};
  const claimed = await Refund.findOneAndUpdate(
    {
      _id: refund._id,
      reservationReleasedAt: null,
      reservationSettledAt: null,
      $or: [
        { reservationHeld: true },
        { reservationHeld: { $exists: false }, sideEffectsApplied: true },
      ],
    },
    { $set: { reservationHeld: false, reservationReleasedAt: now } },
    { returnDocument: "after", ...opts }
  );
  if (!claimed) return false;

  const released = await releaseRefundReservation(
    refund.paymentId,
    refund.netRefundPaise,
    session
  );
  if (!released) {
    // Roll the claim back so a later correct release attempt is not blocked.
    await Refund.updateOne(
      { _id: refund._id, reservationReleasedAt: now },
      { $set: { reservationHeld: true, reservationReleasedAt: null } },
      opts
    );
    return false;
  }
  refund.reservationHeld = false;
  refund.reservationReleasedAt = now;
  return true;
};

const releaseRefundClawbackFor = async (refund, session = null) => {
  if (!refund?._id || !refundClawbackIsHeld(refund)) return false;
  await reverseClawback({
    technicianId: refund.technicianId,
    refundId: refund._id,
    session,
  });
  refund.clawbackHeld = false;
  refund.clawbackReversedAt = new Date();
  return true;
};

export const releaseRefundHolds = async (refund, { session = null } = {}) => {
  if (!refund) return { reservationReleased: false, clawbackReversed: false };
  const reservationReleased = await releaseRefundReservationFor(refund, session);
  const clawbackReversed = await releaseRefundClawbackFor(refund, session);
  return { reservationReleased, clawbackReversed };
};

export const computeRefundAllocation = async ({
  paymentId,
  requestedPaise = 0,
  reason,
  faultParty,
  materialCostPaise = 0,
  sharePct = 100,
  speed = "normal",
  policy,
}) => {
  const p = await Payment.findById(paymentId).lean();
  if (!p) throw RefundError("PAYMENT_NOT_FOUND", 404);
  const policyObj = policy || (await getRefundPolicy());
  const captured = toPaise(p.capturedAmountPaise ?? p.totalAmountPaise);
  const already = toPaise(p.amountRefundedPaise || 0);
  const refundable = captured - already;
  if (refundable <= 0) throw RefundError("ALREADY_FULLY_REFUNDED", 409);

  let net = Math.min(toPaise(requestedPaise) || captured, refundable) - toPaise(materialCostPaise || 0);
  net = Math.max(net, 0);

  const total = toPaise(p.totalAmountPaise) || 1;
  const fp = faultParty || defaultFaultParty(reason);
  let clawbackRequired = 0;
  if (fp === "technician" || fp === "shared") {
    const techShare = toPaise(p.technicianAmountPaise) / total;
    clawbackRequired = Math.round(net * techShare * (sharePct / 100));
  }
  const commissionReversed = Math.round(net * (toPaise(p.commissionAmountPaise) / total));
  const mdrLoss = computeMdrLossPaise(net, policyObj);
  const processingFee = speed === "optimum" ? toPaise(policyObj.INSTANT_REFUND_FEE_PAISE || 0) : 0;
  const gstRecoverable = isGstRecoverable(p.createdAt);

  const isProductPayment = p.itemType === "product" || p.itemType === "quotation";
  const basePaise = Math.round(net * (toPaise(p.baseAmountPaise) / total));
  const gstPaise = Math.round(net * (toPaise(p.gstAmountPaise) / total));
  const tipPaise = Math.round(net * (toPaise(p.tipAmountPaise) / total));
  const breakdown = {
    basePaise: isProductPayment ? 0 : basePaise,
    gstPaise,
    tipPaise,
    productPaise: isProductPayment ? Math.max(net - gstPaise - tipPaise, 0) : 0,
  };

  return {
    captured,
    refundable,
    netRefundPaise: net,
    clawbackRequiredPaise: clawbackRequired,
    commissionReversedPaise: commissionReversed,
    mdrLossPaise: mdrLoss,
    processingFeePaise: processingFee,
    gstRecoverable,
    breakdown,
    faultParty: fp,
  };
};

export const previewRefund = async ({ paymentId, requestedPaise, reason, faultParty, materialCostPaise = 0, sharePct = 100, speed = "normal" }) => {
  const policy = await getRefundPolicy();
  const alloc = await computeRefundAllocation({
    paymentId,
    requestedPaise,
    reason,
    faultParty,
    materialCostPaise,
    sharePct,
    speed,
    policy,
  });

  let reserveAvail = 0;
  let availAvail = 0;
  const parties = await getBookingParties(
    (await Payment.findById(paymentId).lean())?.bookingId,
    (await Payment.findById(paymentId).lean())?.itemType
  );
  if (parties.technicianId) {
    const tech = await TechnicianProfile.findById(parties.technicianId)
      .select("reserveBalancePaise availableBalancePaise outstandingDuesPaise")
      .lean();
    reserveAvail = tech?.reserveBalancePaise || 0;
    availAvail = tech?.availableBalancePaise || 0;
  }
  const fromReserve = Math.min(reserveAvail, alloc.clawbackRequiredPaise);
  const fromAvail = Math.min(availAvail, alloc.clawbackRequiredPaise - fromReserve);
  const toDues = Math.max(alloc.clawbackRequiredPaise - fromReserve - fromAvail, 0);

  return {
    ...alloc,
    clawbackPlan: { fromReservePaise: fromReserve, fromAvailablePaise: fromAvail, toDuesPaise: toDues },
    gstDeadline: computeGstDeadline((await Payment.findById(paymentId).lean())?.createdAt),
  };
};

export const createRefund = async ({
  paymentId,
  requestedPaise,
  reason,
  faultParty,
  materialCostPaise = 0,
  sharePct = 100,
  speed = "normal",
  reportId = null,
  initiatedBy = null,
  actorRole = "Admin",
  note = null,
  idempotencyKey = null,
  autoProcess = false,
  rail = null,
}) => {
  // H9: request-level dedupe — retried calls carrying the same
  // Idempotency-Key return the original refund instead of creating a duplicate.
  if (idempotencyKey) {
    const existing = await Refund.findOne({ idempotencyKey }).lean();
    if (existing) return existing;
  }
  const policy = await getRefundPolicy();
  const alloc = await computeRefundAllocation({
    paymentId,
    requestedPaise,
    reason,
    faultParty,
    materialCostPaise,
    sharePct,
    speed,
    policy,
  });

  const refund = await runTxn(async (session) => {
    const opts = session ? { session } : {};
    const payment = await Payment.findById(paymentId).session(session);
    if (!payment) throw RefundError("PAYMENT_NOT_FOUND", 404);
    if (payment.status !== "success") throw RefundError("PAYMENT_NOT_CAPTURED", 422);

    const captured = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
    const already = toPaise(payment.amountRefundedPaise || 0);
    const refundable = captured - already;
    if (alloc.netRefundPaise > refundable || alloc.netRefundPaise <= 0) {
      throw RefundError("REFUND_EXCEEDS_CAPTURED", 422);
    }

    const requiresDualApproval = alloc.netRefundPaise > policy.REFUND_DUAL_APPROVAL_ABOVE_PAISE;
    const parties = await getBookingParties(payment.bookingId, payment.itemType);
    const idem = idempotencyKey || `refund:${paymentId}:${randomUUID()}`;
    const refundObjectId = new mongoose.Types.ObjectId();

    // Complaint refunds are settled manually (bank/UPI + UTR) — never through
    // the gateway. Callers may still explicitly request the legacy reverse
    // rail for non-complaint flows/tests.
    const resolvedRail =
      rail ||
      (reportId
        ? "manual_bank"
        : payment.provider === "razorpay" && payment.providerPaymentId
          ? "razorpay_reverse"
          : "manual_bank");

    // Linkage guard + atomic report claim. This is the mutex that prevents two
    // concurrent refund drafts from being created against the same complaint.
    if (reportId) {
      const report = await Report.findById(reportId).session(session);
      if (!report) throw RefundError("REPORT_NOT_FOUND", 404);
      if (!["open", "under_review"].includes(report.status)) {
        throw RefundError("REPORT_ALREADY_RESOLVED", 409, "Complaint is not open for a refund draft");
      }
      if (String(report.bookingId) !== String(payment.bookingId)) {
        throw RefundError("REFUND_REPORT_MISMATCH", 422, "Complaint does not belong to this payment's booking");
      }
      if (report.bookingType && payment.itemType && report.bookingType !== payment.itemType) {
        throw RefundError("REFUND_REPORT_MISMATCH", 422, "Complaint booking type does not match the payment");
      }
      if (
        report.customerId &&
        parties.customerId &&
        String(report.customerId) !== String(parties.customerId)
      ) {
        throw RefundError("REFUND_REPORT_MISMATCH", 422, "Complaint customer does not match the payment");
      }
      if (report.refundId && String(report.refundId) !== String(refundObjectId)) {
        throw RefundError("REFUND_ALREADY_ACTIVE", 409, "Another refund is already active for this complaint");
      }
      const claimed = await Report.findOneAndUpdate(
        {
          _id: reportId,
          status: { $in: ["open", "under_review"] },
          $or: [{ refundId: null }, { refundId: { $exists: false } }],
        },
        {
          $set: {
            subStatus: "pending_approval",
            refundId: refundObjectId,
            refundAmountPaise: alloc.netRefundPaise,
            refundAmount: paiseToRupees(alloc.netRefundPaise),
          },
        },
        { returnDocument: "after", ...opts }
      );
      if (!claimed) {
        throw RefundError("REFUND_ALREADY_ACTIVE", 409, "Another refund is already active for this complaint");
      }
    }

    // Draft-only creation: ZERO financial side effects occur here.
    // Clawback, ceiling reservation, ledger entries, credit note, and complaint
    // resolution are applied ONLY when an authorized approver approves the refund.
    const [ref] = await Refund.create(
      [
        {
          _id: refundObjectId,
          paymentId,
          bookingId: payment.bookingId,
          bookingType: payment.itemType,
          customerId: parties.customerId,
          technicianId: parties.technicianId,
          refundClass: faultParty && faultParty !== "platform" ? "adjudication" : "restitution",
          reason,
          faultParty: alloc.faultParty,
          sharePct,
          reportId,
          initiatedBy,
          approvedBy: null,
          grossPaise: alloc.netRefundPaise,
          breakdown: alloc.breakdown,
          materialCostPaise: toPaise(materialCostPaise || 0),
          netRefundPaise: alloc.netRefundPaise,
          clawbackRequiredPaise: alloc.clawbackRequiredPaise,
          commissionReversedPaise: alloc.commissionReversedPaise,
          mdrLossPaise: alloc.mdrLossPaise,
          processingFeePaise: alloc.processingFeePaise,
          gstRecoverable: alloc.gstRecoverable,
          rail: resolvedRail,
          speed,
          autoProcess: Boolean(autoProcess && !initiatedBy && resolvedRail === "razorpay_reverse"),
          idempotencyKey: idem,
          status: "draft",
          awaitingApproval: false,
          sideEffectsApplied: false,
          createdAt: new Date(),
        },
      ],
      opts
    );

    const approval = await requestApproval({
      type: "refund",
      entityType: "Refund",
      entityId: ref._id,
      amountPaise: alloc.netRefundPaise,
      requestedBy: initiatedBy,
      actorRole: initiatedBy ? actorRole : "System",
      requiresDualApproval,
      note,
      metadata: { paymentId: String(paymentId), reportId: reportId ? String(reportId) : null },
      session,
    });
    ref.approvalRequestId = approval._id;
    await ref.save(opts);

    await writeAuditLog({
      action: "REFUND_DRAFT_CREATED",
      targetType: "Refund",
      targetId: ref._id,
      actor: initiatedBy,
      actorRole: initiatedBy ? actorRole : "System",
      after: {
        status: "draft",
        netRefundPaise: alloc.netRefundPaise,
        clawbackRequiredPaise: alloc.clawbackRequiredPaise,
        faultParty: alloc.faultParty,
        requiresDualApproval,
        reason,
      },
      reason: note,
      session,
    });

    return ref;
  }, { op: "createRefund", details: { paymentId: String(paymentId) } });

  return refund;
};

export const verifyRefund = async (refundId, verifiedBy, { note = null, actorRole = "Admin", allowSystemActor = false, allowSingleActor = false } = {}) => {
  if (!verifiedBy && !allowSystemActor) throw RefundError("VERIFIER_REQUIRED", 401);

  return runTxn(async (session) => {
    const opts = session ? { session } : {};
    const refund = await Refund.findById(refundId).session(session);
    if (!refund) throw RefundError("REFUND_NOT_FOUND", 404);

    if (!allowSingleActor) {
      assertDistinctActors(
        [["Verifier", verifiedBy, "Maker", refund.initiatedBy]],
        "Refund verifier cannot be the same user who created the draft"
      );
    }

    const prev = refund.status;
    transition(refund, "status", REFUND_TRANSITIONS, "verified");
    refund.verifiedBy = verifiedBy;
    refund.verifiedAt = new Date();
    refund.awaitingApproval = true;
    await refund.save(opts);

    if (refund.approvalRequestId) {
      await verifyApproval({
        approvalId: refund.approvalRequestId,
        verifiedBy,
        actorRole,
        note,
        session,
        allowSingleActor,
      });
    }

    await writeAuditLog({
      action: "REFUND_VERIFIED",
      targetType: "Refund",
      targetId: refund._id,
      actor: verifiedBy,
      actorRole,
      before: { status: prev },
      after: { status: "verified" },
      reason: note,
      session,
    });

    return refund;
  }, { op: "verifyRefund", details: { refundId: String(refundId) } });
};

export const approveRefund = async (refundId, approvedBy, { note = null, actorRole = "Owner", allowSystemActor = false, allowSingleActor = false } = {}) => {
  if (!approvedBy && !allowSystemActor) throw RefundError("APPROVER_REQUIRED", 401);

  const policy = await getRefundPolicy();

  const refund = await runTxn(async (session) => {
    const opts = session ? { session } : {};
    const doc = await Refund.findById(refundId).session(session);
    if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);

    const solo = allowSingleActor || ownerMayActAlone(doc, actorRole);
    if (!solo) {
      assertDistinctActors(
        [
          ["Approver", approvedBy, "Maker", doc.initiatedBy],
          ["Approver", approvedBy, "Verifier", doc.verifiedBy],
        ],
        "Refund approver must be distinct from the draft creator and verifier"
      );
    }

    const needsHigherApprover = doc.netRefundPaise > policy.REFUND_DUAL_APPROVAL_ABOVE_PAISE;
    if (needsHigherApprover && !["owner", "finance_approver"].includes(String(actorRole || "").toLowerCase())) {
      throw RefundError("DUAL_APPROVAL_REQUIRED", 403, "Refunds above threshold require Owner or Finance Approver sign-off");
    }

    const prev = doc.status;
    transition(doc, "status", REFUND_TRANSITIONS, "approved");

    const payment = await Payment.findById(doc.paymentId).session(session);
    if (!payment) throw RefundError("PAYMENT_NOT_FOUND", 404);
    if (payment.status !== "success") throw RefundError("PAYMENT_NOT_CAPTURED", 422);

    const captured = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
    const reserved = await Payment.findOneAndUpdate(
      {
        _id: doc.paymentId,
        status: "success",
        $expr: { $lte: [{ $add: ["$amountRefundedPaise", doc.netRefundPaise] }, captured] },
      },
      { $inc: { amountRefundedPaise: doc.netRefundPaise } },
      { returnDocument: "after", ...opts }
    );
    if (!reserved) throw RefundError("REFUND_EXCEEDS_CAPTURED", 422);
    doc.reservationHeld = true;
    doc.reservationHeldAt = new Date();

    if (doc.clawbackRequiredPaise > 0 && doc.technicianId) {
      const r = await applyClawback({
        technicianId: doc.technicianId,
        refundId: doc._id,
        amountPaise: doc.clawbackRequiredPaise,
        session,
      });
      doc.clawbackAppliedPaise = r.appliedReserve + r.appliedAvailable;
      doc.clawbackFromReservePaise = r.appliedReserve;
      doc.clawbackToDuesPaise = r.toDues;
      doc.clawbackHeld = true;
      doc.clawbackAppliedAt = new Date();
      doc.clawbackAttempts = (doc.clawbackAttempts || 0) + 1;
    }

    await postLedgerEntry({
      type: "customer_refund",
      direction: "debit",
      amountPaise: doc.netRefundPaise,
      idempotencyKey: `refund:${doc._id}:ledger:customer`,
      refs: { bookingId: payment.bookingId, paymentId: doc.paymentId, technicianId: doc.technicianId },
      description: `Customer refund (${doc.reason})`,
      session,
    });
    if (doc.commissionReversedPaise > 0) {
      await postLedgerEntry({
        type: "commission_reversal",
        direction: "debit",
        amountPaise: doc.commissionReversedPaise,
        idempotencyKey: `refund:${doc._id}:ledger:commission`,
        refs: { bookingId: payment.bookingId, paymentId: doc.paymentId },
        description: "Platform commission reversed on refund",
        session,
      });
    }
    await postLedgerEntry({
      type: "mdr_loss",
      direction: "debit",
      amountPaise: doc.mdrLossPaise,
      idempotencyKey: `refund:${doc._id}:ledger:mdr`,
      refs: { bookingId: payment.bookingId, paymentId: doc.paymentId },
      description: "Non-recoverable gateway MDR on refunded payment",
      session,
    });
    if (doc.processingFeePaise > 0) {
      await postLedgerEntry({
        type: "refund_processing_fee",
        direction: "debit",
        amountPaise: doc.processingFeePaise,
        idempotencyKey: `refund:${doc._id}:ledger:processing`,
        refs: { bookingId: payment.bookingId, paymentId: doc.paymentId },
        description: "Instant refund processing fee",
        session,
      });
    }

    const deadline = computeGstDeadline(payment.createdAt);
    const [cn] = await CreditNote.create(
      [
        {
          refundId: doc._id,
          creditNoteNumber: `CN-${new Date().getFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`,
          taxableValuePaise: doc.breakdown?.basePaise || 0,
          cgstPaise: Math.round((doc.breakdown?.gstPaise || 0) / 2),
          sgstPaise: Math.round((doc.breakdown?.gstPaise || 0) / 2),
          totalPaise: doc.netRefundPaise,
          issuedAt: new Date(),
          gstReturnPeriod: null,
          declared: false,
          deadline,
        },
      ],
      opts
    );
    doc.creditNoteId = cn._id;
    doc.approvedBy = approvedBy;
    doc.approvedAt = new Date();
    doc.awaitingApproval = false;
    doc.sideEffectsApplied = true;
    await doc.save(opts);

    // Payment.status becomes "refunded" only when the refund is confirmed
    // settled (gateway success or recorded manual bank transfer). Approval
    // merely holds the ceiling, so a later provider failure cannot leave the
    // payment looking fully refunded.

    if (doc.approvalRequestId) {
      await approveApproval({
        approvalId: doc.approvalRequestId,
        approvedBy,
        actorRole,
        note,
        session,
        allowSingleActor: solo,
      });
    }

    // Manual-bank refunds stay unresolved until the UTR is actually recorded;
    // the gateway reverse rail keeps its historical resolve-on-approval flow.
    if (doc.reportId && doc.rail !== "manual_bank") {
      await Report.updateOne(
        { _id: doc.reportId, status: { $in: ["open", "under_review"] } },
        {
          $set: {
            status: "resolved_refunded",
            subStatus: "none",
            resolutionType: "refunded",
            reviewedBy: approvedBy,
            reviewedAt: new Date(),
            refundId: doc._id,
            refundAmountPaise: doc.netRefundPaise,
            refundAmount: paiseToRupees(doc.netRefundPaise),
            resolvedAt: new Date(),
          },
        },
        opts
      );
      await releaseOnResolution({ bookingId: doc.bookingId, reportId: doc.reportId, session });
    }

    await writeAuditLog({
      action: "REFUND_APPROVED",
      targetType: "Refund",
      targetId: doc._id,
      actor: approvedBy,
      actorRole,
      before: { status: prev },
      after: {
        status: "approved",
        netRefundPaise: doc.netRefundPaise,
        clawbackAppliedPaise: doc.clawbackAppliedPaise,
        sideEffectsApplied: true,
      },
      reason: note,
      session,
    });

    return doc;
  }, { op: "approveRefund", details: { refundId: String(refundId) } });

  return refund;
};

export const rejectRefund = async (refundId, rejectedBy, { reason = null, actorRole = "Admin" } = {}) => {
  if (!rejectedBy) throw RefundError("REJECTOR_REQUIRED", 401);
  if (!reason || !String(reason).trim()) throw RefundError("REJECTION_REASON_REQUIRED", 400, "Rejection reason is required");

  return runTxn(async (session) => {
    const opts = session ? { session } : {};
    const doc = await Refund.findById(refundId).session(session);
    if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);

    if (!["draft", "verified"].includes(doc.status)) {
      throw RefundError("INVALID_STATE_TRANSITION", 409, `Only draft or verified refunds can be rejected (current: ${doc.status})`);
    }

    const prev = doc.status;
    transition(doc, "status", REFUND_TRANSITIONS, "rejected");
    doc.rejectedBy = rejectedBy;
    doc.rejectedAt = new Date();
    doc.rejectionReason = String(reason).trim();
    doc.awaitingApproval = false;

    if (doc.sideEffectsApplied) {
      await releaseRefundHolds(doc, { session });
      doc.sideEffectsApplied = false;
    }

    await doc.save(opts);

    if (doc.approvalRequestId) {
      await rejectApproval({
        approvalId: doc.approvalRequestId,
        rejectedBy,
        actorRole,
        reason: doc.rejectionReason,
        session,
      });
    }

    if (doc.reportId) {
      await Report.updateOne(
        { _id: doc.reportId, refundId: doc._id, status: { $in: ["open", "under_review"] } },
        { $set: { subStatus: "none", refundId: null } },
        opts
      );
    }

    await writeAuditLog({
      action: "REFUND_REJECTED",
      targetType: "Refund",
      targetId: doc._id,
      actor: rejectedBy,
      actorRole,
      before: { status: prev },
      after: { status: "rejected", reason: doc.rejectionReason },
      reason: doc.rejectionReason,
      session,
    });

    return doc;
  }, { op: "rejectRefund", details: { refundId: String(refundId) } });
};

const ABANDONABLE_REFUND_STATUSES = [
  "approved",
  "pending_execution",
  "failed",
  "manual_review",
  "unrefundable_source",
];

const ABANDONMENT_LEDGER_STEPS = [
  { step: "customer", type: "customer_refund", amountKey: "netRefundPaise" },
  { step: "commission", type: "commission_reversal", amountKey: "commissionReversedPaise" },
  { step: "mdr", type: "mdr_loss", amountKey: "mdrLossPaise" },
  { step: "processing", type: "refund_processing_fee", amountKey: "processingFeePaise" },
];

const assertRefundAbandonable = async (doc, session) => {
  if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);
  if (doc.status === "abandoned") return;
  if (!ABANDONABLE_REFUND_STATUSES.includes(doc.status)) {
    throw RefundError(
      "REFUND_NOT_ABANDONABLE",
      409,
      `Refund is in '${doc.status}' state and cannot be abandoned`
    );
  }
  if (doc.providerRefundId || doc.manualReference) {
    throw RefundError(
      "REFUND_ALREADY_SETTLED",
      409,
      "Refund has a provider/manual settlement reference and cannot be abandoned"
    );
  }
  const payment = await Payment.findById(doc.paymentId).session(session || null);
  if (!payment) throw RefundError("PAYMENT_NOT_FOUND", 404);
  if (payment.status === "refunded") {
    throw RefundError("PAYMENT_ALREADY_REFUNDED", 409, "Payment is already fully refunded");
  }

  const outbox = await RefundOutbox.findOne({ refundId: doc._id })
    .session(session || null)
    .lean();
  if (outbox?.status === "processing") {
    throw RefundError(
      "REFUND_IN_FLIGHT",
      409,
      "Refund outbox is processing; reconcile the provider attempt before abandoning"
    );
  }

  const payout = await CustomerRefundPayout.findOne({ refundId: doc._id })
    .session(session || null)
    .lean();
  if (payout && ["paid", "processing"].includes(payout.status)) {
    throw RefundError(
      "REFUND_ALREADY_SETTLED",
      409,
      `Customer refund payout is '${payout.status}' and cannot be abandoned`
    );
  }

  const creditNote = await CreditNote.findOne({ refundId: doc._id })
    .session(session || null)
    .lean();
  if (creditNote?.declared) {
    throw RefundError(
      "CREDIT_NOTE_DECLARED",
      409,
      "Credit Note is already declared; correct it through the GST reversal workflow"
    );
  }

  if (doc.reportId) {
    const report = await Report.findById(doc.reportId)
      .select("appeal")
      .session(session || null)
      .lean();
    if (report?.appeal?.status === "pending") {
      throw RefundError(
        "APPEAL_PENDING",
        409,
        "An appeal is pending on the linked complaint; resolve it before abandoning the refund"
      );
    }
  }

  return { payment, payout, creditNote };
};

/**
 * Step 1 of the Finance abandonment workflow. Creates a pending
 * ApprovalRequest only; NO financial side effects occur here.
 */
export const requestRefundAbandonment = async ({
  refundId,
  reason,
  requestedBy,
  actorRole = "Admin",
}) => {
  if (!requestedBy) throw RefundError("REQUESTER_REQUIRED", 401);
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw RefundError("ABANDON_REASON_REQUIRED", 400, "Abandonment reason is required");

  return runTxn(
    async (session) => {
      const opts = session ? { session } : {};
      const doc = await Refund.findById(refundId).session(session);
      if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);
      if (doc.status === "abandoned") {
        return { refund: doc, approval: null, idempotent: true };
      }

      if (doc.abandonApprovalRequestId) {
        const existing = await ApprovalRequest.findById(doc.abandonApprovalRequestId)
          .session(session)
          .lean();
        if (existing && ["pending", "verified", "approved"].includes(existing.status)) {
          return { refund: doc, approval: existing, idempotent: true };
        }
      }

      const existingPending = await ApprovalRequest.findOne({
        type: "refund_abandonment",
        entityType: "Refund",
        entityId: doc._id,
        status: { $in: ["pending", "verified", "approved"] },
      })
        .session(session)
        .lean();
      if (existingPending) {
        return { refund: doc, approval: existingPending, idempotent: true };
      }

      await assertRefundAbandonable(doc, session);

      const approval = await requestApproval({
        type: "refund_abandonment",
        entityType: "Refund",
        entityId: doc._id,
        amountPaise: doc.netRefundPaise,
        requestedBy,
        actorRole,
        note: cleanReason,
        metadata: { reportId: doc.reportId ? String(doc.reportId) : null },
        session,
      });

      doc.abandonRequestedBy = requestedBy;
      doc.abandonRequestedAt = new Date();
      doc.abandonApprovalRequestId = approval._id;
      doc.abandonReason = cleanReason;
      await doc.save(opts);

      await writeAuditLog({
        action: "REFUND_ABANDONMENT_REQUESTED",
        targetType: "Refund",
        targetId: doc._id,
        actor: requestedBy,
        actorRole,
        after: {
          approvalRequestId: approval._id,
          reason: cleanReason,
          netRefundPaise: doc.netRefundPaise,
        },
        reason: cleanReason,
        session,
      });

      return { refund: doc, approval, idempotent: false };
    },
    { op: "requestRefundAbandonment", details: { refundId: String(refundId) } }
  );
};

/**
 * Step 2. Finance/Owner approval executes all compensating side effects in one
 * transaction. The ApprovalRequest claim + Refund status CAS are the mutex.
 */
export const approveRefundAbandonment = async ({
  refundId,
  approvedBy,
  actorRole = "Owner",
  note = null,
}) => {
  if (!approvedBy) throw RefundError("APPROVER_REQUIRED", 401);

  return runTxn(
    async (session) => {
      const opts = session ? { session } : {};
      const doc = await Refund.findById(refundId).session(session);
      if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);
      if (doc.status === "abandoned") {
        return { refund: doc, alreadyAbandoned: true };
      }

      const approval = doc.abandonApprovalRequestId
        ? await ApprovalRequest.findById(doc.abandonApprovalRequestId).session(session)
        : null;
      if (!approval) {
        throw RefundError("ABANDONMENT_NOT_REQUESTED", 409, "No abandonment approval request exists");
      }
      if (approval.status === "executed") {
        throw RefundError("ABANDONMENT_ALREADY_EXECUTED", 409);
      }
      if (!["pending", "verified"].includes(approval.status)) {
        throw RefundError(
          "ABANDONMENT_NOT_PENDING",
          409,
          `Abandonment approval is '${approval.status}'`
        );
      }

      assertDistinctActors(
        [["Approver", approvedBy, "Requester", approval.requestedBy]],
        "Abandonment approver must be distinct from the requester"
      );

      const { payment, payout, creditNote } = await assertRefundAbandonable(doc, session);
      const now = new Date();
      const cleanReason = String(note || doc.abandonReason || "").trim() || "Refund abandoned by Finance";

      const reversedLedgerKeys = [];
      {
        for (const step of ABANDONMENT_LEDGER_STEPS) {
          const originalKey = `refund:${doc._id}:ledger:${step.step}`;
          const original = await PlatformLedgerEntry.findOne({ idempotencyKey: originalKey })
            .session(session)
            .lean();
          if (!original) continue;
          const reversalKey = `${originalKey}:reversed`;
          await postLedgerEntry({
            type: original.type,
            direction: original.direction === "debit" ? "credit" : "debit",
            amountPaise: original.amountPaise,
            idempotencyKey: reversalKey,
            refs: {
              bookingId: original.bookingId,
              paymentId: original.paymentId,
              withdrawalId: original.withdrawalId,
              technicianId: original.technicianId,
            },
            description: `Compensating reversal for abandoned refund ${doc._id}: ${step.step}`,
            metadata: {
              refundId: String(doc._id),
              reverses: originalKey,
              abandonmentApprovalId: String(approval._id),
              reason: cleanReason,
            },
            session,
          });
          reversedLedgerKeys.push(reversalKey);
        }
      }

      if (creditNote && !creditNote.voided) {
        await CreditNote.updateOne(
          { _id: creditNote._id, voided: { $ne: true }, declared: { $ne: true } },
          {
            $set: {
              voided: true,
              voidedAt: now,
              voidedBy: approvedBy,
              voidReason: cleanReason,
              reversedLedgerKeys,
            },
          },
          opts
        );
      }

      if (payout && ["pending_approval", "approved"].includes(payout.status)) {
        await CustomerRefundPayout.updateOne(
          { _id: payout._id, status: { $in: ["pending_approval", "approved"] } },
          {
            $set: {
              status: "cancelled",
              cancelledAt: now,
              cancelledBy: approvedBy,
              cancellationReason: cleanReason,
              cancelApprovalRequestId: approval._id,
            },
          },
          opts
        );
      }

      // Ordering is deliberate: reopen the complaint first, then release refund
      // holds (which may restore consumed holds to frozen), then re-apply
      // complaint protection. Hold restoration is deferred until after release.
      let reopened = null;
      if (doc.reportId) {
        const report = await Report.findById(doc.reportId)
          .select("status")
          .session(session)
          .lean();
        if (report && ["resolved_refunded", "resolved_no_refund", "withdrawn", "expired"].includes(report.status)) {
          const { reopenComplaintCore } = await import("../Services/complaintService.js");
          const result = await reopenComplaintCore({
            reportId: doc.reportId,
            reason: `Refund abandoned: ${cleanReason}`,
            actorId: approvedBy,
            actorRole,
            source: "refund_abandonment",
            session,
            allowInFlightRefund: true,
            skipHoldRestore: true,
          });
          reopened = result.report;
        }
      }

      const reservationWasHeld = refundReservationIsHeld(doc);
      const clawbackWasHeld = refundClawbackIsHeld(doc);
      const released = await releaseRefundHolds(doc, { session });
      if (reservationWasHeld && !released.reservationReleased) {
        throw RefundError(
          "REFUND_FUNDS_NOT_HELD",
          409,
          "Refund payment reservation could not be released exactly once"
        );
      }
      if (clawbackWasHeld && !released.clawbackReversed) {
        throw RefundError(
          "REFUND_CLAWBACK_NOT_HELD",
          409,
          "Refund technician clawback could not be reversed exactly once"
        );
      }

      if (reservationWasHeld) {
        const freshPayment = await Payment.findById(doc.paymentId)
          .select("amountRefundedPaise")
          .session(session)
          .lean();
        const expected =
          toPaise(payment.amountRefundedPaise || 0) - toPaise(doc.netRefundPaise || 0);
        if (toPaise(freshPayment?.amountRefundedPaise || 0) !== Math.max(0, expected)) {
          throw RefundError(
            "REFUND_RESERVATION_MISMATCH",
            409,
            "Payment refund ceiling changed unexpectedly during abandonment"
          );
        }
      }

      let hold = { restored: false, reason: "NO_REPORT" };
      if (doc.reportId) {
        hold = await restoreFinancialProtectionForReopen({
          bookingId: doc.bookingId,
          reportId: doc.reportId,
          session,
        });
      }

      transition(doc, "status", REFUND_TRANSITIONS, "abandoned");
      doc.abandonedAt = now;
      doc.abandonedBy = approvedBy;
      doc.abandonApprovedBy = approvedBy;
      doc.awaitingApproval = false;
      doc.abandonReason = cleanReason;
      doc.abandonmentLedgerKeys = reversedLedgerKeys;
      doc.creditNoteVoidedAt = creditNote ? now : doc.creditNoteVoidedAt;
      doc.sideEffectsApplied = false;
      await doc.save(opts);

      await RefundOutbox.updateOne(
        { refundId: doc._id, status: { $in: ["new", "processing"] } },
        { $set: { status: "done", lastError: "refund abandoned" } },
        opts
      );
      await syncCancellationRefundStatus({
        bookingId: doc.bookingId,
        refundId: doc._id,
        status: "abandoned",
      });

      await approveApproval({
        approvalId: approval._id,
        approvedBy,
        actorRole,
        note: cleanReason,
        session,
      });
      await ApprovalRequest.updateOne(
        { _id: approval._id, status: "approved" },
        {
          $set: { status: "executed", executedBy: approvedBy, executedAt: now },
          $push: {
            decisions: {
              step: "execute",
              actorId: approvedBy,
              actorRole,
              note: cleanReason,
              at: now,
            },
          },
        },
        opts
      );

      await writeAuditLog({
        action: "REFUND_ABANDONED",
        targetType: "Refund",
        targetId: doc._id,
        actor: approvedBy,
        actorRole,
        before: { status: "abandonable" },
        after: {
          status: "abandoned",
          reason: cleanReason,
          approvalRequestId: approval._id,
          reversedLedgerKeys,
          creditNoteVoided: Boolean(creditNote),
          payoutCancelled: Boolean(payout),
          complaintReopened: Boolean(reopened),
          reservationReleased: released.reservationReleased,
          clawbackReversed: released.clawbackReversed,
          holdRestored: hold?.restored || false,
        },
        reason: cleanReason,
        session,
      });

      return {
        refund: doc,
        approval,
        reopened,
        hold,
        reversedLedgerKeys,
        alreadyAbandoned: false,
      };
    },
    { op: "approveRefundAbandonment", details: { refundId: String(refundId) } }
  );
};

/**
 * Explicit human Execute click: transitions approved -> executing and enqueues RefundOutbox.
 * Enforces Maker != Approver != Executor.
 */
export const queueRefundExecution = async (refundId, executedBy, { note = null, actorRole = "Owner", allowSystemActor = false } = {}) => {
  if (!executedBy && !allowSystemActor) throw RefundError("EXECUTOR_REQUIRED", 401);

  const refund = await runTxn(async (session) => {
    const opts = session ? { session } : {};
    const doc = await Refund.findById(refundId).session(session);
    if (!doc) throw RefundError("REFUND_NOT_FOUND", 404);
    if (doc.rail !== "razorpay_reverse") {
      throw RefundError("MANUAL_BANK_RAIL_REQUIRED", 409, "Manual-bank refunds must be executed via CustomerRefundPayout UTR entry");
    }

    const solo = ownerMayActAlone(doc, actorRole);
    if (!solo) {
      assertDistinctActors(
        [
          ["Executor", executedBy, "Maker", doc.initiatedBy],
          ["Executor", executedBy, "Approver", doc.approvedBy],
        ],
        "Refund executor must be distinct from the maker and approver"
      );
    }

    const prev = doc.status;
    transition(doc, "status", REFUND_TRANSITIONS, "executing");
    doc.executedBy = executedBy;
    await doc.save(opts);

    await RefundOutbox.updateOne(
      { refundId: doc._id },
      { $set: { status: "new", nextAttemptAt: new Date() } },
      { upsert: true, ...opts }
    );

    if (doc.approvalRequestId) {
      await markApprovalExecuted({
        approvalId: doc.approvalRequestId,
        executedBy,
        actorRole,
        note,
        session,
        allowSingleActor: solo,
      });
    }

    await writeAuditLog({
      action: "REFUND_EXECUTION_QUEUED",
      targetType: "Refund",
      targetId: doc._id,
      actor: executedBy,
      actorRole,
      before: { status: prev },
      after: { status: "executing" },
      reason: note,
      session,
    });

    return doc;
  }, { op: "queueRefundExecution", details: { refundId: String(refundId) } });

  emit(SOCKET_ROOMS.CUSTOMER(refund.customerId), SOCKET_EVENTS.REFUND_INITIATED, {
    refundId: String(refund._id),
    amountPaise: refund.netRefundPaise,
    amount: paiseToRupees(refund.netRefundPaise),
    reason: refund.reason,
  });
  await push(refund.customerId, "Refund initiated", `₹${paiseToRupees(refund.netRefundPaise).toFixed(2)} refund initiated`, {
    type: "REFUND_INITIATED",
    refundId: String(refund._id),
  }, { recipientType: "customer" });

  return refund;
};

export const autoProcessRefund = async (refundId) => {
  const initial = await Refund.findById(refundId).lean();
  if (!initial) throw RefundError("REFUND_NOT_FOUND", 404);
  if (!initial.autoProcess || initial.initiatedBy) {
    throw RefundError("AUTO_PROCESS_DISABLED", 409, "Refund is not eligible for automatic processing");
  }

  if (initial.status === "draft") {
    await verifyRefund(refundId, null, {
      actorRole: "System",
      allowSystemActor: true,
      note: "Automatically verified cancellation refund",
    });
  }

  let current = await Refund.findById(refundId).lean();
  if (current?.status === "verified") {
    await approveRefund(refundId, null, {
      actorRole: "System",
      allowSystemActor: true,
      note: "Automatically approved cancellation refund",
    });
  }

  current = await Refund.findById(refundId).lean();
  if (current?.status === "approved") {
    await queueRefundExecution(refundId, null, {
      actorRole: "System",
      allowSystemActor: true,
      note: "Automatically queued cancellation refund",
    });
  }

  return Refund.findById(refundId).lean();
};

/**
 * Record an externally completed manual bank transfer for an approved customer
 * refund payout. RightTouch never initiates the bank transfer: an Admin with
 * complaints:record_manual_refund records the already-completed transfer.
 *
 * Separation of duties: recorder must be distinct from both the payout
 * requester and Owner/Finance approver.
 */
export const recordManualCustomerPayout = async ({
  payoutId,
  utr,
  payoutMode = "NEFT",
  proofUrl = null,
  transferDate = null,
  recordedBy,
  executedBy,
  actorRole = "Admin",
  note = null,
  allowSingleActor = false,
}) => {
  const recorder = recordedBy || executedBy;
  if (!recorder) throw RefundError("RECORDER_REQUIRED", 401);

  const cleanUtr = normalizeManualUtr(utr);
  if (!MANUAL_UTR_RE.test(cleanUtr)) {
    throw RefundError(
      "VALID_UTR_REQUIRED",
      400,
      "UTR must be 8-30 uppercase alphanumeric characters"
    );
  }
  const mode = String(payoutMode || "").trim().toUpperCase();
  if (!MANUAL_REFUND_MODES.includes(mode)) {
    throw RefundError(
      "INVALID_PAYOUT_MODE",
      400,
      `payoutMode must be one of ${MANUAL_REFUND_MODES.join("|")}`
    );
  }
  const cleanProof = String(proofUrl || "").trim().slice(0, 2048);
  if (!cleanProof) {
    throw RefundError("PROOF_REQUIRED", 400, "Transfer proofUrl is required for manual bank refunds");
  }
  if (!HTTP_URL_RE.test(cleanProof)) {
    throw RefundError(
      "INVALID_PROOF_URL",
      400,
      "proofUrl must be a valid http(s) receipt link"
    );
  }
  const now = new Date();
  const { transferAt, dateOnly: transferDateOnly } = parseManualTransferDate(
    transferDate,
    now
  );

  let result;
  try {
    result = await runTxn(async (session) => {
      const opts = session ? { session } : {};
      const payout = await CustomerRefundPayout.findById(payoutId).session(session);
      if (!payout) throw RefundError("CUSTOMER_PAYOUT_NOT_FOUND", 404);

      const refund = await Refund.findById(payout.refundId).session(session);
      if (!refund) throw RefundError("REFUND_NOT_FOUND", 404);

      // Idempotency: same payout + same UTR is a safe replay. A different UTR
      // after payment is an ambiguity that must be surfaced, never overwritten.
      if (payout.status === "paid") {
        if (normalizeManualUtr(payout.utr) !== cleanUtr) {
          throw RefundError(
            "PAYOUT_ALREADY_PAID",
            409,
            "Customer refund payout is already paid with a different UTR"
          );
        }
        return { payout, refund, idempotent: true };
      }
      if (payout.status !== "approved") {
        throw RefundError(
          "PAYOUT_NOT_APPROVED",
          409,
          `Customer payout must be approved before recording a transfer (current: ${payout.status})`
        );
      }

      if (String(refund.customerId) !== String(payout.customerId)) {
        throw RefundError("REFUND_PAYOUT_MISMATCH", 422, "Payout customer does not match the refund");
      }
      if (toPaise(refund.netRefundPaise) !== toPaise(payout.amountPaise)) {
        throw RefundError("REFUND_PAYOUT_MISMATCH", 422, "Payout amount does not match the refund");
      }
      if (refund.providerRefundId) {
        throw RefundError(
          "RAIL_AUTHORITY_AMBIGUOUS",
          409,
          "Reverse refund already has a provider id; reconcile it before recording a manual transfer"
        );
      }

      const approval = await ApprovalRequest.findOne({
        entityType: "CustomerRefundPayout",
        entityId: payout._id,
      }).session(session);
      if (!allowSingleActor) {
        assertDistinctActors(
          [
            ["Recorder", recorder, "Approver", payout.approvedBy || approval?.approvedBy],
            ["Recorder", recorder, "Requester", approval?.requestedBy],
          ],
          "Manual refund recorder must be distinct from the payout requester and approver"
        );
      }

      const approvedDecision = approval?.decisions?.find((d) => d.step === "approve");
      const approvedAt = payout.approvedAt || approvedDecision?.at || approval?.updatedAt || payout.updatedAt;
      // One-step recording approves the payout and records the transfer in the
      // same click, so the transfer is always older than that approval.
      if (approvedAt && !allowSingleActor) {
        const approvedDate = new Date(approvedAt);
        const earlierThanApproval = transferDateOnly
          ? utcDayStart(transferAt).getTime() < utcDayStart(approvedDate).getTime()
          : transferAt.getTime() < approvedDate.getTime();
        if (earlierThanApproval) {
          throw RefundError(
            "INVALID_TRANSFER_DATE",
            400,
            "transferDate cannot be earlier than the payout approval"
          );
        }
      }

      await ensureRefundFundsHeld(refund, { session });

      const outbox = await RefundOutbox.findOne({ refundId: refund._id })
        .select("status")
        .session(session)
        .lean();
      if (outbox && ["processing", "done"].includes(outbox.status)) {
        throw RefundError(
          "RAIL_AUTHORITY_AMBIGUOUS",
          409,
          `Reverse outbox is '${outbox.status}'; reconcile provider status before recording a manual transfer`
        );
      }

      const [customerUtrClash, withdrawalUtrClash] = await Promise.all([
        CustomerRefundPayout.findOne({ utr: cleanUtr, _id: { $ne: payout._id } })
          .select("_id")
          .session(session)
          .lean(),
        WithdrawalRequest.findOne({ utr: cleanUtr })
          .select("_id")
          .session(session)
          .lean(),
      ]);
      if (customerUtrClash || withdrawalUtrClash) {
        throw RefundError(
          "UTR_ALREADY_RECORDED",
          409,
          "This UTR is already recorded on another payout"
        );
      }

      const paid = await CustomerRefundPayout.findOneAndUpdate(
        { _id: payout._id, status: "approved" },
        {
          $set: {
            status: "paid",
            utr: cleanUtr,
            payoutMode: mode,
            proofUrl: cleanProof,
            transferDate: transferAt,
            recordedAt: now,
            executedBy: recorder,
            executedAt: now,
            failureReason: null,
          },
        },
        { returnDocument: "after", ...opts }
      );
      if (!paid) {
        throw RefundError(
          "PAYOUT_STATE_CHANGED",
          409,
          "Customer refund payout changed concurrently; refresh and retry"
        );
      }

      refund.status = "processed";
      refund.rail = "manual_bank";
      refund.manualReference = cleanUtr;
      refund.providerStatus = "manual_bank_paid";
      refund.executedBy = recorder;
      refund.executedAt = now;
      refund.processedAt = now;
      refund.sideEffectsApplied = true;
      settleRefundHolds(refund, now);
      await refund.save(opts);

      await CreditNote.updateOne(
        { refundId: refund._id },
        { $set: { declared: true } },
        opts
      );
      await RefundOutbox.updateOne(
        { refundId: refund._id },
        { $set: { status: "done", lastError: null } },
        opts
      );
      await markPaymentRefundedIfFullySettled(refund.paymentId, session);

      if (refund.reportId) {
        await Report.updateOne(
          { _id: refund.reportId, status: { $in: ["open", "under_review"] } },
          {
            $set: {
              status: "resolved_refunded",
              subStatus: "none",
              resolutionType: "refunded",
              reviewedBy: recorder,
              reviewedAt: now,
              refundId: refund._id,
              refundAmountPaise: refund.netRefundPaise,
              refundAmount: paiseToRupees(refund.netRefundPaise),
              resolvedAt: now,
            },
          },
          opts
        );
        await releaseOnResolution({
          bookingId: refund.bookingId,
          reportId: refund.reportId,
          session,
        });
      }

      if (approval && approval.status === "approved") {
        await markApprovalExecuted({
          approvalId: approval._id,
          executedBy: recorder,
          actorRole,
          note,
          session,
          allowSingleActor,
        });
      }

      await writeAuditLog({
        action: "CUSTOMER_REFUND_MANUAL_RECORDED",
        targetType: "CustomerRefundPayout",
        targetId: payout._id,
        actor: recorder,
        actorRole,
        after: {
          refundId: String(refund._id),
          utr: cleanUtr,
          payoutMode: mode,
          transferDate: transferAt,
          proofUrl: cleanProof,
          amountPaise: paid.amountPaise,
          idempotent: false,
          singleActorOverride: Boolean(allowSingleActor),
        },
        reason: note,
        session,
      });

      return { payout: paid, refund, idempotent: false };
    }, { op: "recordManualCustomerPayout", details: { payoutId: String(payoutId) } });
  } catch (e) {
    if (e?.code === 11000) {
      throw RefundError(
        "UTR_ALREADY_RECORDED",
        409,
        "This UTR is already recorded on another payout"
      );
    }
    throw e;
  }

  if (!result.idempotent) {
    await syncCancellationRefundStatus({
      bookingId: result.refund.bookingId,
      refundId: result.refund._id,
      status: result.refund.status,
    });
    emit(SOCKET_ROOMS.CUSTOMER(result.refund.customerId), SOCKET_EVENTS.REFUND_PROCESSED, {
      refundId: String(result.refund._id),
      amountPaise: result.refund.netRefundPaise,
      amount: paiseToRupees(result.refund.netRefundPaise),
      utr: cleanUtr,
    });
    await push(
      result.refund.customerId,
      "Refund processed",
      `₹${paiseToRupees(result.refund.netRefundPaise).toFixed(2)} transferred to your bank account. UTR: ${cleanUtr}.`,
      { type: "REFUND_PROCESSED", refundId: String(result.refund._id), utr: cleanUtr },
      { recipientType: "customer" }
    );
  }

  return result;
};

// Backwards-compatible alias. New callers must use the canonical
// record-transfer route; this still enforces the new recorder SOD rules.
export const executeManualCustomerPayout = async (args) => {
  const result = await recordManualCustomerPayout(args);
  return result.payout;
};

export const executeRefund = async (refundId, deps = {}) => {
  const createProvider = deps.createProvider || createRazorpayRefund;
  const preStatus = await Refund.findById(refundId).select("status").lean();
  if (!preStatus) throw RefundError("REFUND_NOT_FOUND", 404);
  if (!["executing", "retrying"].includes(preStatus.status)) {
    return Refund.findById(refundId).lean();
  }

  // H9: two-level atomic ownership for one execution attempt.
  //  (1) Outbox mutex (SAME row/state machine as the Phase-1 worker claim —
  //      no conflicting mechanism): the caller must hold `processing`. The
  //      worker holds it already (pass ownedClaim:true); direct callers claim
  //      new→processing here, and concurrent claimants lose atomically.
  //  (2) Refund attempt fence: status filter + attempts increment in ONE
  //      findOneAndUpdate, so attempt accounting is exact under concurrency.
  //  Plus the stable provider idempotency key (set once at creation, never
  //  regenerated) for provider-side dedupe of any residual overlap.
  if (!deps.ownedClaim) {
    await RefundOutbox.updateOne(
      { refundId },
      { $setOnInsert: { status: "new", attempts: 0 } },
      { upsert: true }
    );
    const owned = await RefundOutbox.findOneAndUpdate(
      { refundId, status: "new" },
      { $set: { status: "processing" } },
      { returnDocument: "after" }
    ).lean();
    if (!owned) {
      const current = await Refund.findById(refundId).lean();
      if (!current) throw RefundError("REFUND_NOT_FOUND", 404);
      return current;
    }
  }
  const refund = await Refund.findOneAndUpdate(
    { _id: refundId, status: { $in: ["executing", "retrying"] } },
    { $inc: { attempts: 1 } },
    { returnDocument: "after" }
  );
  if (!refund) {
    const current = await Refund.findById(refundId).lean();
    if (!current) throw RefundError("REFUND_NOT_FOUND", 404);
    return current;
  }

  try {
    const payment = await Payment.findById(refund.paymentId).select("providerPaymentId").lean();
    if (!payment?.providerPaymentId) {
      throw RefundError("MISSING_PROVIDER_PAYMENT_ID", 422, "Payment has no provider payment id for refund");
    }
    const rzp = await createProvider({
      paymentId: payment.providerPaymentId,
      amountInPaisa: refund.netRefundPaise,
      speed: refund.speed,
      receipt: String(refund._id),
      idempotencyKey: refund.idempotencyKey,
    });

    refund.status = "processed";
    refund.providerRefundId = rzp.id;
    refund.providerStatus = rzp.status;
    refund.executedAt = new Date();
    refund.processedAt = new Date();
    settleRefundHolds(refund, refund.processedAt);
    await refund.save();

    await CreditNote.updateOne({ refundId: refund._id }, { $set: { declared: true } });
    await RefundOutbox.updateOne({ refundId: refund._id }, { $set: { status: "done" } });
    await markPaymentRefundedIfFullySettled(refund.paymentId);
    await syncCancellationRefundStatus({
      bookingId: refund.bookingId,
      refundId: refund._id,
      status: refund.status,
    });

    // 🪙 Reverse rewards earned on this booking (best-effort, post-commit).
    // Full refund → full reversal; partial refunds reverse proportionally
    // (proposed default — requires finance sign-off). Never throws.
    if (refund.bookingId) {
      try {
        const { reverseEarnedReward, restoreRedeemedCoinsForRefund } = await import("../Services/rewardService.js");
        const paid = await Payment.findById(refund.paymentId).select("totalAmountPaise grossTotalAmountPaise rewardDiscountPaise").lean().catch(() => null);
        const payable =
          paid?.totalAmountPaise ??
          Math.max(0, toPaise(paid?.grossTotalAmountPaise || 0) - toPaise(paid?.rewardDiscountPaise || 0));
        const ratioBps =
          payable > 0
            ? Math.min(10000, Math.floor((refund.netRefundPaise * 10000) / payable))
            : 10000;
        await reverseEarnedReward({ bookingId: refund.bookingId, refundId: refund._id, ratioBps });
        // Return the customer's consumed reward coins proportionally. The
        // service enforces a cumulative cap and only acts on consumed
        // redemptions linked to this payment.
        await restoreRedeemedCoinsForRefund({
          paymentId: refund.paymentId,
          refundId: refund._id,
          ratioBps,
        });
      } catch (err) {
        console.error(`[Refund] reward reversal failed for refund ${refund._id}:`, err.message);
      }
    }

    emit(SOCKET_ROOMS.CUSTOMER(refund.customerId), SOCKET_EVENTS.REFUND_PROCESSED, {
      refundId: String(refund._id),
      amountPaise: refund.netRefundPaise,
      amount: paiseToRupees(refund.netRefundPaise),
    });
    await push(refund.customerId, "Refund processed", `₹${paiseToRupees(refund.netRefundPaise).toFixed(2)} credited to your original payment method`, {
      type: "REFUND_PROCESSED",
      refundId: String(refund._id),
    }, { recipientType: "customer" });

    return refund;
  } catch (e) {
    const statusCode = e?.statusCode || 500;
    const msg = String(e?.message || "");
    // H9: attempts were already consumed atomically by the execution claim
    // above — do NOT increment again here (that would double-count and could
    // prematurely terminal-fail a retryable refund).
    refund.lastError = msg;

    if (statusCode >= 400 && statusCode < 500) {
      refund.status = "failed";
      await refund.save();
      // Provider failure NEVER releases the payment reservation or reverses
      // the technician clawback. The money stays held so an admin can retry
      // the gateway attempt or record an offline manual-bank transfer.
      if (refund.reportId) {
        try {
          const { reopenComplaintCore } = await import("../Services/complaintService.js");
          await reopenComplaintCore({
            reportId: refund.reportId,
            reason: `Refund ${refund._id} execution failed (${refund.status}): ${msg}`,
            actorId: null,
            actorRole: "System",
            source: "refund_failure",
            allowInFlightRefund: true,
          });
        } catch (reopenErr) {
          console.error(`[Refund] complaint reopen after failure failed: ${reopenErr?.message || reopenErr}`);
          await Report.updateOne(
            { _id: refund.reportId },
            { $set: { status: "open", subStatus: "none", resolutionType: null, resolvedAt: null } }
          ).catch(() => {});
          await restoreFinancialProtectionForReopen({
            bookingId: refund.bookingId,
            reportId: refund.reportId,
          }).catch(() => {});
        }
      }
      await RefundOutbox.updateOne({ refundId: refund._id }, { $set: { status: "failed" } });
      await syncCancellationRefundStatus({
        bookingId: refund.bookingId,
        refundId: refund._id,
        status: refund.status,
      });
      emit(SOCKET_ROOMS.ADMIN_DASHBOARD, SOCKET_EVENTS.REFUND_MANUAL_REVIEW, {
        refundId: String(refund._id),
        error: msg,
      });
    } else if (/source|invalid_refund/.test(msg)) {
      refund.status = "unrefundable_source";
      await refund.save();
      // Terminal for the gateway rail, but the funds/clawback stay held for
      // manual-bank settlement or an explicit Phase-2 abandonment.
      await RefundOutbox.updateOne({ refundId: refund._id }, { $set: { status: "failed" } });
      await syncCancellationRefundStatus({
        bookingId: refund.bookingId,
        refundId: refund._id,
        status: refund.status,
      });
    } else {
      refund.status = "manual_review";
      await refund.save();
      await syncCancellationRefundStatus({
        bookingId: refund.bookingId,
        refundId: refund._id,
        status: refund.status,
      });
    }
    throw e;
  }
};

/**
 * C5 — REFUND STATUS MAP (authoritative, verified against this file).
 *
 * Persisted Refund.status values and their producers:
 *   pending_execution   ← createRefund (queued; RefundOutbox "new" unless dual-approval hold)
 *   processed           ← executeRefund success | reconcileRefunds (provider confirmed) | webhook
 *   failed              ← executeRefund 4xx-terminal | refundWorker attempts>=3 | reconcile (provider failed)
 *   retrying            ← retryRefund (admin re-queue; outbox upserted to "new")
 *   manual_review       ← executeRefund unexpected/provider error (admin must retryRefund)
 *   unrefundable_source ← executeRefund (cash/offline source — no provider reversal possible)
 * "initiated" is a LEGACY enum member: nothing in the current workflow ever
 * writes it. Reconcilers must NOT query for it.
 *
 * RefundOutbox.status: new → processing (atomic worker claim) → done | failed.
 * Provider calls carry Refund.idempotencyKey, and every ledger write uses a
 * per-refund idempotency key — repeats are safe by construction.
 */
const ACTIONABLE_REFUND_STATUSES = ["executing", "retrying"];
const TERMINAL_REFUND_STATUSES = [
  "processed",
  "failed",
  "unrefundable_source",
  "rejected",
  "abandoned",
];
const RECONCILE_STALE_MS = 10 * 60 * 1000;
const OUTBOX_CLAIM_STALE_MS = 5 * 60 * 1000;

// Harmonize a "processing" outbox claim after executeRefund settled (or
// early-returned for an already-terminal refund) so no claim dangles forever.
const harmonizeOutboxClaim = async (refundId) => {
  const refund = await Refund.findById(refundId).select("status attempts").lean();
  if (!refund) {
    await RefundOutbox.updateOne(
      { refundId, status: "processing" },
      { $set: { status: "failed", lastError: "refund record not found" } }
    );
    return;
  }
  if (["processed", "abandoned", "rejected"].includes(refund.status)) {
    await RefundOutbox.updateOne({ refundId, status: "processing" }, { $set: { status: "done" } });
  } else if (["failed", "unrefundable_source", "manual_review"].includes(refund.status)) {
    await RefundOutbox.updateOne({ refundId, status: "processing" }, { $set: { status: "failed" } });
  }
};

export const refundWorker = async (limit = 25, deps = {}) => {
  const batch = await RefundOutbox.find({ status: "new" }).limit(limit).lean();
  let processed = 0;
  for (const item of batch) {
    // Atomic claim: exactly one worker (same process or another replica) can
    // own this item. Losers skip via the null return — no double execution.
    const claimed = await RefundOutbox.findOneAndUpdate(
      { _id: item._id, status: "new" },
      { $set: { status: "processing" } },
      { returnDocument: "after" }
    ).lean();
    if (!claimed) continue;
    processed += 1;
    try {
      // H9: the worker holds this item's `processing` claim — hand it to
      // executeRefund so no second mutex is taken for the same attempt.
      await executeRefund(item.refundId, { ...deps, ownedClaim: true });
      await harmonizeOutboxClaim(item.refundId);
      const refund = await Refund.findById(item.refundId).lean();
      if (refund && ACTIONABLE_REFUND_STATUSES.includes(refund.status) && refund.attempts >= 3) {
        // H10: attempts exhausted while still actionable (e.g. repeated
        // ambiguity). Park as manual_review — reservation stays intact for an
        // admin retry — and close the outbox (retryRefund requeues it).
        await Refund.updateOne(
          { _id: refund._id, status: { $in: ACTIONABLE_REFUND_STATUSES } },
          { $set: { status: "manual_review", lastError: "max execution attempts reached" } }
        );
        await RefundOutbox.updateOne({ refundId: item.refundId }, { $set: { status: "failed" } });
      } else if (refund && ACTIONABLE_REFUND_STATUSES.includes(refund.status)) {
        // Still actionable (e.g. a transient throw before any state change):
        // release the claim so a later tick retries. Provider idempotency key
        // makes the retried provider call safe.
        await RefundOutbox.updateOne(
          { refundId: item.refundId, status: "processing" },
          { $set: { status: "new" } }
        );
      }
    } catch (e) {
      console.error(`[RefundWorker] refund ${item.refundId}: ${e?.message || e}`);
      const refund = await Refund.findById(item.refundId).lean();
      if (refund && refund.attempts >= 3) {
        await RefundOutbox.updateOne({ refundId: item.refundId }, { $set: { status: "failed" } });
        // failed / unrefundable_source deliberately KEEP the reservation and
        // clawback held; only an explicit rejection/abandonment may release.
      } else if (refund && ACTIONABLE_REFUND_STATUSES.includes(refund.status)) {
        await RefundOutbox.updateOne(
          { refundId: item.refundId, status: "processing" },
          { $set: { status: "new" } }
        );
      } else {
        await harmonizeOutboxClaim(item.refundId);
      }
    }
  }
  return { processed };
};

export const reconcileRefunds = async (deps = {}) => {
  const fetchProvider = deps.fetchProvider || fetchRazorpayRefund;
  const summary = { checked: 0, recovered: 0, requeued: 0 };
  const staleBefore = new Date(Date.now() - RECONCILE_STALE_MS);

  // 1. Provider-truth for refunds that reached the provider but whose DB row
  //    is still uncertain (interrupted between provider call and save).
  //    Only actionable states with a real provider id are eligible — terminal
  //    states (processed/failed/unrefundable_source/manual_review) are never
  //    re-processed here.
  const stale = await Refund.find({
    status: { $in: ACTIONABLE_REFUND_STATUSES },
    providerRefundId: { $ne: null },
    updatedAt: { $lte: staleBefore },
  })
    .select("_id providerRefundId status attempts")
    .limit(50)
    .lean();
  for (const r of stale) {
    summary.checked += 1;
    let rzp;
    try {
      rzp = await fetchProvider(r.providerRefundId);
    } catch (e) {
      // Provider unreachable — surfaced, NOT marked. Safe retry next tick.
      console.error(`[RefundReconcile] refund ${r._id}: ${e?.message || e}`);
      continue;
    }
    if (rzp.status === "processed" || rzp.status === "captured") {
      const settled = await Refund.findOneAndUpdate(
        { _id: r._id, status: { $in: ACTIONABLE_REFUND_STATUSES } },
        {
          $set: {
            status: "processed",
            processedAt: new Date(),
            providerStatus: rzp.status,
            reservationHeld: false,
            reservationSettledAt: new Date(),
            clawbackHeld: false,
            clawbackSettledAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );
      if (settled) {
        await CreditNote.updateOne({ refundId: r._id }, { $set: { declared: true } });
        await RefundOutbox.updateOne({ refundId: r._id }, { $set: { status: "done" } });
        await markPaymentRefundedIfFullySettled(settled.paymentId);
        await syncCancellationRefundStatus({
          bookingId: settled.bookingId,
          refundId: settled._id,
          status: settled.status,
        });
        summary.recovered += 1;
      }
    } else if (rzp.status === "failed") {
      // Mirror the executeRefund terminal-failure path: mark failed but KEEP
      // the reservation and clawback held for retry / manual-bank settlement.
      const ref = await Refund.findById(r._id);
      if (ref && ACTIONABLE_REFUND_STATUSES.includes(ref.status)) {
        ref.status = "failed";
        ref.attempts = (ref.attempts || 0) + 1;
        ref.lastError = "provider reported failed (reconciliation)";
        await ref.save();
        await RefundOutbox.updateOne({ refundId: ref._id }, { $set: { status: "failed" } });
        await syncCancellationRefundStatus({
          bookingId: ref.bookingId,
          refundId: ref._id,
          status: ref.status,
        });
        summary.recovered += 1;
      }
    }
  }

  // 2. Orphaned actionable refunds: still pending/retrying but with no live
  //    outbox row (lost write) or a stale worker claim (crashed mid-execution).
  //    Requeue as "new" — the provider idempotency key keeps the retried call
  //    safe. Terminal outbox rows ("failed" after 3 attempts) are NEVER
  //    resurrected here; that path belongs to admin retryRefund.
  const actionable = await Refund.find({ status: { $in: ACTIONABLE_REFUND_STATUSES } })
    .select("_id updatedAt")
    .limit(100)
    .lean();
  const claimStaleBefore = new Date(Date.now() - OUTBOX_CLAIM_STALE_MS);
  for (const r of actionable) {
    const ob = await RefundOutbox.findOne({ refundId: r._id }).lean();
    if (!ob) {
      await RefundOutbox.create([{ refundId: r._id, status: "new" }]).catch((e) => {
        if (e?.code !== 11000) throw e; // another reconciler won the race
      });
      summary.requeued += 1;
    } else if (
      ob.status === "processing" &&
      ob.updatedAt &&
      ob.updatedAt <= claimStaleBefore
    ) {
      const released = await RefundOutbox.updateOne(
        { _id: ob._id, status: "processing" },
        { $set: { status: "new" } }
      );
      if (released.modifiedCount > 0) summary.requeued += 1;
    } else if (ob.status === "done") {
      // Interrupted between provider success and refund save: the refund is
      // still actionable but the outbox claims completion. Requeue so the
      // worker re-enters executeRefund idempotently via the provider key.
      const fresh = await Refund.findById(r._id).select("status updatedAt").lean();
      if (
        fresh &&
        ACTIONABLE_REFUND_STATUSES.includes(fresh.status) &&
        fresh.updatedAt &&
        fresh.updatedAt <= staleBefore
      ) {
        const requeued = await RefundOutbox.updateOne(
          { _id: ob._id, status: "done" },
          { $set: { status: "new" } }
        );
        if (requeued.modifiedCount > 0) summary.requeued += 1;
      }
    }
  }

  // Failed/unrefundable refunds intentionally retain their holds. There is no
  // crash-recovery release path: release happens only via explicit rejection
  // (or a future Phase-2 abandonment with compensating ledger entries).

  return summary;
};

export const retryRefund = async (refundId, adminId) => {
  // H10: atomic retry claim + reservation re-establishment.
  //
  // Reservation invariant: a provider failure KEEPS the payment reservation
  // and technician clawback held. Therefore:
  //   - retry from failed/manual_review with an active hold ⇒ no re-reserve;
  //   - retry of a legacy refund whose reservation was already released ⇒
  //     re-reserve atomically, guarded by the captured ceiling ($expr).
  // The status claim itself is conditional (failed/manual_review → retrying),
  // so concurrent admin retries collapse to a single winner (409 for losers).
  const pre = await Refund.findOneAndUpdate(
    { _id: refundId, status: { $in: ["failed", "manual_review"] }, attempts: { $lt: 3 } },
    { $set: { status: "retrying", lastError: null } },
    { returnDocument: "before" }
  );
  if (!pre) {
    const current = await Refund.findById(refundId).lean();
    if (!current) throw RefundError("REFUND_NOT_FOUND", 404);
    if ((current.attempts || 0) >= 3) throw RefundError("MAX_ATTEMPTS_EXCEEDED", 409);
    throw RefundError("REFUND_IN_FLIGHT", 409);
  }

  let reReserved = false;
  if (!refundReservationIsHeld(pre)) {
    const payment = await Payment.findById(pre.paymentId).lean();
    if (!payment) {
      await Refund.updateOne({ _id: refundId, status: "retrying" }, { $set: { status: "failed" } });
      throw RefundError("PAYMENT_NOT_FOUND", 404);
    }
    const captured = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
    const reservedAgain = await Payment.findOneAndUpdate(
      {
        _id: pre.paymentId,
        $expr: { $lte: [{ $add: ["$amountRefundedPaise", pre.netRefundPaise] }, captured] },
      },
      { $inc: { amountRefundedPaise: pre.netRefundPaise } },
      { returnDocument: "after" }
    );
    if (!reservedAgain) {
      // Not enough eligible amount left — roll the claim back, keep auditable.
      await Refund.updateOne({ _id: refundId, status: "retrying" }, { $set: { status: "failed" } });
      throw RefundError("REFUND_EXCEEDS_CAPTURED", 422);
    }
    await Refund.updateOne(
      { _id: refundId, status: "retrying" },
      { $set: { reservationHeld: true, reservationHeldAt: new Date(), reservationReleasedAt: null } }
    );
    reReserved = true;
  }

  await RefundOutbox.updateOne(
    { refundId },
    { $set: { status: "new", nextAttemptAt: new Date() } },
    { upsert: true }
  );
  await writeAuditLog({
    action: "REFUND_RETRY_QUEUED",
    targetType: "Refund",
    targetId: refundId,
    actor: adminId,
    actorRole: "Admin",
    after: { priorStatus: pre.status, reReserved },
  });
  return Refund.findById(refundId);
};

export const handleRefundWebhook = async (event, payload) => {
  if (event !== "refund.processed" && event !== "refund.failed") return;
  const rzpId = payload?.refund?.entity?.id || payload?.entity?.id;
  if (!rzpId) return;
  const refund = await Refund.findOne({ providerRefundId: rzpId });
  if (!refund) return;
  if (event === "refund.processed" && refund.status !== "processed") {
    refund.status = "processed";
    refund.processedAt = new Date();
    settleRefundHolds(refund, refund.processedAt);
    await refund.save();
    await CreditNote.updateOne({ refundId: refund._id }, { $set: { declared: true } });
    await markPaymentRefundedIfFullySettled(refund.paymentId);
    await syncCancellationRefundStatus({
      bookingId: refund.bookingId,
      refundId: refund._id,
      status: refund.status,
    });
  } else if (event === "refund.failed" && refund.status !== "failed") {
    // Provider-reported failure KEEPS the reservation and clawback held for a
    // retry or manual-bank settlement.
    refund.status = "failed";
    await refund.save();
    await RefundOutbox.updateOne({ refundId: refund._id }, { $set: { status: "failed" } });
    await syncCancellationRefundStatus({
      bookingId: refund.bookingId,
      refundId: refund._id,
      status: refund.status,
    });
  }
};

export const classARefundScanner = async () => {
  const policy = await getRefundPolicy();
  const cutoff = new Date(Date.now() - policy.REFUND_STALE_HOURS * 36e5);
  const candidates = await Payment.find({
    status: "success",
    itemType: "service",
    amountRefundedPaise: 0,
    createdAt: { $lte: cutoff },
  }).lean();
  let created = 0;
  for (const p of candidates) {
    const existing = await Refund.findOne({ paymentId: p._id }).lean();
    if (existing) continue;

    // The scanner is service-only. Product/quotation payments have distinct
    // fulfilment/refund flows; a missing ServiceBooking must never cause an
    // automatic full refund against an unrelated booking record.
    const sb = await ServiceBooking.findById(p.bookingId).lean();
    if (!sb) continue;

    const isCancellation =
      ["cancelled", "canceled"].includes(sb.status) ||
      (sb.cancellationStatus && sb.cancellationStatus !== "active");
    if (isCancellation) {
      // Cancellation settlement owns the fee/refund math. The scanner only
      // retries a cancellation that explicitly failed before settlement;
      // un-settled cancellations are handled by the cancellation recovery job.
      if (sb.cancellationSettlementAt) continue;
      if (sb.cancellationRefundStatus !== "retry_pending") continue;
      try {
        const { settleCancellationPayment } = await import("./cancellationSettlement.js");
        const result = await settleCancellationPayment({
          bookingId: sb._id,
          feePaise: sb.cancellationFeePaise || 0,
          reason: "cancellation_retry",
        });
        if (result.refundId || result.status === "manual_refund_required") created += 1;
      } catch (e) {
        console.error(`[ClassAScanner] cancellation settlement ${sb._id}: ${e.message}`);
      }
      continue;
    }

    if (sb.status === "completed" || sb.status === "in_progress") continue;
    if (sb.cancellationSettlementAt) continue;

    try {
      await createRefund({
        paymentId: p._id,
        requestedPaise: p.totalAmountPaise,
        reason: "service_not_rendered",
        faultParty: "platform",
        initiatedBy: null,
        idempotencyKey: `classA:${p._id}`,
      });
      created += 1;
    } catch (e) {
      if (e?.code !== "REFUND_ALREADY_ACTIVE") {
        console.error(`[ClassAScanner] payment ${p._id}: ${e.message}`);
      }
    }
  }
  return { created };
};

export const complaintSlaEscalation = async () => {
  const now = new Date();
  const overdue = await Report.find({
    status: { $in: ["open", "under_review"] },
    slaDeadline: { $lte: now },
  }).lean();

  let breached = 0;
  let escalatedToOwner = 0;
  for (const r of overdue) {
    // 1x SLA: idempotently stamp slaBreachedAt & notify Admin.
    if (!r.slaBreachedAt) {
      const marked = await Report.updateOne(
        { _id: r._id, status: { $in: ["open", "under_review"] }, slaBreachedAt: null },
        {
          $set: { slaBreached: true, slaBreachedAt: now },
          $inc: { slaBreachCount: 1 },
        }
      );
      if (marked.modifiedCount > 0) {
        breached += 1;
        emit(SOCKET_ROOMS.ADMIN_DASHBOARD, SOCKET_EVENTS.COMPLAINT_SLA_BREACH, {
          reportId: String(r._id),
          slaDeadline: r.slaDeadline,
          slaBreachedAt: now,
        });
        emit(SOCKET_ROOMS.ROLE("admin"), SOCKET_EVENTS.COMPLAINT_SLA_BREACH, {
          reportId: String(r._id),
          slaDeadline: r.slaDeadline,
          slaBreachedAt: now,
        });
        if (r.assignedAdminId) {
          await push(
            r.assignedAdminId,
            "Complaint SLA breached",
            `Complaint ${r._id} has crossed its SLA deadline.`,
            { type: "COMPLAINT_SLA_BREACH", reportId: String(r._id) },
            { recipientType: "admin" }
          );
        }
        await writeAuditLog({
          action: "COMPLAINT_SLA_BREACHED",
          targetType: "Report",
          targetId: r._id,
          after: { slaDeadline: r.slaDeadline, slaBreachedAt: now },
        }).catch(() => {});
      }
    }

    const fresh = await Report.findById(r._id, { slaBreachCount: 1, slaOwnerEscalatedAt: 1 }).lean();
    const breachCount = Number(fresh?.slaBreachCount || r.slaBreachCount || 0);

    // Repeated-breach escalation (cumulative across reopen cycles).
    if (breachCount >= 2 && !fresh?.slaOwnerEscalatedAt) {
      const escalated = await Report.updateOne(
        { _id: r._id, status: { $in: ["open", "under_review"] }, slaOwnerEscalatedAt: null },
        { $set: { slaOwnerEscalatedAt: now } }
      );
      if (escalated.modifiedCount > 0) {
        escalatedToOwner += 1;
        emit(SOCKET_ROOMS.ROLE("owner"), SOCKET_EVENTS.COMPLAINT_SLA_ESCALATED, {
          reportId: String(r._id),
          slaDeadline: r.slaDeadline,
          slaBreachCount: breachCount,
        });
        emit(SOCKET_ROOMS.ADMIN_DASHBOARD, SOCKET_EVENTS.COMPLAINT_SLA_ESCALATED, {
          reportId: String(r._id),
          slaDeadline: r.slaDeadline,
          slaBreachCount: breachCount,
        });
        await writeAuditLog({
          action: "COMPLAINT_SLA_ESCALATED",
          targetType: "Report",
          targetId: r._id,
          after: { reason: "repeated_breach", slaBreachCount: breachCount },
        }).catch(() => {});
      }
    }

    // 2x SLA: alert Owner for manual decision while keeping holds & liens intact.
    if (r.createdAt && r.slaDeadline && !r.slaEscalatedAt) {
      const windowMs = Math.max(
        60 * 1000,
        new Date(r.slaDeadline).getTime() - new Date(r.createdAt).getTime()
      );
      const twoXAt = new Date(new Date(r.createdAt).getTime() + windowMs * 2);
      if (now >= twoXAt) {
        const escalated = await Report.updateOne(
          {
            _id: r._id,
            status: { $in: ["open", "under_review"] },
            slaEscalatedAt: null,
            slaOwnerEscalatedAt: null,
          },
          { $set: { slaEscalatedAt: now, slaOwnerEscalatedAt: now } }
        );
        if (escalated.modifiedCount > 0) {
          escalatedToOwner += 1;
          emit(SOCKET_ROOMS.ROLE("owner"), SOCKET_EVENTS.COMPLAINT_SLA_ESCALATED, {
            reportId: String(r._id),
            slaDeadline: r.slaDeadline,
            slaEscalatedAt: now,
          });
          emit(SOCKET_ROOMS.ADMIN_DASHBOARD, SOCKET_EVENTS.COMPLAINT_SLA_ESCALATED, {
            reportId: String(r._id),
            slaDeadline: r.slaDeadline,
            slaEscalatedAt: now,
          });
          await writeAuditLog({
            action: "COMPLAINT_SLA_ESCALATED",
            targetType: "Report",
            targetId: r._id,
            after: { reason: "two_x_sla", slaEscalatedAt: now },
          }).catch(() => {});
        }
      }
    }
  }
  return { escalated: overdue.length, breached, escalatedToOwner };
};

export const technicianResponseReminderJob = async () => {
  const now = new Date();
  const due = await Report.find({
    status: { $in: ["open", "under_review"] },
    technicianId: { $ne: null },
    technicianRespondedAt: null,
    responseReminderSentAt: null,
    technicianResponseDueAt: { $lte: now },
  })
    .select("_id bookingId technicianId technicianResponseDueAt")
    .limit(100)
    .lean();

  let reminded = 0;
  for (const r of due) {
    const claimed = await Report.updateOne(
      { _id: r._id, responseReminderSentAt: null },
      { $set: { responseReminderSentAt: now } }
    );
    if (claimed.modifiedCount > 0) {
      reminded += 1;
      emit(SOCKET_ROOMS.TECHNICIAN(r.technicianId), "complaint:respond_due", {
        reportId: String(r._id),
        bookingId: String(r.bookingId),
        dueAt: r.technicianResponseDueAt,
      });
    }
  }
  return { reminded };
};
