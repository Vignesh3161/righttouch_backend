import CancellationPolicy from "../Schemas/CancellationPolicy.js";
import { paiseToRupees } from "./money.js";

export const BOOKING_TYPES = Object.freeze(["instant", "schedule"]);

const MAX_FEE_PAISE = 1000000; // ₹10,000 per rule — sanity ceiling
const MAX_LATE_MINUTES = 1440; // 24h
const MAX_WINDOW_MINUTES = 10080; // 7 days

export const DEFAULT_CANCELLATION_RULES = Object.freeze({
  instant: Object.freeze({
    technicianLateFreeMinutes: 20,
    acceptedFeePaise: 0,
    travellingFeePaise: 5000,
    arrivedFeePaise: 12000,
    freeBeforeMinutes: 180,
    midWindowFromMinutes: 120,
    midWindowFeePaise: 5000,
    lateWindowFeePaise: 10000,
  }),
  schedule: Object.freeze({
    technicianLateFreeMinutes: 15,
    acceptedFeePaise: 0,
    travellingFeePaise: 5000,
    arrivedFeePaise: 12000,
    freeBeforeMinutes: 180,
    midWindowFromMinutes: 120,
    midWindowFeePaise: 5000,
    lateWindowFeePaise: 10000,
  }),
});

const policyError = (message, statusCode = 400, code = "INVALID_CANCELLATION_POLICY") => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

export const normalizeBookingType = (value) => {
  const normalized = String(value || "").toLowerCase();
  if (normalized === "schedule" || normalized === "scheduled") return "schedule";
  return "instant";
};

const plainRules = (rules) => {
  const source = rules?.toObject ? rules.toObject() : rules || {};
  return { ...source };
};

const toIntInRange = (value, { fallback, min = 0, max = MAX_FEE_PAISE, label }) => {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) throw policyError(`${label} must be a number`);
  const rounded = Math.round(num);
  if (rounded < min || rounded > max) {
    throw policyError(`${label} must be between ${min} and ${max}`);
  }
  return rounded;
};

export const getDefaultRules = (bookingType) => ({
  ...DEFAULT_CANCELLATION_RULES[normalizeBookingType(bookingType)],
});

export const validateCancellationRules = (bookingType, input = {}) => {
  const type = normalizeBookingType(bookingType);
  const defaults = getDefaultRules(type);
  const source = input && typeof input === "object" ? input : {};

  const rules = {
    technicianLateFreeMinutes: toIntInRange(source.technicianLateFreeMinutes, {
      fallback: defaults.technicianLateFreeMinutes,
      min: 0,
      max: MAX_LATE_MINUTES,
      label: "Technician late free minutes",
    }),
    acceptedFeePaise: toIntInRange(source.acceptedFeePaise, {
      fallback: defaults.acceptedFeePaise,
      label: "Accepted fee",
    }),
    travellingFeePaise: toIntInRange(source.travellingFeePaise, {
      fallback: defaults.travellingFeePaise,
      label: "Travelling fee",
    }),
    arrivedFeePaise: toIntInRange(source.arrivedFeePaise, {
      fallback: defaults.arrivedFeePaise,
      label: "Arrived fee",
    }),
    freeBeforeMinutes: toIntInRange(source.freeBeforeMinutes, {
      fallback: defaults.freeBeforeMinutes,
      min: 0,
      max: MAX_WINDOW_MINUTES,
      label: "Free cancellation window",
    }),
    midWindowFromMinutes: toIntInRange(source.midWindowFromMinutes, {
      fallback: defaults.midWindowFromMinutes,
      min: 0,
      max: MAX_WINDOW_MINUTES,
      label: "Reduced-fee window",
    }),
    midWindowFeePaise: toIntInRange(source.midWindowFeePaise, {
      fallback: defaults.midWindowFeePaise,
      label: "Reduced-window fee",
    }),
    lateWindowFeePaise: toIntInRange(source.lateWindowFeePaise, {
      fallback: defaults.lateWindowFeePaise,
      label: "Late-window fee",
    }),
  };

  if (rules.midWindowFromMinutes >= rules.freeBeforeMinutes) {
    throw policyError("The reduced-fee window must start before the free cancellation window ends.");
  }

  return rules;
};

const loadPolicy = async (bookingType, status) =>
  CancellationPolicy.findOne({ bookingType: normalizeBookingType(bookingType), status }).lean();

export const getPublishedPolicy = async (bookingType) =>
  loadPolicy(bookingType, "published");

