import mongoose from "mongoose";

const reportSchema = new mongoose.Schema(
  {
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },

    bookingType: {
      type: String,
      enum: ["product", "service"],
      required: true,
    },

    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
    },

    
    serviceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Service",
    },

    technicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
    },

    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    complaint: {
      type: String,
      required: true,
    },

    image: String,

    status: {
      type: String,
      enum: [
        "open",
        "under_review",
        "resolved_refunded",
        "resolved_no_refund",
        "withdrawn",
        "expired",
      ],
      default: "open",
    },

    // Kind of complaint — drives Class A (automatic) vs Class B (adjudication).
    category: {
      type: String,
      enum: [
        "quality_dispute",
        "damage",
        "incomplete_work",
        "technician_misconduct",
        "goodwill",
        "product_issue",
        "post_completion_cancellation",
        "other",
      ],
      default: "quality_dispute",
    },

    refundId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Refund",
      default: null,
    },

    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    reviewedAt: { type: Date, default: null },

    resolutionNote: { type: String, default: null },

    // Financial resolution adjustments (Refund / Penalty amounts in INR & Fault allocation)
    refundAmount: { type: Number, default: 0 },
    penaltyAmount: { type: Number, default: 0 },
    faultParty: {
      type: String,
      enum: ["technician", "customer", "company", null],
      default: null,
    },

    // Post-completion cancellation penalty lifecycle. Kept separate from the
    // complaint status so Admin investigation and Owner financial approval
    // remain independently auditable.
    penaltyPolicy: {
      type: String,
      enum: ["post_completion_cancellation", null],
      default: null,
    },
    penaltyStatus: {
      type: String,
      enum: [
        "none",
        "pending_investigation",
        "pending_owner_approval",
        "applying",
        "applied",
        "rejected",
        "waived",
        "reversal_recommended",
        "reversed",
        "partially_reversed",
      ],
      default: "none",
      index: true,
    },
    policyAmountPaise: { type: Number, default: 0, min: 0 },
    recommendedPenaltyPaise: { type: Number, default: 0, min: 0 },
    approvedPenaltyPaise: { type: Number, default: 0, min: 0 },
    penaltyAppliedPaise: { type: Number, default: 0, min: 0 },
    penaltyDuesPaise: { type: Number, default: 0, min: 0 },
    penaltyTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WalletTransaction",
      default: null,
    },
    penaltyRecommendedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    penaltyRecommendedAt: { type: Date, default: null },
    penaltyRecommendationNote: { type: String, default: null },
    reversalRecommendedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reversalRecommendedAt: { type: Date, default: null },
    reversalRecommendationNote: { type: String, default: null },
    recommendedReversalPaise: { type: Number, default: 0, min: 0 },
    reversedPenaltyPaise: { type: Number, default: 0, min: 0 },
    reversalTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WalletTransaction",
      default: null,
    },
    reversalApprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reversalApprovedAt: { type: Date, default: null },
    reversalNote: { type: String, default: null },
    penaltyDecision: {
      type: String,
      enum: ["approve", "reject", "waive", null],
      default: null,
    },
    penaltyDecidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    penaltyDecidedAt: { type: Date, default: null },
    penaltyDecisionNote: { type: String, default: null },
    penaltyApprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    penaltyApprovedAt: { type: Date, default: null },
    penaltyAppliedAt: { type: Date, default: null },

    // Technician Response & Evidence
    technicianResponse: { type: String, default: null },
    technicianImages: { type: [String], default: [] },
    technicianRespondedAt: { type: Date, default: null },

    // Customer Withdrawal
    withdrawnAt: { type: Date, default: null },
    withdrawalReason: { type: String, default: null },

    // SLA deadline for admin response (complaintSlaCron escalates past this).
    slaDeadline: { type: Date, default: null },
    slaBreached: { type: Boolean, default: false },

    // Whether the complaint froze a reserve hold (audit trail).
    frozeReserve: { type: Boolean, default: false },
    payoutBlocked: { type: Boolean, default: false },

    isRead: { type: Boolean, default: false, index: true },
    readAt: { type: Date, default: null },
    readBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

reportSchema.index({ status: 1, slaDeadline: 1 });
reportSchema.index({ customerId: 1, createdAt: -1 });
reportSchema.index({ bookingId: 1, status: 1 });
reportSchema.index({ isRead: 1, status: 1 });
reportSchema.index({ penaltyStatus: 1, createdAt: -1 });
reportSchema.index({ bookingId: 1, penaltyPolicy: 1 });

export default mongoose.models.Report || mongoose.model("Report", reportSchema);
