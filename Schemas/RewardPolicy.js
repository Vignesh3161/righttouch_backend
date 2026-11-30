import mongoose from "mongoose";

/**
 * 🏷 REWARD POLICY — versioned, admin-governed customer rewards rules.
 *
 * Only ONE version is active at a time (partial unique index). Awards stamp
 * `policyVersion` + calculation inputs so later policy changes never rewrite
 * history. Integer-only math: rate stored as basis points (150 = 1.5%).
 *
 * Conversion is fixed: 100 coins = ₹1, i.e. 1 coin == 1 paise of reward
 * value. Earning basis is the authoritative service subtotal
 * (`financialSnapshot.baseAmountPaise`) — tips, GST and discounts excluded.
 */
const rewardPolicySchema = new mongoose.Schema(
  {
    version: { type: Number, required: true, unique: true, min: 1 },
    isActive: { type: Boolean, default: false, index: true },
    // Master switch for earning (redemption has its own Owner-controlled flag).
    earningEnabled: { type: Boolean, default: true },
    redemptionEnabled: { type: Boolean, default: false },
    // 100 = 1%. Integer-only: floor(eligiblePaise * rateBps / 10000).
    rewardRateBps: { type: Number, required: true, min: 0, max: 10000 },
    // Fixed conversion; stored for audit transparency.
    coinsPerRupee: { type: Number, default: 100, min: 1 },
    // Redemption governance (Owner approval required to enable).
    maxRedemptionPct: { type: Number, default: 20, min: 0, max: 100 },
    minRedeemCoins: { type: Number, default: 100, min: 1 },
    redemptionReservationMinutes: { type: Number, default: 30, min: 5, max: 1440 },
    // Refund policy: restore consumed coins proportionally by default.
    refundRestoresRedeemedCoins: { type: Boolean, default: true },
    minEligiblePaise: { type: Number, default: 0, min: 0 },
    maxCoinsPerBooking: { type: Number, default: null, min: 1 },
    expiryMonths: { type: Number, default: 12, min: 1, max: 60 },
    notes: { type: String, trim: true, default: null },
    // Service-level Rewards Eligibility Setup
    serviceEligibilityMode: {
      type: String,
      enum: ["ALL", "SELECTED", "EXCLUDED"],
      default: "ALL",
    },
    applicableServiceIds: [
      { type: mongoose.Schema.Types.ObjectId, ref: "Service" },
    ],
    excludedServiceIds: [
      { type: mongoose.Schema.Types.ObjectId, ref: "Service" },
    ],
    // Technician Rewards Configuration
    technicianRewards: {
      enabled: { type: Boolean, default: true },
      coinsPerRupee: { type: Number, default: 100, min: 1 },
      onTimeArrivalBonusCoins: { type: Number, default: 50, min: 0 },
      onTimeArrivalEnabled: { type: Boolean, default: true },
      fiveStarRatingBonusCoins: { type: Number, default: 100, min: 0 },
      fiveStarRatingEnabled: { type: Boolean, default: true },
      weeklyMilestoneBonusCoins: { type: Number, default: 500, min: 0 },
      weeklyMilestoneThresholdJobs: { type: Number, default: 20, min: 1 },
      weeklyMilestoneEnabled: { type: Boolean, default: true },
      zeroCancellationStreakBonusCoins: { type: Number, default: 250, min: 0 },
      zeroCancellationStreakDays: { type: Number, default: 7, min: 1 },
      zeroCancellationStreakEnabled: { type: Boolean, default: true },
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdByRole: { type: String, enum: ["Admin", "Owner", "System"], default: null },
  },
  { timestamps: true }
);

// Exactly one active policy version.
rewardPolicySchema.index(
  { isActive: 1 },
  { unique: true, partialFilterExpression: { isActive: true }, name: "uniq_active_reward_policy" }
);

export default mongoose.models.RewardPolicy ||
  mongoose.model("RewardPolicy", rewardPolicySchema);
