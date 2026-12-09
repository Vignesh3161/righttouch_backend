import rateLimit from "express-rate-limit";

/**
 * QA N1: login/signup must tell a person whether their number is registered
 * (the apps route them to signup), so the answer itself cannot be hidden.
 * This limiter makes bulk probing expensive instead: it counts only the
 * responses that reveal account existence or role (404 not found, 409 already
 * registered, 403 role mismatch), per IP. Normal users rarely hit one.
 * One shared instance, so probes across login and signup routes add up.
 */
const REVEALING = new Set([403, 404, 409]);

export const enumerationLimiter = rateLimit({
  windowMs: Number(process.env.ENUM_PROBE_WINDOW_MINUTES || 60) * 60 * 1000,
  max: Number(process.env.ENUM_PROBE_MAX || 20),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => !REVEALING.has(res.statusCode),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: "TOO_MANY_LOOKUPS",
    message: "Too many attempts. Please try again later.",
    result: {},
  },
});

export default enumerationLimiter;
