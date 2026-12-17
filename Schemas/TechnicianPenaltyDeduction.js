import mongoose from "mongoose";

export const PENALTY_CATEGORIES = [
  "CANCELLATION",
  "LATE_ARRIVAL",
  "NO_SHOW",
  "DAMAGE_CLAIM",
  "UNIFORM_KIT",
  "ADVANCE_RECOVERY",
  "OTHER",
];

const technicianPenaltyDeductionSchema = new mongoose.Schema(
  {
    referenceCode: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    technicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      required: true,
      index: true,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ServiceBooking",
      default: null,
      index: true,
    },
    category: {
      type: String,
      enum: PENALTY_CATEGORIES,
      required: true,
      index: true,
    },
    baseAmountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "baseAmountPaise must be an integer",
      },
    },
    gstApplicable: {
      type: Boolean,
      default: false,
    },
    gstRateBps: {
      type: Number,
      default: 0,
      min: 0,
    },
    gstAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "totalAmountPaise must be an integer",
      },
    },
    description: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 1000,
    },
    ledgerTransactionIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "WalletTransaction",
      },
    ],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    status: {
      type: String,
      enum: ["applied", "reversed"],
      default: "applied",
      index: true,
    },
    reversedAt: { type: Date, default: null },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reversalReason: { type: String, trim: true, maxlength: 1000, default: null },
    reversalTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WalletTransaction",
      default: null,
    },
    disputeStatus: {
      type: String,
      enum: ["none", "pending", "approved", "rejected"],
      default: "none",
      index: true,
    },
    disputeReason: { type: String, trim: true, maxlength: 1000, default: null },
    disputedAt: { type: Date, default: null },
    disputeReviewedAt: { type: Date, default: null },
    disputeReviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    disputeReviewNote: { type: String, trim: true, maxlength: 1000, default: null },
    sourceLedgerTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WalletTransaction",
      default: null,
      index: true,
    },
  },
  { timestamps: true }
);

technicianPenaltyDeductionSchema.index({ technicianId: 1, createdAt: -1 });

export default mongoose.models.TechnicianPenaltyDeduction ||
  mongoose.model("TechnicianPenaltyDeduction", technicianPenaltyDeductionSchema);
