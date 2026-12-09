import Payment from "../Schemas/Payment.js";
import Refund from "../Schemas/Refund.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import { writeAuditLog } from "./audit.js";
import { postLedgerEntry } from "./ledger.js";
import { toPaise } from "./money.js";
import { autoProcessRefund, createRefund } from "./refundEngine.js";
import { getRefundPolicy } from "./refundPolicy.js";
import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import { paiseToRupees } from "./money.js";
import { CANCELLATION_FEE_TECH_SHARE_PERCENT } from "./schedulingConfig.js";

/**
 * QA BF2: credit the assigned technician a share of a fee retained from a
 * customer cancellation. Idempotent per booking; the ledger row is inserted
 * first and the balance moves only when that insert wins.
 */
export const creditTechnicianCancellationShare = async ({
  booking,
  retainedFeePaise,
  sharePercent = CANCELLATION_FEE_TECH_SHARE_PERCENT,
}) => {
  const technicianId = booking?.technicianId;
  if (!technicianId || retainedFeePaise <= 0 || sharePercent <= 0) return { creditedPaise: 0 };
  if (booking.cancellationStatus && booking.cancellationStatus !== "customer_cancelled") {
    return { creditedPaise: 0 };
  }
  const sharePaise = Math.floor((retainedFeePaise * sharePercent) / 100);
  if (sharePaise <= 0) return { creditedPaise: 0 };

  const session = await mongoose.startSession();
  try {
    let credited = 0;
    await session.withTransaction(async () => {
      credited = 0;
      try {
        await WalletTransaction.create(
          [
            {
              technicianId,
              bookingId: booking._id,
              amountPaise: sharePaise,
              amount: paiseToRupees(sharePaise),
              type: "credit",
              source: "bonus",
              entryType: "BONUS",
              direction: "CREDIT",
              grossAmountPaise: sharePaise,
              netAmountPaise: sharePaise,
              idempotencyKey: `cancellation-share:${booking._id}`,
              note: `Cancellation compensation (${sharePercent}% of ₹${paiseToRupees(retainedFeePaise)} fee)`,
              reason: "customer_cancellation_fee_share",
              createdBy: { actorType: "SYSTEM", actorId: null, label: "SYSTEM" },
            },
          ],
          { session }
        );
      } catch (e) {
        if (e?.code === 11000) return; // already credited
        throw e;
      }
      const tech = await TechnicianProfile.findOneAndUpdate(
        { _id: technicianId },
        { $inc: { availableBalancePaise: sharePaise, lifetimeEarnedPaise: sharePaise, walletVersion: 1 } },
        { returnDocument: "after", session, projection: { availableBalancePaise: 1 } }
      );
      if (!tech) throw new Error("Technician profile not found for cancellation share");
      await TechnicianProfile.updateOne(
        { _id: technicianId },
        { $set: { walletBalance: paiseToRupees(tech.availableBalancePaise || 0) } },
        { session }
      );
      credited = sharePaise;
    });
    return { creditedPaise: credited };
  } finally {
    await session.endSession();
  }
};

const AUTO_FEE_REFERENCE = "auto_retained_from_prepayment";
const CANCELLATION_RECOVERY_MAX_ATTEMPTS = 5;
const CANCELLATION_RECOVERY_WINDOW_MS = 5 * 60 * 1000;

const isOnlineRefundSource = (payment) =>
  payment?.provider === "razorpay" && Boolean(payment?.providerPaymentId);

const isActionableRefund = (refund) =>
  refund?.autoProcess === true && ["draft", "verified", "approved"].includes(refund.status);

