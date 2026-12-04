/**
 * Canonical Booking SLA / Overtime evaluator (shared across queries, cron, and UI responses).
 * Covers BOTH Instant and Scheduled bookings for:
 *  - accepted_no_action: Technician accepted but did not start travel in time
 *  - travel_stalled: Technician is on_the_way / reached too long without starting work
 *  - service_overtime: Work is in_progress past service duration + buffer without completion
 */

export const SLA_THRESHOLDS = Object.freeze({
  INSTANT_ACCEPTED_NO_ACTION_MINS: 10,
  SCHEDULED_PRE_START_NO_ACTION_MINS: 15,
  ON_THE_WAY_STALL_MINS: 45,
  REACHED_STALL_MINS: 30,
  DEFAULT_SERVICE_DURATION_MINS: 60,
  SERVICE_OVERTIME_BUFFER_MINS: 30,
});

const ACTIVE_SLA_STATUSES = new Set([
  "accepted",
  "on_the_way",
  "reached",
  "in_progress",
  "started",
]);

const toDateMs = (value) => {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
};

export const formatDurationCompact = (minutes) => {
  const mins = Math.max(0, Math.round(Number(minutes) || 0));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
};

export const computeBookingSlaState = (booking, now = new Date()) => {
  if (!booking || typeof booking !== "object") return null;
  const status = String(booking.status || "").trim().toLowerCase();
  if (!ACTIVE_SLA_STATUSES.has(status)) return null;

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const isInstant = String(booking.bookingType || "").toLowerCase() === "instant";
  const assignedMs = toDateMs(booking.assignedAt || booking.scheduledPool?.claimedAt || booking.updatedAt || booking.createdAt);
  const scheduledMs = toDateMs(booking.slotStartAt || booking.scheduledAt);
  const onTheWayMs = toDateMs(booking.onTheWayAt);
  const reachedMs = toDateMs(booking.reachedAt);
  const inProgressMs = toDateMs(booking.inProgressAt);

  if (status === "accepted") {
    if (isInstant && assignedMs !== null) {
      const deadlineMs = assignedMs + SLA_THRESHOLDS.INSTANT_ACCEPTED_NO_ACTION_MINS * 60 * 1000;
      if (nowMs > deadlineMs) {
        const overdueMinutes = Math.max(1, Math.round((nowMs - assignedMs) / 60000));
        return {
          code: "accepted_no_action",
          label: `No action · ${formatDurationCompact(overdueMinutes)}`,
          detail: `Accepted ${formatDurationCompact(overdueMinutes)} ago — technician has not started travel`,
          overdueMinutes,
          severity: "urgent",
        };
      }
    } else if (!isInstant && scheduledMs !== null) {
      const startCutoffMs = scheduledMs - SLA_THRESHOLDS.SCHEDULED_PRE_START_NO_ACTION_MINS * 60 * 1000;
      if (nowMs > startCutoffMs) {
        const pastScheduledMins = Math.round((nowMs - scheduledMs) / 60000);
        const overdueMinutes = Math.max(1, Math.round((nowMs - startCutoffMs) / 60000));
        return {
          code: "accepted_no_action",
          label: pastScheduledMins > 0
            ? `Late start · ${formatDurationCompact(pastScheduledMins)}`
            : "Start due soon",
          detail: pastScheduledMins > 0
            ? `Slot passed ${formatDurationCompact(pastScheduledMins)} ago — technician still at accepted`
            : "Scheduled start within 15m — technician has not started travel",
          overdueMinutes,
          severity: "urgent",
        };
      }
    }
    return null;
  }

  if (status === "on_the_way") {
    const refMs = onTheWayMs ?? assignedMs;
    if (refMs !== null) {
      const deadlineMs = refMs + SLA_THRESHOLDS.ON_THE_WAY_STALL_MINS * 60 * 1000;
      if (nowMs > deadlineMs) {
        const elapsedMinutes = Math.max(1, Math.round((nowMs - refMs) / 60000));
        return {
          code: "travel_stalled",
          label: `Travel stalled · ${formatDurationCompact(elapsedMinutes)}`,
          detail: `Technician on the way for ${formatDurationCompact(elapsedMinutes)} without arriving`,
          overdueMinutes: elapsedMinutes - SLA_THRESHOLDS.ON_THE_WAY_STALL_MINS,
          severity: "warning",
        };
      }
    }
    return null;
  }

  if (status === "reached") {
    const refMs = reachedMs ?? onTheWayMs ?? assignedMs;
    if (refMs !== null) {
      const deadlineMs = refMs + SLA_THRESHOLDS.REACHED_STALL_MINS * 60 * 1000;
      if (nowMs > deadlineMs) {
        const elapsedMinutes = Math.max(1, Math.round((nowMs - refMs) / 60000));
        return {
          code: "travel_stalled",
          label: `Arrived, not started · ${formatDurationCompact(elapsedMinutes)}`,
          detail: `Technician arrived ${formatDurationCompact(elapsedMinutes)} ago without starting service`,
          overdueMinutes: elapsedMinutes - SLA_THRESHOLDS.REACHED_STALL_MINS,
          severity: "warning",
        };
      }
    }
    return null;
  }

  if (status === "in_progress" || status === "started") {
    const durationMins =
      Number(booking.serviceId?.durationMinutes) ||
      Number(booking.estimatedDurationMinutes) ||
      SLA_THRESHOLDS.DEFAULT_SERVICE_DURATION_MINS;
    const startMs = inProgressMs ?? reachedMs ?? onTheWayMs ?? scheduledMs ?? assignedMs;
    if (startMs !== null) {
      const allowedMs =
        (durationMins + SLA_THRESHOLDS.SERVICE_OVERTIME_BUFFER_MINS) * 60 * 1000;
      if (nowMs > startMs + allowedMs) {
        const overtimeMins = Math.max(1, Math.round((nowMs - (startMs + allowedMs)) / 60000));
        return {
          code: "service_overtime",
          label: `Overtime · +${formatDurationCompact(overtimeMins)}`,
          detail: `Exceeded ${durationMins}m service + ${SLA_THRESHOLDS.SERVICE_OVERTIME_BUFFER_MINS}m buffer without completion`,
          overdueMinutes: overtimeMins,
          expectedDurationMinutes: durationMins,
          severity: "urgent",
        };
      }
    }
  }

  return null;
};

