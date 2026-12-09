import crypto from "node:crypto";

/** Service-completion OTP length (read aloud in person; attempt-limited). */
export const OTP_LENGTH = 4;

/**
 * QA OT2: auth (login/signup/resend) OTP length. Default 4 (product decision
 * 2026-12-09; brute force is held by per-number daily caps in otpGuard). AUTH_OTP_LENGTH
 * may set 4–8. Apps must accept the same length.
 */
export const AUTH_OTP_LENGTH = (() => {
  const n = Number(process.env.AUTH_OTP_LENGTH);
  return Number.isInteger(n) && n >= 4 && n <= 8 ? n : 4;
})();

/** Cryptographically secure numeric OTP of `length` digits (no leading zero). */
export const generateSecureOtp = (length = OTP_LENGTH) =>
  crypto.randomInt(10 ** (length - 1), 10 ** length).toString();

export const generateAuthOtp = () => generateSecureOtp(AUTH_OTP_LENGTH);
