import mongoose from "mongoose";

const decisionSchema = new mongoose.Schema(
  {
    step: {
      type: String,
      enum: ["request", "verify", "approve", "reject", "execute", "expire"],
      required: true,
    },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, default: null },
    note: { type: String, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const approvalRequestSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: [
        "refund",
        "penalty",
        "penalty_reversal",
        "withdrawal",
        "customer_payout",
        "settings_change",
        "appeal",
        "refund_abandonment",
        "revert_release",
        "revert_repay",
      ],
      required: true,
      index: true,
    },
    entityType: { type: String, required: true, index: true },
    entityId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    amountPaise: { type: Number, default: 0, min: 0 },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    executedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    status: {
      type: String,
      enum: ["pending", "verified", "approved", "executed", "rejected", "expired"],
      default: "pending",
      index: true,
    },
    requiresDualApproval: { type: Boolean, default: false },
    decisions: { type: [decisionSchema], default: [] },
    expiresAt: { type: Date, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

approvalRequestSchema.index({ entityType: 1, entityId: 1, type: 1 });
approvalRequestSchema.index({ status: 1, type: 1, createdAt: -1 });

export default mongoose.models.ApprovalRequest ||
  mongoose.model("ApprovalRequest", approvalRequestSchema);
