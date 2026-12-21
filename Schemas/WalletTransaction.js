import mongoose from "mongoose";

const walletTransactionSchema = new mongoose.Schema(
  {
    technicianId: { type: mongoose.Schema.Types.ObjectId, ref: "TechnicianProfile" },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: "ServiceBooking" },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment" },
    withdrawalId: { type: mongoose.Schema.Types.ObjectId, ref: "WithdrawalRequest", default: null },
    // Integer paise
    amountPaise: { type: Number, required: true, min: 0 },
    // Legacy rupee mirror (migration window)
    amount: { type: Number, default: null },
    type: {
      type: String,
      enum: ["credit", "debit"],
      required: true,
    },
    source: {
      type: String,
      enum: ["job", "tip", "withdraw", "adjustment", "bonus", "penalty", "refund", "penalty_reversal"],
      required: true,
    },
    // Global idempotency key — "job:<bookingId>", "withdrawal:<withdrawalId>",
    // "withdrawal-refund:<withdrawalId>", "penalty:<bookingId>" ...
    idempotencyKey: {
      type: String,
      default: null,
      unique: true,
      sparse: true,
    },
    note: { type: String, trim: true },
    reason: { type: String, trim: true },
    // Passbook / audit-grade ledger metadata (additive; backward-compatible)
    entryType: {
      type: String,
      enum: [
        "JOB_EARNING",
        "TIP",
        "PENALTY",
        "PENALTY_REVERSAL",
        "ADMIN_ADJUSTMENT",
        "BONUS",
        "PAYOUT_HOLD",
        "PAYOUT_SETTLED",
        "PAYOUT_REVERSAL",
        "DUE_RECOVERY",
        "REFUND",
        null,
      ],
      default: null,
      index: true,
    },
    direction: {
      type: String,
      enum: ["CREDIT", "DEBIT", null],
      default: null,
    },
    grossAmountPaise: { type: Number, default: 0, min: 0 },
    commissionAmountPaise: { type: Number, default: 0, min: 0 },
    gstAmountPaise: { type: Number, default: 0, min: 0 },
    // Signed integer paise (+ for CREDIT, - for DEBIT)
    netAmountPaise: { type: Number, default: null },
    // Signed net balance snapshot (availableBalancePaise - outstandingDuesPaise)
    balanceAfterPaise: { type: Number, default: null },
    referenceId: { type: String, trim: true, default: null, index: true },
    penaltyDeductionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianPenaltyDeduction",
      default: null,
    },
    reasonNote: { type: String, trim: true, default: null },
    createdBy: {
      actorType: {
        type: String,
        enum: ["SYSTEM", "ADMIN", "TECHNICIAN"],
        default: "SYSTEM",
      },
      actorId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
      },
      label: {
        type: String,
        trim: true,
        default: "SYSTEM",
      },
    },
  },
  { timestamps: true }
);

// Find ledger entries linked to a withdrawal (reserve debit / refund credit)
walletTransactionSchema.index({ withdrawalId: 1, type: 1 });

// ✅ One job-credit per booking (prevents double-credit)
walletTransactionSchema.index(
  { bookingId: 1, type: 1, source: 1 },
  {
    unique: true,
    partialFilterExpression: {
      // $ne is not allowed in partialFilterExpression (CannotCreateIndex);
      // $type matches only real ObjectIds, so null/missing rows stay outside.
      bookingId: { $type: "objectId" },
      type: "credit",
      source: "job",
    },
    name: "uniq_job_credit_per_booking",
  }
);

// P0: wallet ledger lookups — technician transaction lists + earnings summaries
walletTransactionSchema.index({ technicianId: 1, type: 1, source: 1 });
walletTransactionSchema.index({ technicianId: 1, entryType: 1, createdAt: -1 });
walletTransactionSchema.index({ technicianId: 1, createdAt: -1 });

// Append-only passbook invariant: ledger entries cannot be mutated or deleted.
const blockLedgerMutation = function () {
  const err = new Error("WalletTransaction is append-only and immutable");
  err.statusCode = 403;
  throw err;
};

for (const op of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
]) {
  walletTransactionSchema.pre(op, blockLedgerMutation);
}

export default mongoose.models.WalletTransaction || mongoose.model("WalletTransaction", walletTransactionSchema);