import GlobalSetting from "../Schemas/GlobalSetting.js";
import PenaltyPolicy from "../Schemas/PenaltyPolicy.js";
import { writeAuditLog } from "../Utils/audit.js";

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

  const before = await GlobalSetting.findOne({ key: PENALTY_POLICY_KEY }).lean();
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
    { upsert: true, returnDocument: "after" }
  ).lean();

  await writeAuditLog({
    action: "PENALTY_POLICY_UPDATED",
    targetType: "GlobalSetting",
    targetId: doc?._id || null,
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Owner",
    before: { amountPaise: normalizePolicyAmount(before?.value) },
    after: { amountPaise: amount },
  }).catch(() => {});

  return {
    policyKey: POST_COMPLETION_CANCELLATION_POLICY,
    amountPaise: normalizePolicyAmount(doc?.value),
    source: "global_setting",
  };
};

export const listPenaltyPolicies = async ({ party = null, event = null, activeOnly = false } = {}) => {
  const query = {};
  if (party) query.party = party;
  if (event) query.event = event;
  if (activeOnly) query.active = true;
  return PenaltyPolicy.find(query).sort({ party: 1, event: 1, stage: 1, offenceNo: 1 }).lean();
};

export const upsertPenaltyPolicy = async ({
  id = null,
  party,
  event,
  stage = "any",
  offenceNo = 1,
  amountPaise,
  compensationPaise = 0,
  strikeWeight = 1,
  active = true,
  adminUser = null,
}) => {
  if (!["technician", "customer"].includes(party)) {
    const err = new Error("party must be technician or customer");
    err.statusCode = 400;
    throw err;
  }
  if (!event || !String(event).trim()) {
    const err = new Error("event is required");
    err.statusCode = 400;
    throw err;
  }
  const amt = Math.round(Number(amountPaise));
  const comp = Math.round(Number(compensationPaise) || 0);
  if (!Number.isFinite(amt) || amt < 0 || !Number.isFinite(comp) || comp < 0) {
    const err = new Error("amountPaise and compensationPaise must be non-negative integers");
    err.statusCode = 400;
    throw err;
  }

  const filter = id
    ? { _id: id }
    : { party, event: String(event).trim(), stage, offenceNo: Math.max(1, Math.round(Number(offenceNo) || 1)) };

  const before = await PenaltyPolicy.findOne(filter).lean();
  const doc = await PenaltyPolicy.findOneAndUpdate(
    filter,
    {
      $set: {
        party,
        event: String(event).trim(),
        stage,
        offenceNo: Math.max(1, Math.round(Number(offenceNo) || 1)),
        amountPaise: amt,
        compensationPaise: comp,
        strikeWeight: Math.max(0, Math.round(Number(strikeWeight) ?? 1)),
        active: Boolean(active),
        updatedBy: adminUser?.userId || null,
      },
    },
    { upsert: true, returnDocument: "after" }
  ).lean();

  await writeAuditLog({
    action: before ? "PENALTY_POLICY_RULE_UPDATED" : "PENALTY_POLICY_RULE_CREATED",
    targetType: "PenaltyPolicy",
    targetId: doc._id,
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Owner",
    before: before ? { amountPaise: before.amountPaise, compensationPaise: before.compensationPaise, active: before.active } : null,
    after: { party, event: doc.event, stage: doc.stage, offenceNo: doc.offenceNo, amountPaise: amt, compensationPaise: comp, active: doc.active },
  }).catch(() => {});

  return doc;
};

/**
 * Resolves the active PenaltyPolicy rule for (party, event, stage, offenceNo),
 * falling back from exact stage -> "any" stage and from highest matching offenceNo <= N.
 */
export const resolvePenaltyRule = async ({ party, event, stage = "any", offenceNo = 1 }) => {
  const candidates = await PenaltyPolicy.find({
    party,
    event,
    active: true,
    stage: { $in: [stage, "any"] },
    offenceNo: { $lte: Math.max(1, Number(offenceNo) || 1) },
  })
    .sort({ offenceNo: -1 })
    .lean();

  if (!candidates.length) return null;
  const exactStage = candidates.find((c) => c.stage === stage);
  return exactStage || candidates[0];
};