export const buildSlaMongoClauses = (now = new Date()) => {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const instantAcceptedCutoff = new Date(
    nowMs - SLA_THRESHOLDS.INSTANT_ACCEPTED_NO_ACTION_MINS * 60 * 1000
  );
  const scheduledStartCutoff = new Date(
    nowMs + SLA_THRESHOLDS.SCHEDULED_PRE_START_NO_ACTION_MINS * 60 * 1000
  );
  const otwCutoff = new Date(nowMs - SLA_THRESHOLDS.ON_THE_WAY_STALL_MINS * 60 * 1000);
  const reachedCutoff = new Date(nowMs - SLA_THRESHOLDS.REACHED_STALL_MINS * 60 * 1000);
  const overtimeCutoff = new Date(
    nowMs -
      (SLA_THRESHOLDS.DEFAULT_SERVICE_DURATION_MINS +
        SLA_THRESHOLDS.SERVICE_OVERTIME_BUFFER_MINS) *
        60 *
        1000
  );

  return [
    {
      bookingType: "instant",
      status: "accepted",
      assignedAt: { $lte: instantAcceptedCutoff },
    },
    {
      bookingType: "schedule",
      status: "accepted",
      scheduledAt: { $lte: scheduledStartCutoff },
    },
    {
      status: "on_the_way",
      onTheWayAt: { $lte: otwCutoff },
    },
    {
      status: "reached",
      reachedAt: { $lte: reachedCutoff },
    },
    {
      status: { $in: ["in_progress", "started"] },
      $or: [
        { inProgressAt: { $lte: overtimeCutoff } },
        { inProgressAt: null, scheduledAt: { $lte: overtimeCutoff } },
      ],
    },
  ];
};

export default {
  SLA_THRESHOLDS,
  formatDurationCompact,
  computeBookingSlaState,
  buildSlaMongoClauses,
};
