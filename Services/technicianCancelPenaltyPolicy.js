import ServiceBooking from "../Schemas/ServiceBooking.js";
import CallLog from "../Schemas/CallLog.js";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import { writeAuditLog } from "../Utils/audit.js";

/**
 * P17 #13: technician cancellation penalty (instant + scheduled rules).
 * Every rule is server-side; Owner can configure thresholds & amounts via
 * GlobalSetting ("technician.cancelPenaltyPolicy").
 */
export const TECH_CANCEL_POLICY_KEY = "technician.cancelPenaltyPolicy";

export const TECH_CANCEL_REASON_CODES = [
  "emergency",
  "vehicle_breakdown",
  "technician_unavailable",
  "equipment_issue",
  "customer_unreachable",
  "safety_concern",
  "other",
];

const envInt = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

export const defaultPenaltyConfig = () => {
  const basePaise = envInt("TECHNICIAN_CANCEL_PENALTY_PAISE", 20000);
  const freeWindow = envInt("TECH_CANCEL_FREE_WINDOW_SECONDS", 120);
  return {
    // Legacy/shared fallback
    penaltyPaise: basePaise,
    freeWindowSeconds: freeWindow,
    advanceNoticeHours: envInt("TECH_CANCEL_ADVANCE_NOTICE_HOURS", 24),
    emergencyFreeDays: envInt("TECH_CANCEL_EMERGENCY_FREE_DAYS", 30),
    disputeHours: envInt("TECH_CANCEL_DISPUTE_HOURS", 48),
    // Instant job rules
    instantFreeWindowSeconds: envInt("TECH_INSTANT_CANCEL_FREE_WINDOW_SECONDS", freeWindow),
    instantAcceptedPenaltyPaise: envInt("TECH_INSTANT_CANCEL_ACCEPTED_PAISE", basePaise),
    instantTravellingPenaltyPaise: envInt("TECH_INSTANT_CANCEL_TRAVELLING_PAISE", basePaise),
    instantArrivedPenaltyPaise: envInt("TECH_INSTANT_CANCEL_ARRIVED_PAISE", basePaise),
    blockInProgressCancel: process.env.TECH_CANCEL_BLOCK_IN_PROGRESS === "true",
    // Scheduled job rules
    scheduledFreeWindowSeconds: envInt("TECH_SCHEDULED_CANCEL_FREE_WINDOW_SECONDS", freeWindow),
    scheduledAdvanceNoticeHours: envInt("TECH_CANCEL_ADVANCE_NOTICE_HOURS", 24),
    scheduledLateWindowHours: envInt("TECH_SCHEDULED_CANCEL_LATE_HOURS", 2),
    scheduledStandardPenaltyPaise: envInt("TECH_SCHEDULED_CANCEL_STANDARD_PAISE", basePaise),
    scheduledLatePenaltyPaise: envInt("TECH_SCHEDULED_CANCEL_LATE_PAISE", basePaise),
    // Exception toggles
    allowCustomerUnreachableFree: true,
    allowSafetyReviewFree: true,
  };
};

export const penaltyConfig = () => defaultPenaltyConfig();

const CACHE_TTL_MS = 60 * 1000;
let cachedConfig = null;
let cachedAt = 0;

export const normalizeTechnicianCancelPolicy = (raw = {}, base = defaultPenaltyConfig()) => {
  const nonNegInt = (v, fallback, max = 1_000_000) => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.min(max, Math.round(n));
  };
  const cfg = {
    ...base,
    penaltyPaise: nonNegInt(raw.penaltyPaise, base.penaltyPaise),
    freeWindowSeconds: nonNegInt(raw.freeWindowSeconds, base.freeWindowSeconds, 86400),
    advanceNoticeHours: nonNegInt(raw.advanceNoticeHours, base.advanceNoticeHours, 720),
    emergencyFreeDays: nonNegInt(raw.emergencyFreeDays, base.emergencyFreeDays, 365),
    disputeHours: nonNegInt(raw.disputeHours, base.disputeHours, 720),
    instantFreeWindowSeconds: nonNegInt(
      raw.instantFreeWindowSeconds,
      nonNegInt(raw.freeWindowSeconds, base.instantFreeWindowSeconds, 86400),
      86400
    ),
    instantAcceptedPenaltyPaise: nonNegInt(raw.instantAcceptedPenaltyPaise, base.instantAcceptedPenaltyPaise),
    instantTravellingPenaltyPaise: nonNegInt(raw.instantTravellingPenaltyPaise, base.instantTravellingPenaltyPaise),
    instantArrivedPenaltyPaise: nonNegInt(raw.instantArrivedPenaltyPaise, base.instantArrivedPenaltyPaise),
    blockInProgressCancel:
      raw.blockInProgressCancel !== undefined
        ? Boolean(raw.blockInProgressCancel)
        : base.blockInProgressCancel,
    scheduledFreeWindowSeconds: nonNegInt(
      raw.scheduledFreeWindowSeconds,
      nonNegInt(raw.freeWindowSeconds, base.scheduledFreeWindowSeconds, 86400),
      86400
    ),
    scheduledAdvanceNoticeHours: nonNegInt(
      raw.scheduledAdvanceNoticeHours,
      nonNegInt(raw.advanceNoticeHours, base.scheduledAdvanceNoticeHours, 720),
      720
    ),
    scheduledLateWindowHours: nonNegInt(raw.scheduledLateWindowHours, base.scheduledLateWindowHours, 720),
    scheduledStandardPenaltyPaise: nonNegInt(raw.scheduledStandardPenaltyPaise, base.scheduledStandardPenaltyPaise),
    scheduledLatePenaltyPaise: nonNegInt(raw.scheduledLatePenaltyPaise, base.scheduledLatePenaltyPaise),
    allowCustomerUnreachableFree:
      raw.allowCustomerUnreachableFree !== undefined
        ? Boolean(raw.allowCustomerUnreachableFree)
        : base.allowCustomerUnreachableFree,
    allowSafetyReviewFree:
      raw.allowSafetyReviewFree !== undefined
        ? Boolean(raw.allowSafetyReviewFree)
        : base.allowSafetyReviewFree,
  };
  return cfg;
};

