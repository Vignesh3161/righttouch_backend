import OtpGuard from "../Schemas/OtpGuard.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const intEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
export const OTP_DAILY_MAX_SENDS = intEnv("OTP_DAILY_MAX_SENDS", 10);
export const OTP_DAILY_MAX_FAILURES = intEnv("OTP_DAILY_MAX_FAILURES", 10);

const fail = (message, code, retryAfterSeconds) => {
  const err = new Error(message);
  err.statusCode = 429;
  err.code = code;
  err.details = { retryAfterSeconds };
  return err;
};

/** Fresh guard (window rolled over if older than 24h). */
const loadGuard = async (identifier, now) => {
  const guard = await OtpGuard.findOneAndUpdate(
    { identifier },
    { $setOnInsert: { identifier, windowStart: now, sendCount: 0, failedCount: 0, lockedUntil: null } },
    { upsert: true, returnDocument: "after" }
  );
  if (now - new Date(guard.windowStart).getTime() > WINDOW_MS && !(guard.lockedUntil > now)) {
    return OtpGuard.findOneAndUpdate(
      { _id: guard._id, windowStart: guard.windowStart },
      { $set: { windowStart: now, sendCount: 0, failedCount: 0, lockedUntil: null } },
      { returnDocument: "after" }
    ).then((g) => g || OtpGuard.findById(guard._id));
  }
  return guard;
};

const assertNotLocked = (guard, now) => {
  if (guard?.lockedUntil && new Date(guard.lockedUntil).getTime() > now) {
    const secs = Math.ceil((new Date(guard.lockedUntil).getTime() - now) / 1000);
    throw fail("Too many incorrect codes for this number. Try again later.", "OTP_LOCKED", secs);
  }
};

/** Call before issuing an SMS OTP. Counts the send. */
export const reserveOtpSend = async (identifier, now = Date.now()) => {
  if (!identifier) return;
  const guard = await loadGuard(identifier, now);
  assertNotLocked(guard, now);
  const updated = await OtpGuard.findOneAndUpdate(
    { _id: guard._id, sendCount: { $lt: OTP_DAILY_MAX_SENDS } },
    { $inc: { sendCount: 1 } },
    { returnDocument: "after" }
  );
  if (!updated) {
    const secs = Math.ceil((new Date(guard.windowStart).getTime() + WINDOW_MS - now) / 1000);
    throw fail("Daily OTP limit reached for this number. Try again later.", "OTP_DAILY_LIMIT", Math.max(60, secs));
  }
};

/** Call before comparing an OTP. */
export const assertOtpVerifyAllowed = async (identifier, now = Date.now()) => {
  if (!identifier) return;
  const guard = await OtpGuard.findOne({ identifier }).lean();
  assertNotLocked(guard, now);
};

/** Call after a wrong OTP. Locks the number once the daily budget is spent. */
export const recordOtpFailure = async (identifier, now = Date.now()) => {
  if (!identifier) return;
  const guard = await loadGuard(identifier, now);
  const updated = await OtpGuard.findOneAndUpdate(
    { _id: guard._id },
    { $inc: { failedCount: 1 } },
    { returnDocument: "after" }
  );
  if (updated && updated.failedCount >= OTP_DAILY_MAX_FAILURES && !(updated.lockedUntil > now)) {
    await OtpGuard.updateOne(
      { _id: updated._id },
      { $set: { lockedUntil: new Date(new Date(updated.windowStart).getTime() + WINDOW_MS) } }
    );
  }
};

/** Call after a correct OTP. */
export const clearOtpFailures = async (identifier) => {
  if (!identifier) return;
  await OtpGuard.updateOne({ identifier }, { $set: { failedCount: 0, lockedUntil: null } });
};
