import GlobalSetting from "../Schemas/GlobalSetting.js";

export const SCHEDULED_POOL_ENABLED_KEY = "scheduling.pool.enabled";
export const SCHEDULED_POOL_ESCALATION_LEAD_KEY = "scheduling.pool.escalationLeadMinutes";
export const DEFAULT_SCHEDULED_POOL_ENABLED = false;
export const DEFAULT_SCHEDULED_POOL_ESCALATION_LEAD_MINUTES = 120;
export const DEFAULT_SCHEDULED_OVERDUE_CUSTOMER_NOTIFY_MINUTES = 30;

export const getScheduledOverdueCustomerNotifyMinutes = () => {
  const raw = Number(process.env.SCHEDULED_OVERDUE_CUSTOMER_NOTIFY_MINUTES);
  if (!Number.isFinite(raw) || raw < 0) {
    return DEFAULT_SCHEDULED_OVERDUE_CUSTOMER_NOTIFY_MINUTES;
  }
  return Math.min(Math.floor(raw), 24 * 60);
};

const toBoolean = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
};

const normalizeLeadMinutes = (value) => {
  const minutes = Math.floor(Number(value));
  if (!Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_SCHEDULED_POOL_ESCALATION_LEAD_MINUTES;
  }
  return Math.min(minutes, 7 * 24 * 60);
};

export const getScheduledPoolConfig = async () => {
  const rows = await GlobalSetting.find({
    key: { $in: [SCHEDULED_POOL_ENABLED_KEY, SCHEDULED_POOL_ESCALATION_LEAD_KEY] },
  }).lean();
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const hasEnabled = byKey.has(SCHEDULED_POOL_ENABLED_KEY);
  const hasLead = byKey.has(SCHEDULED_POOL_ESCALATION_LEAD_KEY);

  return {
    enabled: toBoolean(byKey.get(SCHEDULED_POOL_ENABLED_KEY), DEFAULT_SCHEDULED_POOL_ENABLED),
    escalationLeadMinutes: normalizeLeadMinutes(
      hasLead ? byKey.get(SCHEDULED_POOL_ESCALATION_LEAD_KEY) : DEFAULT_SCHEDULED_POOL_ESCALATION_LEAD_MINUTES
    ),
    source: hasEnabled || hasLead ? "global_setting" : "default",
  };
};

export const setScheduledPoolConfig = async ({ enabled, escalationLeadMinutes, adminUser }) => {
  const updates = [];
  const now = new Date();

  if (enabled !== undefined) {
    updates.push({
      key: SCHEDULED_POOL_ENABLED_KEY,
      value: toBoolean(enabled, DEFAULT_SCHEDULED_POOL_ENABLED),
    });
  }
  if (escalationLeadMinutes !== undefined) {
    const minutes = Number(escalationLeadMinutes);
    if (!Number.isFinite(minutes) || minutes < 0) {
      const error = new Error("escalationLeadMinutes must be a non-negative number");
      error.statusCode = 400;
      throw error;
    }
    updates.push({
      key: SCHEDULED_POOL_ESCALATION_LEAD_KEY,
      value: Math.min(Math.floor(minutes), 7 * 24 * 60),
    });
  }

  if (updates.length === 0) {
    const error = new Error("enabled or escalationLeadMinutes is required");
    error.statusCode = 400;
    throw error;
  }

  for (const update of updates) {
    await GlobalSetting.findOneAndUpdate(
      { key: update.key },
      {
        $set: {
          value: update.value,
          updatedBy: adminUser?.userId || null,
          updatedByRole: adminUser?.role || null,
          lastUpdatedAt: now,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
  }

  return getScheduledPoolConfig();
};

export const buildScheduledPoolState = ({
  enabled,
  scheduledAt,
  escalationLeadMinutes = DEFAULT_SCHEDULED_POOL_ESCALATION_LEAD_MINUTES,
  now = new Date(),
}) => {
  if (!enabled) {
    return { enabled: false };
  }
  const scheduledTime = new Date(scheduledAt).getTime();
  if (!Number.isFinite(scheduledTime)) {
    return { enabled: false };
  }
  const leadMs = normalizeLeadMinutes(escalationLeadMinutes) * 60 * 1000;
  const escalationAt = new Date(scheduledTime - leadMs);
  const shortNotice = escalationAt.getTime() <= now.getTime();

  return {
    enabled: true,
    enteredAt: now,
    escalationAt: shortNotice ? now : escalationAt,
    escalatedAt: shortNotice ? now : null,
    adminReviewStatus: shortNotice ? "open" : "none",
    claimedAt: null,
    claimedBy: null,
    claimedVia: null,
    assignedBy: null,
    overdueAt: null,
  };
};

export const isScheduledPoolBooking = (booking) =>
  Boolean(booking?.bookingType === "schedule" && booking?.scheduledPool?.enabled === true);

export const isScheduledPoolClaimable = (booking, now = new Date()) => {
  if (!isScheduledPoolBooking(booking)) return false;
  if (booking.technicianId) return false;
  if (!["pending", "broadcasted"].includes(booking.status)) return false;
  if (booking.scheduledPool?.overdueAt) return false;
  if (booking.scheduledPool?.adminReviewStatus !== "none") return false;
  if (!booking.scheduledAt) return false;
  return new Date(booking.scheduledAt).getTime() > now.getTime();
};