export const getCancellationPolicyState = async (bookingType) => {
  const type = normalizeBookingType(bookingType);
  const [published, draft] = await Promise.all([
    loadPolicy(type, "published"),
    loadPolicy(type, "draft"),
  ]);
  const defaults = getDefaultRules(type);
  const effective = draft?.rules || published?.rules || defaults;

  return {
    bookingType: type,
    rules: { ...defaults, ...plainRules(effective) },
    source: draft ? "draft" : published ? "published" : "default",
    published: published
      ? {
          version: published.version,
          rules: { ...defaults, ...plainRules(published.rules) },
          publishedAt: published.publishedAt || published.updatedAt || null,
        }
      : null,
    draft: draft
      ? {
          rules: { ...defaults, ...plainRules(draft.rules) },
          updatedAt: draft.updatedAt || null,
        }
      : null,
    defaults,
  };
};

export const getCancellationPolicyOverview = async () => {
  const [instant, scheduled] = await Promise.all([
    getCancellationPolicyState("instant"),
    getCancellationPolicyState("schedule"),
  ]);
  return { instant, scheduled };
};

export const saveDraftPolicy = async ({ bookingType, rules, actorId = null }) => {
  const type = normalizeBookingType(bookingType);
  const normalized = validateCancellationRules(type, rules);

  const latest = await CancellationPolicy.findOne({ bookingType: type })
    .sort({ version: -1 })
    .select("version")
    .lean();
  const nextVersion = (latest?.version || 0) + 1;

  try {
    return await CancellationPolicy.findOneAndUpdate(
      { bookingType: type, status: "draft" },
      {
        $set: {
          rules: normalized,
          updatedBy: actorId || null,
          lockKey: `${type}:draft`,
        },
        $setOnInsert: {
          bookingType: type,
          version: nextVersion,
          status: "draft",
          createdBy: actorId || null,
        },
      },
      { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    // A concurrent draft insert may win the unique draft slot; retry once.
    if (err?.code === 11000) {
      return CancellationPolicy.findOneAndUpdate(
        { bookingType: type, status: "draft" },
        {
          $set: {
            rules: normalized,
            updatedBy: actorId || null,
            lockKey: `${type}:draft`,
          },
        },
        { returnDocument: "after" }
      );
    }
    throw err;
  }
};

export const publishPolicy = async ({ bookingType, rules, actorId = null }) => {
  const type = normalizeBookingType(bookingType);

  const draft = rules !== undefined
    ? await saveDraftPolicy({ bookingType: type, rules, actorId })
    : await CancellationPolicy.findOne({ bookingType: type, status: "draft" });

  if (!draft) {
    throw policyError("Save the policy as a draft before publishing.", 400, "DRAFT_REQUIRED");
  }
  if (draft.status !== "draft") {
    throw policyError("This policy draft was already published. Refresh and retry.", 409, "DRAFT_ALREADY_PUBLISHED");
  }

  const previous = await CancellationPolicy.findOne({ bookingType: type, status: "published" });
  const latest = await CancellationPolicy.findOne({
    bookingType: type,
    status: { $ne: "draft" },
  })
    .sort({ version: -1 })
    .select("version")
    .lean();
  const nextVersion = Math.max(
    (Number(latest?.version) || 0) + 1,
    Number(draft.version) || 1
  );

  if (previous) {
    await CancellationPolicy.updateOne(
      { _id: previous._id, status: "published" },
      { $set: { status: "archived", archivedAt: new Date(), lockKey: null } }
    );
  }

  try {
    const published = await CancellationPolicy.findOneAndUpdate(
      { _id: draft._id, status: "draft" },
      {
        $set: {
          status: "published",
          version: nextVersion,
          lockKey: `${type}:published`,
          publishedAt: new Date(),
          publishedBy: actorId || null,
          updatedBy: actorId || null,
        },
      },
      { returnDocument: "after" }
    );

    if (!published) {
      throw policyError("Policy draft changed concurrently. Refresh and retry.", 409, "POLICY_CONFLICT");
    }
    return published;
  } catch (err) {
    if (previous) {
      await CancellationPolicy.updateOne(
        { _id: previous._id },
        { $set: { status: "published", archivedAt: null, lockKey: `${type}:published` } }
      ).catch(() => {});
    }
    throw err;
  }
};

export const buildCancellationPolicySnapshot = async (bookingType) => {
  const type = normalizeBookingType(bookingType);
  const policy = await getPublishedPolicy(type);
  if (!policy) return null;
  return {
    policyId: String(policy._id),
    version: policy.version,
    bookingType: type,
    rules: { ...getDefaultRules(type), ...plainRules(policy.rules) },
    snapshottedAt: new Date().toISOString(),
  };
};

export const resolveRulesForBooking = async (booking) => {
  const type = normalizeBookingType(booking?.bookingType);
  const defaults = getDefaultRules(type);
  const snapshotRules = booking?.cancellationPolicySnapshot?.rules;
  if (snapshotRules && typeof snapshotRules === "object") {
    return {
      bookingType: type,
      rules: { ...defaults, ...plainRules(snapshotRules) },
      policyVersion: Number(booking.cancellationPolicySnapshot.version) || 0,
      source: "snapshot",
    };
  }

  const published = await getPublishedPolicy(type);
  if (published) {
    return {
      bookingType: type,
      rules: { ...defaults, ...plainRules(published.rules) },
      policyVersion: published.version,
      source: "published",
    };
  }

  return { bookingType: type, rules: defaults, policyVersion: 0, source: "default" };
};

const isTechnicianLate = (booking, rules, now) => {
  const minutes = Number(rules?.technicianLateFreeMinutes) || 0;
  if (minutes <= 0) return false;
  const nowMs = now.getTime();
  const status = String(booking?.status || "");

  if (normalizeBookingType(booking?.bookingType) === "instant") {
    // QA C1: a technician still travelling past the free window is late too.
    if (!["accepted", "on_the_way"].includes(status) || !booking?.assignedAt) return false;
    return nowMs - new Date(booking.assignedAt).getTime() > minutes * 60000;
  }

  if (!["accepted", "on_the_way"].includes(status) || !booking?.scheduledAt) return false;
  return nowMs > new Date(booking.scheduledAt).getTime() + minutes * 60000;
};

export const computeCancellationFee = ({ booking, rules, now = new Date() }) => {
  const safeRules = { ...getDefaultRules(booking?.bookingType), ...plainRules(rules) };
  const type = normalizeBookingType(booking?.bookingType);
  const status = String(booking?.status || "");

  if (isTechnicianLate(booking, safeRules, now)) {
    return { feePaise: 0, rule: "technician_late_free" };
  }

  if (status === "in_progress") {
    // Customer self-cancellation is blocked at the controller. Admin
    // cancellation after work starts is priced at the late-window fee rather
    // than silently becoming a free cancellation.
    return { feePaise: safeRules.lateWindowFeePaise, rule: "in_progress_admin_cancel" };
  }

  if (status === "reached") {
    return { feePaise: safeRules.arrivedFeePaise, rule: "technician_arrived" };
  }

  if (status === "on_the_way") {
    return { feePaise: safeRules.travellingFeePaise, rule: "technician_travelling" };
  }

  if (type === "instant") {
    // Pending / broadcasted / accepted before travel: no fee by default.
    return { feePaise: safeRules.acceptedFeePaise, rule: "instant_accepted_or_pending" };
  }

  if (!booking?.scheduledAt) {
    return { feePaise: 0, rule: "scheduled_no_slot" };
  }

  const scheduledMs = new Date(booking.scheduledAt).getTime();
  if (Number.isNaN(scheduledMs)) {
    return { feePaise: 0, rule: "scheduled_no_slot" };
  }

  const minutesToSlot = (scheduledMs - now.getTime()) / 60000;
  if (minutesToSlot >= safeRules.freeBeforeMinutes) {
    return { feePaise: 0, rule: "scheduled_free_window" };
  }
  if (minutesToSlot >= safeRules.midWindowFromMinutes) {
    return { feePaise: safeRules.midWindowFeePaise, rule: "scheduled_mid_window" };
  }
  return { feePaise: safeRules.lateWindowFeePaise, rule: "scheduled_late_window" };
};

export const computeCancellationQuote = async ({ booking, now = new Date() }) => {
  const resolved = await resolveRulesForBooking(booking);
  const result = computeCancellationFee({ booking, rules: resolved.rules, now });

  return {
    bookingId: booking?._id || null,
    bookingType: resolved.bookingType,
    status: booking?.status || null,
    feePaise: Math.max(0, Math.round(Number(result.feePaise) || 0)),
    fee: paiseToRupees(Math.max(0, Math.round(Number(result.feePaise) || 0))),
    rule: result.rule,
    policyVersion: resolved.policyVersion,
    policySource: resolved.source,
    cancellable: String(booking?.status || "") !== "in_progress",
  };
};