export const loadTechnicianCancelPolicy = async ({ force = false } = {}) => {
  if (!force && cachedConfig && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedConfig;
  }
  const defaults = defaultPenaltyConfig();
  try {
    const doc = await GlobalSetting.findOne({ key: TECH_CANCEL_POLICY_KEY }).lean();
    cachedConfig = normalizeTechnicianCancelPolicy(doc?.value || {}, defaults);
    cachedAt = Date.now();
    return cachedConfig;
  } catch {
    return defaults;
  }
};

export const getTechnicianCancelPolicySetting = async () => {
  const defaults = defaultPenaltyConfig();
  const doc = await GlobalSetting.findOne({ key: TECH_CANCEL_POLICY_KEY }).lean();
  return {
    key: TECH_CANCEL_POLICY_KEY,
    source: doc ? "global_setting" : "default",
    policy: normalizeTechnicianCancelPolicy(doc?.value || {}, defaults),
    defaults,
    updatedAt: doc?.lastUpdatedAt || doc?.updatedAt || null,
    updatedBy: doc?.updatedBy || null,
    updatedByRole: doc?.updatedByRole || null,
  };
};

export const updateTechnicianCancelPolicySetting = async ({ body = {}, adminUser = null }) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("Policy payload must be an object");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }
  const numericFields = [
    "penaltyPaise",
    "freeWindowSeconds",
    "advanceNoticeHours",
    "emergencyFreeDays",
    "disputeHours",
    "instantFreeWindowSeconds",
    "instantAcceptedPenaltyPaise",
    "instantTravellingPenaltyPaise",
    "instantArrivedPenaltyPaise",
    "scheduledFreeWindowSeconds",
    "scheduledAdvanceNoticeHours",
    "scheduledLateWindowHours",
    "scheduledStandardPenaltyPaise",
    "scheduledLatePenaltyPaise",
  ];
  for (const field of numericFields) {
    if (body[field] !== undefined && body[field] !== null && body[field] !== "") {
      const n = Number(body[field]);
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        const err = new Error(`${field} must be a non-negative integer`);
        err.statusCode = 400;
        err.code = "INVALID_POLICY_VALUE";
        throw err;
      }
    }
  }

  const currentState = await getTechnicianCancelPolicySetting();
  const nextPolicy = normalizeTechnicianCancelPolicy(body, currentState.policy);
  if (nextPolicy.scheduledLateWindowHours > nextPolicy.scheduledAdvanceNoticeHours) {
    const err = new Error("scheduledLateWindowHours cannot exceed scheduledAdvanceNoticeHours");
    err.statusCode = 400;
    err.code = "INVALID_POLICY_VALUE";
    throw err;
  }

  const doc = await GlobalSetting.findOneAndUpdate(
    { key: TECH_CANCEL_POLICY_KEY },
    {
      $set: {
        value: nextPolicy,
        updatedBy: adminUser?.userId || null,
        updatedByRole: adminUser?.role || null,
        lastUpdatedAt: new Date(),
      },
    },
    { upsert: true, returnDocument: "after" }
  ).lean();

  cachedConfig = nextPolicy;
  cachedAt = Date.now();

  await writeAuditLog({
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Owner",
    action: "TECHNICIAN_CANCEL_POLICY_UPDATED",
    targetType: "GlobalSetting",
    targetId: doc?._id || null,
    before: currentState.policy,
    after: nextPolicy,
    reason: "Owner updated technician instant/scheduled cancellation rules",
  }).catch(() => {});

  return {
    key: TECH_CANCEL_POLICY_KEY,
    source: "global_setting",
    policy: nextPolicy,
    defaults: defaultPenaltyConfig(),
    updatedAt: doc?.lastUpdatedAt || doc?.updatedAt || new Date(),
  };
};

