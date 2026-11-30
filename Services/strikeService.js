import StrikeRecord from "../Schemas/StrikeRecord.js";
import User from "../Schemas/User.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import { writeAuditLog } from "../Utils/audit.js";

const DEFAULT_STRIKE_WINDOW_DAYS = 90;
const DEFAULT_STRIKE_THRESHOLD = 3;

export const getStrikeConfig = async () => {
  const [windowDoc, thresholdDoc] = await Promise.all([
    GlobalSetting.findOne({ key: "penalty.strikeWindowDays" }).lean(),
    GlobalSetting.findOne({ key: "penalty.strikeThreshold" }).lean(),
  ]);
  const windowDays = Math.max(1, Number(windowDoc?.value ?? DEFAULT_STRIKE_WINDOW_DAYS) || DEFAULT_STRIKE_WINDOW_DAYS);
  const threshold = Math.max(1, Number(thresholdDoc?.value ?? DEFAULT_STRIKE_THRESHOLD) || DEFAULT_STRIKE_THRESHOLD);
  return { windowDays, threshold };
};

export const getActiveStrikeCount = async (partyType, partyId, { session = null } = {}) => {
  const now = new Date();
  const opts = session ? { session } : {};
  const rows = await StrikeRecord.find(
    { partyType, partyId, active: true, expiresAt: { $gt: now } },
    { weight: 1 },
    opts
  ).lean();
  return rows.reduce((sum, r) => sum + (Number(r.weight) || 1), 0);
};

export const issueStrike = async ({
  partyType,
  partyId,
  reportId = null,
  bookingId = null,
  reason,
  weight = 1,
  issuedBy = null,
  session = null,
}) => {
  if (!partyId || !["customer", "technician"].includes(partyType)) {
    return { issued: false, activeStrikes: 0, thresholdReached: false };
  }

  const { windowDays, threshold } = await getStrikeConfig();
  const expiresAt = new Date(Date.now() + windowDays * 24 * 60 * 60 * 1000);
  const opts = session ? { session } : {};

  try {
    await StrikeRecord.create(
      [
        {
          partyType,
          partyId,
          reportId,
          bookingId,
          reason: reason || "Policy violation",
          weight: Math.max(1, Math.round(Number(weight) || 1)),
          expiresAt,
          active: true,
          issuedBy,
        },
      ],
      opts
    );
  } catch (err) {
    if (err?.code === 11000) {
      const activeStrikes = await getActiveStrikeCount(partyType, partyId, { session });
      return {
        issued: false,
        idempotentHit: true,
        activeStrikes,
        thresholdReached: activeStrikes >= threshold,
        threshold,
      };
    }
    throw err;
  }

  const activeStrikes = await getActiveStrikeCount(partyType, partyId, { session });
  const thresholdReached = activeStrikes >= threshold;

  if (partyType === "technician") {
    await TechnicianProfile.updateOne(
      { _id: partyId },
      {
        $set: {
          strikeCount: activeStrikes,
          ...(thresholdReached ? { suspensionRecommended: true } : {}),
        },
      },
      opts
    );
  } else {
    await User.updateOne(
      { _id: partyId },
      { $set: { strikeCount: activeStrikes } },
      opts
    );
  }

  await writeAuditLog({
    action: "STRIKE_ISSUED",
    targetType: partyType === "technician" ? "TechnicianProfile" : "User",
    targetId: partyId,
    actor: issuedBy,
    actorRole: issuedBy ? "Admin" : "System",
    after: { reportId, bookingId, weight, activeStrikes, thresholdReached },
    reason,
    session,
  });

  return { issued: true, activeStrikes, thresholdReached, threshold };
};

/**
 * Checks if a customer is blocked from creating new bookings due to outstanding dues.
 */
export const assertCustomerCanBook = async (customerId) => {
  if (!customerId) return;
  const user = await User.findById(customerId)
    .select("customerDuesPaise bookingBlocked bookingBlockedReason status")
    .lean();
  if (!user) return;
  const dues = Math.max(0, Math.round(Number(user.customerDuesPaise) || 0));
  if (dues > 0) {
    const err = new Error(
      `Booking blocked: you have outstanding dues of ₹${(dues / 100).toFixed(2)}. Clear dues before booking again.`
    );
    err.statusCode = 403;
    err.code = "CUSTOMER_DUES_OUTSTANDING";
    err.details = { customerDuesPaise: dues };
    throw err;
  }
  if (user.bookingBlocked) {
    const err = new Error(user.bookingBlockedReason || "Your account is blocked from placing new bookings.");
    err.statusCode = 403;
    err.code = "CUSTOMER_BOOKING_BLOCKED";
    throw err;
  }
};
