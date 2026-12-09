import mongoose from "mongoose";

/**
 * QA OT2: per-number OTP budget across all OTP records and IPs.
 * One document per normalized identifier; a rolling 24h window.
 */
const otpGuardSchema = new mongoose.Schema(
  {
    identifier: { type: String, required: true, unique: true },
    windowStart: { type: Date, default: Date.now },
    sendCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
  },
  { timestamps: true }
);

// Idle guards expire 2 days after their last change.
otpGuardSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export default mongoose.models.OtpGuard || mongoose.model("OtpGuard", otpGuardSchema);