export const settleCancellationPayment = async ({
  booking = null,
  bookingId = null,
  feePaise = 0,
  reason = "customer_cancellation",
  autoRefund = true,
}) => {
  const id = booking?._id || bookingId;
  if (!id) return { status: "invalid_booking", refundStatus: null, refundAmountPaise: 0 };

  const [currentBooking, payment] = await Promise.all([
    ServiceBooking.findById(id).lean(),
    Payment.findOne({ bookingId: id }).lean(),
  ]);

  if (!payment || payment.status !== "success") {
    return { status: "no_captured_payment", refundStatus: null, refundAmountPaise: 0 };
  }

  const capturedPaise = toPaise(payment.capturedAmountPaise ?? payment.totalAmountPaise);
  const alreadyRefundedPaise = toPaise(payment.amountRefundedPaise || 0);
  const requestedFeePaise = Math.max(0, toPaise(feePaise));
  const idempotencyKey = `cancellation-refund:${id}`;

  let refund = await Refund.findOne({ idempotencyKey }).lean();
  let retainedFeePaise = 0;
  let refundAmountPaise = 0;

  if (currentBooking?.cancellationSettlementAt) {
    retainedFeePaise = Math.max(0, toPaise(currentBooking.cancellationFeeCollectedPaise));
    refundAmountPaise = Math.max(0, toPaise(currentBooking.cancellationRefundAmountPaise));
    if (!refund && refundAmountPaise > 0) {
      refund = await Refund.findOne({ bookingId: id, paymentId: payment._id }).lean();
    }
  } else if (refund) {
    refundAmountPaise = Math.max(0, toPaise(refund.netRefundPaise));
    const reservedRefundPaise = alreadyRefundedPaise >= refundAmountPaise ? refundAmountPaise : 0;
    const otherRefundedPaise = Math.max(0, alreadyRefundedPaise - reservedRefundPaise);
    retainedFeePaise = Math.max(0, capturedPaise - otherRefundedPaise - refundAmountPaise);
  } else {
    const refundablePaise = Math.max(0, capturedPaise - alreadyRefundedPaise);
    if (refundablePaise <= 0) {
      return { status: "nothing_refundable", refundStatus: null, refundAmountPaise: 0 };
    }
    retainedFeePaise = Math.min(requestedFeePaise, refundablePaise);
    refundAmountPaise = Math.max(0, refundablePaise - retainedFeePaise);
  }

  const now = new Date();
  const bookingUpdate = {
    cancellationFeeCollectedPaise: retainedFeePaise,
    cancellationRefundAmountPaise: refundAmountPaise,
    cancellationSettlementAt: currentBooking?.cancellationSettlementAt || now,
  };

  if (retainedFeePaise <= 0) {
    bookingUpdate.cancellationFeeStatus = "waived";
  } else if (retainedFeePaise >= requestedFeePaise) {
    bookingUpdate.cancellationFeeStatus = "collected";
    bookingUpdate.cancellationFeeCollectedAt =
      currentBooking?.cancellationFeeCollectedAt || now;
    bookingUpdate.cancellationFeeCollectionReference =
      currentBooking?.cancellationFeeCollectionReference || AUTO_FEE_REFERENCE;
  } else {
    bookingUpdate.cancellationFeeStatus = "not_collected";
    bookingUpdate.cancellationFeeCollectionReference = "auto_partial_retention";
  }

  if (retainedFeePaise > 0) {
    await postLedgerEntry({
      type: "cancellation_fee",
      direction: "credit",
      amountPaise: retainedFeePaise,
      idempotencyKey: `cancellation-fee:${id}:auto`,
      refs: { bookingId: id, paymentId: payment._id },
      description: `Cancellation fee retained from prepaid booking (${reason})`,
      metadata: {
        requestedFeePaise,
        refundablePaise: capturedPaise - alreadyRefundedPaise,
        alreadyRefundedPaise,
        refundAmountPaise,
      },
    });
  }

  if (retainedFeePaise > 0) {
    try {
      await creditTechnicianCancellationShare({ booking: currentBooking, retainedFeePaise });
    } catch (error) {
      console.error(`[CancellationSettlement] tech share booking ${id}: ${error?.message || error}`);
    }
  }

  if (!refund && refundAmountPaise > 0 && autoRefund && isOnlineRefundSource(payment)) {
    try {
      const policy = await getRefundPolicy();
      refund = await createRefund({
        paymentId: payment._id,
        requestedPaise: refundAmountPaise,
        reason,
        faultParty: "platform",
        initiatedBy: null,
        actorRole: "System",
        note: `Automatic cancellation refund (${reason})`,
        idempotencyKey,
        autoProcess: refundAmountPaise <= policy.REFUND_DUAL_APPROVAL_ABOVE_PAISE,
      });
    } catch (error) {
      console.error(`[CancellationSettlement] booking ${id}: ${error?.message || error}`);
      refund = await Refund.findOne({ idempotencyKey }).lean().catch(() => null);
    }
  }

  if (isActionableRefund(refund)) {
    try {
      refund = await autoProcessRefund(refund._id);
    } catch (error) {
      console.error(`[CancellationSettlement] auto-process booking ${id}: ${error?.message || error}`);
    }
  }

  let refundStatus = "not_required";
  if (refund) {
    refundStatus = refund.status;
  } else if (refundAmountPaise > 0) {
    refundStatus = "manual_refund_required";
  } else if (currentBooking?.cancellationRefundStatus) {
    refundStatus = currentBooking.cancellationRefundStatus;
  }

  bookingUpdate.cancellationRefundStatus = refundStatus;
  if (refund?._id) bookingUpdate.cancellationRefundId = refund._id;

  await ServiceBooking.updateOne({ _id: id }, { $set: bookingUpdate });

  await writeAuditLog({
    action: "CANCELLATION_PAYMENT_SETTLED",
    targetType: "ServiceBooking",
    targetId: id,
    actor: null,
    actorRole: "System",
    after: {
      reason,
      requestedFeePaise,
      retainedFeePaise,
      refundAmountPaise,
      refundStatus,
      refundId: refund?._id ? String(refund._id) : null,
      paymentId: String(payment._id),
    },
    reason: `Automatic cancellation settlement (${reason})`,
    metadata: { bookingId: String(id), paymentId: String(payment._id) },
  });

  return {
    status: refundStatus,
    refundStatus: refund?.status || (refundAmountPaise > 0 ? "manual_refund_required" : null),
    feeStatus: bookingUpdate.cancellationFeeStatus,
    retainedFeePaise,
    refundAmountPaise,
    refundId: refund?._id || null,
  };
};

