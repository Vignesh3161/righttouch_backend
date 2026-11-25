import GlobalSetting from "../Schemas/GlobalSetting.js";

export const POST_COMPLETION_CANCELLATION_POLICY = "post_completion_cancellation";
export const PENALTY_POLICY_KEY = "penalty.postCompletionCancellationPaise";
export const DEFAULT_POST_COMPLETION_CANCELLATION_PAISE = 10000;

const normalizePolicyAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0
    ? Math.round(amount)
    : DEFAULT_POST_COMPLETION_CANCELLATION_PAISE;
};

export const getPenaltyPolicy = async () => {
  const doc = await GlobalSetting.findOne({ key: PENALTY_POLICY_KEY }).lean();
  return {
    policyKey: POST_COMPLETION_CANCELLATION_POLICY,
    amountPaise: normalizePolicyAmount(doc?.value),
    source: doc ? "global_setting" : "default",
  };
};

export const setPenaltyPolicy = async ({ amountPaise, adminUser }) => {
  const amount = Math.round(Number(amountPaise));
  if (!Number.isFinite(amount) || amount < 1) {
    const err = new Error("amountPaise must be a positive integer");
    err.statusCode = 400;
    throw err;
  }

  const doc = await GlobalSetting.findOneAndUpdate(
    { key: PENALTY_POLICY_KEY },
    {
      $set: {
        value: amount,
        updatedBy: adminUser?.userId || null,
        updatedByRole: adminUser?.role || null,
        lastUpdatedAt: new Date(),
      },
    },
    { upsert: true, new: true }
  ).lean();

  return {
    policyKey: POST_COMPLETION_CANCELLATION_POLICY,
    amountPaise: normalizePolicyAmount(doc?.value),
    source: "global_setting",
  };
};
