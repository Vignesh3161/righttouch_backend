import mongoose from "mongoose";

const breakdownSchema = new mongoose.Schema(
  {
    basePaise: { type: Number, default: 0, min: 0 },
    gstPaise: { type: Number, default: 0, min: 0 },
    tipPaise: { type: Number, default: 0, min: 0 },
    productPaise: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const refundSchema = new mongoose.Schema(
  {
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", required: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, required: true },
    bookingType: { type: String, enum: ["product", "service"], default: "service" },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    technicianId: { type: mongoose.Schema.Types.ObjectId, ref: "TechnicianProfile", default: null },

    refundClass: { type: String, enum: ["restitution", "adjudication"], required: true },
    reason: { type: String, required: true },
    faultParty: {
      type: String,
      enum: ["technician", "platform", "customer", "none", "shared"],
      default: "platform",
    },
    sharePct: { type: Number, default: 100, min: 0, max: 100 },

    reportId: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
    initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    grossPaise: { type: Number, default: 0, min: 0 },
    breakdown: { type: breakdownSchema, default: () => ({}) },
    materialCostPaise: { type: Number, default: 0, min: 0 },
    netRefundPaise: { type: Number, default: 0, min: 0 },

    clawbackRequiredPaise: { type: Number, default: 0, min: 0 },
    clawbackAppliedPaise: { type: Number, default: 0, min: 0 },
    clawbackFromReservePaise: { type: Number, default: 0, min: 0 },
    clawbackToDuesPaise: { type: Number, default: 0, min: 0 },
    commissionReversedPaise: { type: Number, default: 0, min: 0 },
    mdrLossPaise: { type: Number, default: 0, min: 0 },
    processingFeePaise: { type: Number, default: 0, min: 0 },
    gstRecoverable: { type: Boolean, default: false },
    creditNoteId: { type: mongoose.Schema.Types.ObjectId, ref: "CreditNote", default: null },

    // Per-refund hold lifecycle. The payment ceiling reservation and the
    // technician clawback remain HELD while a refund is retryable / under
    // manual review, and are settled exactly once on confirmed completion.
    // They are released only when the refund is explicitly rejected or
    // abandoned; a provider failure never silently gives the money back.
    reservationHeld: { type: Boolean, default: false },
    reservationHeldAt: { type: Date, default: null },
    reservationSettledAt: { type: Date, default: null },
    reservationReleasedAt: { type: Date, default: null },
    clawbackHeld: { type: Boolean, default: false },
    clawbackAppliedAt: { type: Date, default: null },
    clawbackSettledAt: { type: Date, default: null },
    clawbackReversedAt: { type: Date, default: null },
    clawbackAttempts: { type: Number, default: 0, min: 0 },

    rail: { type: String, enum: ["razorpay_reverse", "manual_bank"], default: "razorpay_reverse" },
    speed: { type: String, enum: ["normal", "optimum"], default: "normal" },
    providerRefundId: { type: String, default: null },
    providerStatus: { type: String, default: null },
    // Bank UTR for manual_bank refunds. Kept separate from providerRefundId so
    // an offline transfer is never mistaken for a gateway-authoritative refund.
    manualReference: { type: String, default: null, trim: true },

    status: {
      type: String,
      enum: [
        "draft",
        "verified",
        "approved",
        "executing",
        "rejected",
        "pending_execution",
        "initiated",
        "processed",
        "failed",
        "retrying",
        "manual_review",
        "unrefundable_source",
        "abandoned",
      ],
      default: "draft",
      required: true,
    },

    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    verifiedAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    executedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: null },

    // Explicit Finance abandonment: only after a separately approved
    // ApprovalRequest. The payment ceiling / clawback are released exactly
    // once and the approval-time ledger entries receive compensating credits.
    abandonRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    abandonRequestedAt: { type: Date, default: null },
    abandonApprovalRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "ApprovalRequest", default: null },
    abandonedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    abandonApprovedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    abandonedAt: { type: Date, default: null },
    abandonReason: { type: String, default: null },
    abandonmentLedgerKeys: [{ type: String }],
    creditNoteVoidedAt: { type: Date, default: null },
    sideEffectsApplied: { type: Boolean, default: false },
    approvalRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "ApprovalRequest", default: null },

    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    awaitingApproval: { type: Boolean, default: false },
    autoProcess: { type: Boolean, default: false },
    idempotencyKey: { type: String, default: null, unique: true, sparse: true },
    ledgerEntryIds: [{ type: mongoose.Schema.Types.ObjectId }],

    createdAt: { type: Date, default: null },
    executedAt: { type: Date, default: null },
    processedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

refundSchema.index({ paymentId: 1, createdAt: -1 });
refundSchema.index({ status: 1, createdAt: 1 });
// Unique only once Razorpay assigns an id. `sparse` still indexes the explicit
// null default, so it allowed a single manual (bank/UPI) refund in total.
refundSchema.index(
  { providerRefundId: 1 },
  {
    name: "uniq_provider_refund_id",
    unique: true,
    partialFilterExpression: { providerRefundId: { $type: "string" } },
  }
);
refundSchema.index({ manualReference: 1 }, { sparse: true });
refundSchema.index({ bookingId: 1 });

export default mongoose.models.Refund || mongoose.model("Refund", refundSchema);