/**
 * Keep the cancellation record in sync with refund lifecycle events
 * (approval/execution failure/manual-bank settlement). Only updates the
 * booking that owns this exact refund, so unrelated refunds cannot overwrite
 * another cancellation's state.
 */
export const syncCancellationRefundStatus = async ({ bookingId, refundId, status }) => {
  if (!bookingId || !refundId || !status) return false;
  const result = await ServiceBooking.updateOne(
    { _id: bookingId, cancellationRefundId: refundId },
    { $set: { cancellationRefundStatus: status } }
  );
  return (result.modifiedCount || 0) > 0;
};

/**
 * Bounded recovery for cancellations whose settlement/refund was interrupted
 * (crash between cancel claim and settlement, or a stale retry_pending).
 * Uses the booking itself as a short lease so overlapping cron ticks do not
 * double-process. The refund creation key (`cancellation-refund:<booking>`)
 * remains the final idempotency guard.
 */
export const recoverPendingCancellationSettlements = async ({
  limit = 25,
  now = new Date(),
} = {}) => {
  const candidates = await ServiceBooking.find({
    status: { $in: ["cancelled", "canceled"] },
    paymentStatus: "paid",
    cancellationStatus: {
      $in: ["customer_cancelled", "technician_cancelled", "system_cancelled", "admin_cancelled"],
    },
    $and: [
      {
        $or: [
          { cancellationRecoveryNextAt: null },
          { cancellationRecoveryNextAt: { $exists: false } },
          { cancellationRecoveryNextAt: { $lte: now } },
        ],
      },
      {
        $or: [
          { cancellationRecoveryAttempts: { $lt: CANCELLATION_RECOVERY_MAX_ATTEMPTS } },
          { cancellationRecoveryAttempts: { $exists: false } },
        ],
      },
      {
        $or: [
          { cancellationSettlementAt: null },
          { cancellationRefundStatus: "retry_pending" },
        ],
      },
      { cancellationRefundStatus: { $nin: ["processed", "executing", "manual_refund_required", "failed", "unrefundable_source"] } },
    ],
  })
    .sort({ cancellationRecoveryNextAt: 1, cancelledAt: 1 })
    .limit(limit)
    .lean();

  const summary = { checked: 0, recovered: 0, retryScheduled: 0, failed: 0 };
  for (const booking of candidates) {
    // Atomic lease: only one worker may process this booking until the next
    // window. A stale lease (crashed worker) becomes eligible again.
    const claimed = await ServiceBooking.findOneAndUpdate(
      {
        _id: booking._id,
        $or: [
          { cancellationRecoveryNextAt: null },
          { cancellationRecoveryNextAt: { $exists: false } },
          { cancellationRecoveryNextAt: { $lte: now } },
        ],
      },
      {
        $set: {
          cancellationRecoveryLastAt: now,
          cancellationRecoveryNextAt: new Date(now.getTime() + CANCELLATION_RECOVERY_WINDOW_MS),
        },
      },
      { returnDocument: "after" }
    ).lean();
    if (!claimed) continue;
    summary.checked += 1;

    try {
      const result = await settleCancellationPayment({
        bookingId: claimed._id,
        feePaise: claimed.cancellationFeePaise || 0,
        reason: "cancellation_recovery",
      });
      const retryable = ["retry_pending"].includes(result.status);
      if (retryable) {
        const attempts = Math.min(
          CANCELLATION_RECOVERY_MAX_ATTEMPTS,
          (claimed.cancellationRecoveryAttempts || 0) + 1
        );
        await ServiceBooking.updateOne(
          { _id: claimed._id },
          {
            $set: {
              cancellationRecoveryAttempts: attempts,
              cancellationRecoveryNextAt: new Date(
                now.getTime() + CANCELLATION_RECOVERY_WINDOW_MS * 2 ** attempts
              ),
            },
          }
        );
        summary.retryScheduled += 1;
      } else {
        await ServiceBooking.updateOne(
          { _id: claimed._id },
          {
            $set: {
              cancellationRecoveryAttempts: 0,
              cancellationRecoveryNextAt: null,
            },
          }
        );
        summary.recovered += 1;
      }
    } catch (error) {
      const attempts = Math.min(
        CANCELLATION_RECOVERY_MAX_ATTEMPTS,
        (claimed.cancellationRecoveryAttempts || 0) + 1
      );
      await ServiceBooking.updateOne(
        { _id: claimed._id },
        {
          $set: {
            cancellationRecoveryAttempts: attempts,
            cancellationRecoveryLastAt: now,
            cancellationRecoveryNextAt:
              attempts >= CANCELLATION_RECOVERY_MAX_ATTEMPTS
                ? null
                : new Date(now.getTime() + CANCELLATION_RECOVERY_WINDOW_MS * 2 ** attempts),
            cancellationRefundStatus:
              attempts >= CANCELLATION_RECOVERY_MAX_ATTEMPTS
                ? "manual_refund_required"
                : "retry_pending",
          },
        }
      ).catch(() => {});
      summary.failed += 1;
      console.error(
        `[CancellationRecovery] booking ${claimed._id}: ${error?.message || error}`
      );
      await writeAuditLog({
        action: "CANCELLATION_SETTLEMENT_RECOVERY_FAILED",
        targetType: "ServiceBooking",
        targetId: claimed._id,
        actor: null,
        actorRole: "System",
        after: { attempts, error: String(error?.message || error) },
        reason: "Cancellation settlement recovery failed; bounded retry scheduled",
      }).catch(() => {});
    }
  }
  return summary;
};
