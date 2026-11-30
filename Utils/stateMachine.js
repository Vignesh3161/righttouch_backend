/**
 * Deterministic finite-state-machine transition helper.
 * Rejects invalid transitions with HTTP 409 and lists allowed target states.
 */
export const transition = (entity, field, allowedTransitionsMap, targetState, ctx = {}) => {
  if (!entity) {
    const err = new Error("Entity not found for state transition");
    err.statusCode = 404;
    err.code = "ENTITY_NOT_FOUND";
    throw err;
  }

  const current = entity[field];
  const allowedTargets = allowedTransitionsMap[current] || [];

  if (!allowedTargets.includes(targetState)) {
    const err = new Error(
      `Invalid state transition on ${field}: '${current}' -> '${targetState}'. Allowed: [${allowedTargets.join(", ")}]`
    );
    err.statusCode = 409;
    err.code = "INVALID_STATE_TRANSITION";
    err.details = {
      field,
      from: current,
      to: targetState,
      allowed: allowedTargets,
      ...ctx,
    };
    throw err;
  }

  entity[field] = targetState;
  return { from: current, to: targetState };
};

export const REPORT_TRANSITIONS = {
  open: ["under_review", "resolved_no_refund", "withdrawn", "expired"],
  under_review: ["under_review", "resolved_refunded", "resolved_no_refund", "withdrawn", "expired"],
  resolved_refunded: [],
  resolved_no_refund: [],
  withdrawn: [],
  expired: [],
};

export const REFUND_TRANSITIONS = {
  draft: ["verified", "rejected"],
  verified: ["approved", "rejected"],
  approved: ["executing", "rejected"],
  executing: ["initiated", "processed", "failed", "unrefundable_source", "manual_review"],
  initiated: ["processed", "failed"],
  retrying: ["initiated", "processed", "failed", "unrefundable_source", "manual_review"],
  failed: ["retrying", "manual_review"],
  manual_review: ["retrying", "processed", "failed"],
  processed: [],
  unrefundable_source: [],
  rejected: [],
  pending_execution: ["executing", "initiated", "processed", "failed", "unrefundable_source", "manual_review"],
};

export const WITHDRAWAL_TRANSITIONS = {
  pending: ["approved", "rejected", "cancelled"],
  requested: ["approved", "rejected", "cancelled"],
  approved: ["paid", "rejected", "failed"],
  processing: ["paid", "failed", "manual_review"],
  manual_review: ["paid", "failed"],
  paid: ["failed"],
  failed: [],
  rejected: [],
  cancelled: [],
};

export const APPROVAL_TRANSITIONS = {
  pending: ["verified", "approved", "rejected", "expired"],
  verified: ["approved", "rejected", "expired"],
  approved: ["executed", "rejected"],
  executed: [],
  rejected: [],
  expired: [],
};
