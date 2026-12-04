import mongoose from "mongoose";

const customerRefundPayoutSchema = new mongoose.Schema(
  {
    refundId: { type: mongoose.Schema.Types.ObjectId, ref: "Refund", required: true, unique: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    amountPaise: { type: Number, default: 0, min: 0 },
    destination: {
      type: { type: String, enum: ["bank", "vpa"], default: "bank" },
      accountNumber: { type: String, default: null },
      ifscCode: { type: String, default: null },
      accountName: { type: String, default: null },
      vpa: { type: String, default: null },
    },
    nameMatch: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["pending_approval", "approved", "processing", "paid", "failed", "rejected", "cancelled"],
      default: "pending_approval",
    },
    providerPayoutId: { type: String, default: null },
    rail: { type: String, default: "manual_bank" },
    utr: { type: String, default: null, trim: true },
    proofUrl: { type: String, default: null, trim: true },
    payoutMode: { type: String, default: null, trim: true },
    transferDate: { type: Date, default: null },
    recordedAt: { type: Date, default: null },
    failureReason: { type: String, default: null, trim: true },
    executedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    executedAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: null },
    idempotencyKey: { type: String, default: null, unique: true, sparse: true },
    dualApprovedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancellationReason: { type: String, default: null, trim: true },
    cancelApprovalRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ApprovalRequest",
      default: null,
    },
  },
  { timestamps: true }
);

customerRefundPayoutSchema.index({ customerId: 1, createdAt: -1 });
customerRefundPayoutSchema.index(
  { utr: 1 },
  {
    unique: true,
    partialFilterExpression: { utr: { $type: "string" } },
    name: "uniq_customer_refund_payout_utr",
  }
);

export default mongoose.models.CustomerRefundPayout ||
  mongoose.model("CustomerRefundPayout", customerRefundPayoutSchema);
