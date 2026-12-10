/**
 * Dummy payments, for testing on staging only.
 *
 * Set DUMMY_PAYMENTS_UNTIL=YYYY-MM-DD (end of that day, IST) and every customer
 * payment succeeds with no money moved and no Razorpay call. It turns itself
 * off after that date, ignores dates more than 31 days ahead, and never runs
 * on the production host.
 */
const MAX_AHEAD_MS = 32 * 24 * 60 * 60 * 1000;
const PRODUCTION_HOST = "api.righttouchservice.com";
export const DUMMY_PAYMENT_PREFIX = "pay_dummy_";
export const DUMMY_REFUND_PREFIX = "rfnd_dummy_";

export const dummyPaymentsActive = (req = null, now = Date.now()) => {
  const until = (process.env.DUMMY_PAYMENTS_UNTIL || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return false;
  const end = Date.parse(`${until}T23:59:59+05:30`);
  if (!Number.isFinite(end) || now > end || end - now > MAX_AHEAD_MS) return false;
  return String(req?.hostname || "").toLowerCase() !== PRODUCTION_HOST;
};
