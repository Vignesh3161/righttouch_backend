import ServiceBooking from "../Schemas/ServiceBooking.js";
import CallLog from "../Schemas/CallLog.js";

/**
 * P17 #13: technician cancellation penalty, owner-approved 2026-12-09.
 * Every rule is server-side; the app only displays the quote.
 */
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

export const penaltyConfig = () => ({
  penaltyPaise: envInt("TECHNICIAN_CANCEL_PENALTY_PAISE", 20000),
  freeWindowSeconds: envInt("TECH_CANCEL_FREE_WINDOW_SECONDS", 120),
  advanceNoticeHours: envInt("TECH_CANCEL_ADVANCE_NOTICE_HOURS", 24),
  emergencyFreeDays: envInt("TECH_CANCEL_EMERGENCY_FREE_DAYS", 30),
  disputeHours: envInt("TECH_CANCEL_DISPUTE_HOURS", 48),
});

const RULE_LABELS = {
  free_window: "Cancelled within the free window after accepting",
  advance_notice: "Scheduled job cancelled with advance notice",
  customer_unreachable_verified: "Customer unreachable (call or no-show on record)",
  safety_review: "Safety concern: no penalty, admin will review",
  emergency_first_free: "First emergency cancellation in the period: no penalty",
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

export const computeTechnicianCancelPenalty = async ({ booking, techId, reasonCode, now = new Date(), session = null }) => {
  const cfg = penaltyConfig();
  const code = TECH_CANCEL_REASON_CODES.includes(reasonCode) ? reasonCode : "other";
  const result = (rule, penaltyPaise, extra = {}) => ({
    reasonCode: code,
    rule,
    label: RULE_LABELS[rule],
    penaltyPaise,
    disputeHours: penaltyPaise > 0 ? cfg.disputeHours : 0,
    ...extra,
  });

  const acceptedAt = findAcceptedAt(booking, techId);
  if (acceptedAt && now.getTime() - acceptedAt.getTime() <= cfg.freeWindowSeconds * 1000) {
    return result("free_window", 0);
  }

  if (booking.bookingType === "schedule" && booking.scheduledAt) {
    const leadMs = new Date(booking.scheduledAt).getTime() - now.getTime();
    if (leadMs > cfg.advanceNoticeHours * 3600 * 1000) return result("advance_notice", 0);
  }

  if (code === "safety_concern") return result("safety_review", 0, { adminReview: true });

  if (code === "customer_unreachable") {
    const noShowOnRecord = booking.customerNoShowStatus && booking.customerNoShowStatus !== "none";
    let callOnRecord = Array.isArray(booking.customerNoShowCallAttempts) && booking.customerNoShowCallAttempts.length > 0;
    if (!noShowOnRecord && !callOnRecord) {
      const q = CallLog.exists({ bookingId: booking._id, technicianId: techId });
      callOnRecord = Boolean(session ? await q.session(session) : await q);
    }
    if (noShowOnRecord || callOnRecord) return result("customer_unreachable_verified", 0);
    return result("standard", cfg.penaltyPaise, { hint: "Call the customer from the app first; a logged call makes this cancellation free." });
  }

  if (code === "emergency") {
    const since = new Date(now.getTime() - cfg.emergencyFreeDays * 86400 * 1000);
    const q = ServiceBooking.exists({
      assignmentAttempts: {
        $elemMatch: { technicianId: techId, releaseReason: "technician_cancel", penaltyRule: "emergency_first_free", releasedAt: { $gte: since } },
      },
    });
    const usedFree = session ? await q.session(session) : await q;
    if (!usedFree) return result("emergency_first_free", 0);
  }

  return result("standard", cfg.penaltyPaise);
};
