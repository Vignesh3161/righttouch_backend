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
      required: false,
      default: null,
    },

    reporterType: {
      type: String,
      enum: ["customer", "technician", "admin"],
      default: "customer",
      index: true,
    },
    reporterId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    againstType: {
      type: String,
      enum: ["technician", "customer", "platform"],
      default: "technician",
    },
    againstId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    stageAtEvent: {
      type: String,
      enum: [
        "pre_assignment",
        "assigned",
        "en_route",
        "arrived",
        "in_progress",
        "completed",
        "post_completion",
        null,
      ],
      default: null,
    },

    complaint: {
      type: String,
      required: true,
    },

    image: String,
    customerEvidence: { type: [String], default: [] },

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
    subStatus: {
      type: String,
      enum: ["none", "pending_approval", "awaiting_info", null],
      default: "none",
    },
    resolutionType: {
      type: String,
      enum: ["refunded", "no_refund", "rejected", "expired", null],
      default: null,
    },

    // Kind of complaint — drives Class A (pre-filled) vs Class B (adjudication) vs Class C (conduct/safety).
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
        "technician_no_show",
        "technician_cancelled_late",
        "overcharge",
        "duplicate_payment",
        "customer_no_show",
        "customer_late_cancellation",
        "customer_misconduct",
        "unsafe_site",
        "customer_payment_dispute",
        "false_complaint_flag",
        "other",
      ],
      default: "quality_dispute",
    },

    recommendedOutcome: { type: mongoose.Schema.Types.Mixed, default: null },
    assignedAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    internalNotes: [
      {
        note: { type: String, required: true },
        addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        addedByRole: { type: String, default: "Admin" },
        createdAt: { type: Date, default: Date.now },
      },
    ],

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

    // Financial resolution adjustments (canonical integer paise + legacy INR alias)
    refundAmountPaise: { type: Number, default: 0, min: 0 },
    penaltyAmountPaise: { type: Number, default: 0, min: 0 },
    refundAmount: { type: Number, default: 0 },
    penaltyAmount: { type: Number, default: 0 },
    faultParty: {
      type: String,
      enum: ["technician", "customer", "company", "platform", null],
      default: null,
    },

    // Penalty lifecycle. Kept separate from complaint status so Admin investigation
    // and Owner financial approval remain independently auditable.
    penaltyPolicy: {
      type: String,
      default: null,
    },
    penaltyPolicyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PenaltyPolicy",
      default: null,
    },
    compensationPaise: { type: Number, default: 0, min: 0 },
    compensationCredited: { type: Boolean, default: false },
    customerDuesAddedPaise: { type: Number, default: 0, min: 0 },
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
    payoutRecoveryWithdrawalId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WithdrawalRequest",
      default: null,
    },
    payoutRecoveredPaise: { type: Number, default: 0, min: 0 },
    payoutRecoveredAt: { type: Date, default: null },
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
    // Latest question staff asked the customer (shown in the customer app).
    infoRequest: { type: String, default: null },
    withdrawnAt: { type: Date, default: null },
    withdrawalReason: { type: String, default: null },

    // SLA deadline for admin response (complaintSlaEscalation monitors past this).
    slaSeverity: { type: String, enum: ["critical", "high", "normal"], default: "normal" },
    slaHours: { type: Number, default: 24, min: 1 },
    slaDeadline: { type: Date, default: null },
    slaBreached: { type: Boolean, default: false },
    slaBreachedAt: { type: Date, default: null },
    slaEscalatedAt: { type: Date, default: null },
    slaOwnerEscalatedAt: { type: Date, default: null },
    slaBreachCount: { type: Number, default: 0, min: 0 },
    slaResetAt: { type: Date, default: null },
    technicianResponseDueAt: { type: Date, default: null },
    responseReminderSentAt: { type: Date, default: null },
    firstResponseAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },

    // Exposure lien & reserve freeze audit trail.
    frozeReserve: { type: Boolean, default: false },
    payoutBlocked: { type: Boolean, default: false },
    lienPaise: { type: Number, default: 0, min: 0 },

    // Appeal & Reopen (one appeal per terminal complaint, Owner decides)
    appeal: {
      status: {
        type: String,
        enum: ["none", "pending", "approved", "rejected"],
        default: "none",
      },
      reason: { type: String, default: null },
      evidence: { type: [String], default: [] },
      appealedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      appealedAt: { type: Date, default: null },
      decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      decidedAt: { type: Date, default: null },
      decisionNote: { type: String, default: null },
    },
    reopenedAt: { type: Date, default: null },
    reopenedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reopenReason: { type: String, default: null },
    reopenCount: { type: Number, default: 0, min: 0 },

    // One restoration per active complaint cycle; cleared by releaseOnResolution.
    holdRestoredAt: { type: Date, default: null },
    holdReleasedAt: { type: Date, default: null },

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
reportSchema.index({ slaSeverity: 1, status: 1 });
reportSchema.index({ bookingId: 1, penaltyPolicy: 1 });

export default mongoose.models.Report || mongoose.model("Report", reportSchema);
