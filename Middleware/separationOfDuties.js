import { fail } from "../Utils/apiResponse.js";

/**
 * Separation of Duties (Maker != Verifier != Approver != Executor)
 * Prevents a single user from performing multiple privileged steps in a
 * money or high-risk workflow.
 */
export const assertDistinctActors = (actorPairs = [], message = "Separation of duties violation: distinct actor required") => {
  for (const [labelA, idA, labelB, idB] of actorPairs) {
    if (!idA || !idB) continue;
    if (String(idA) === String(idB)) {
      const err = new Error(`${message} (${labelA} cannot be the same user as ${labelB})`);
      err.statusCode = 403;
      err.code = "SEPARATION_OF_DUTIES_VIOLATION";
      throw err;
    }
  }
};

/**
 * Express middleware enforcing distinct actor across request user vs loaded entity fields.
 * `resolveActors` receives (req) and returns [[labelA, idA, labelB, idB], ...] asynchronously.
 */
export const enforceDistinctActors = (resolveActors, message) => async (req, res, next) => {
  try {
    const pairs = await resolveActors(req);
    assertDistinctActors(pairs, message);
    return next();
  } catch (err) {
    return fail(res, err.statusCode || 403, err.message, err.code ? { code: err.code } : undefined);
  }
};