const RULE_LABELS = {
  free_window: "Cancelled within the free window after accepting",
  advance_notice: "Scheduled job cancelled with advance notice",
  customer_unreachable_verified: "Customer unreachable (call or no-show on record)",
  safety_review: "Safety concern: no penalty, admin will review",
  emergency_first_free: "First emergency cancellation in the period: no penalty",
  instant_travelling: "Instant job cancelled while on the way",
  instant_arrived: "Instant job cancelled after reaching customer location",
  scheduled_late: "Scheduled job cancelled close to the slot time",
  in_progress_blocked: "In-progress job cannot be self-cancelled; contact support",
  standard: "Cancellation after accepting",
};

const findAcceptedAt = (booking, techId) => {
  const attempts = Array.isArray(booking.assignmentAttempts) ? booking.assignmentAttempts : [];
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const a = attempts[i];
    if (String(a?.technicianId) === String(techId) && a?.acceptedAt) return new Date(a.acceptedAt);
  }
  return booking.assignedAt ? new Date(booking.assignedAt) : null;
};

const resolveBaseStagePenalty = (booking, cfg, now) => {
  if (booking.bookingType === "schedule") {
    if (booking.scheduledAt) {
      const leadMs = new Date(booking.scheduledAt).getTime() - now.getTime();
      if (leadMs <= cfg.scheduledLateWindowHours * 3600 * 1000) {
        return { rule: "scheduled_late", penaltyPaise: cfg.scheduledLatePenaltyPaise };
      }
    }
    return { rule: "standard", penaltyPaise: cfg.scheduledStandardPenaltyPaise };
  }
  if (booking.status === "reached" || booking.status === "in_progress") {
    return { rule: "instant_arrived", penaltyPaise: cfg.instantArrivedPenaltyPaise };
  }
  if (booking.status === "on_the_way") {
    return { rule: "instant_travelling", penaltyPaise: cfg.instantTravellingPenaltyPaise };
  }
  return { rule: "standard", penaltyPaise: cfg.instantAcceptedPenaltyPaise };
};

export const computeTechnicianCancelPenalty = async ({
  booking,
  techId,
  reasonCode,
  now = new Date(),
  session = null,
  config = null,
}) => {
  const cfg = config || (await loadTechnicianCancelPolicy());
  const code = TECH_CANCEL_REASON_CODES.includes(reasonCode) ? reasonCode : "other";
  const isScheduled = booking.bookingType === "schedule";
  const result = (rule, penaltyPaise, extra = {}) => ({
    reasonCode: code,
    bookingType: isScheduled ? "schedule" : "instant",
    stage: booking.status || "accepted",
    rule,
    label: RULE_LABELS[rule] || RULE_LABELS.standard,
    penaltyPaise,
    disputeHours: penaltyPaise > 0 ? cfg.disputeHours : 0,
    blocked: false,
    ...extra,
  });

  if (cfg.blockInProgressCancel && booking.status === "in_progress") {
    return result("in_progress_blocked", 0, { blocked: true });
  }

  const freeWindowSec = isScheduled ? cfg.scheduledFreeWindowSeconds : cfg.instantFreeWindowSeconds;
  const acceptedAt = findAcceptedAt(booking, techId);
  if (
    acceptedAt &&
    booking.status === "accepted" &&
    now.getTime() - acceptedAt.getTime() <= freeWindowSec * 1000
  ) {
    return result("free_window", 0);
  }

  if (isScheduled && booking.scheduledAt) {
    const leadMs = new Date(booking.scheduledAt).getTime() - now.getTime();
    if (leadMs > cfg.scheduledAdvanceNoticeHours * 3600 * 1000) {
      return result("advance_notice", 0);
    }
  }

  if (code === "safety_concern" && cfg.allowSafetyReviewFree) {
    return result("safety_review", 0, { adminReview: true });
  }

  const stagePenalty = resolveBaseStagePenalty(booking, cfg, now);

  if (code === "customer_unreachable" && cfg.allowCustomerUnreachableFree) {
    const noShowOnRecord = booking.customerNoShowStatus && booking.customerNoShowStatus !== "none";
    let callOnRecord = Array.isArray(booking.customerNoShowCallAttempts) && booking.customerNoShowCallAttempts.length > 0;
    if (!noShowOnRecord && !callOnRecord) {
      const q = CallLog.exists({ bookingId: booking._id, technicianId: techId });
      callOnRecord = Boolean(session ? await q.session(session) : await q);
    }
    if (noShowOnRecord || callOnRecord) return result("customer_unreachable_verified", 0);
    return result(stagePenalty.rule, stagePenalty.penaltyPaise, {
      hint: "Call the customer from the app first; a logged call makes this cancellation free.",
    });
  }

  if (code === "emergency" && cfg.emergencyFreeDays > 0) {
    const since = new Date(now.getTime() - cfg.emergencyFreeDays * 86400 * 1000);
    const q = ServiceBooking.exists({
      assignmentAttempts: {
        $elemMatch: {
          technicianId: techId,
          releaseReason: "technician_cancel",
          penaltyRule: "emergency_first_free",
          releasedAt: { $gte: since },
        },
      },
    });
    const usedFree = session ? await q.session(session) : await q;
    if (!usedFree) return result("emergency_first_free", 0);
  }

  return result(stagePenalty.rule, stagePenalty.penaltyPaise);
};
