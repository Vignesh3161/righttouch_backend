import { toPaise, rupeesToPaise } from "./money.js";

/**
 * 💝 TIP UTILITIES — per-cart-line optional tip.
 *
 * Accepted input shapes (first present wins):
 *   { tipAmountPaise } — integer paise (preferred, canonical)
 *   { tipAmount }      — rupees (legacy/client-friendly)
 *   { tip }            — rupees (website alias)
 *
 * Tips are normalised to integer paise and clamped to a sane per-line cap.
 * The tip is 100% pass-through to the technician and never part of the
 * commission base.
 */

export const MAX_TIP_AMOUNT_PAISE = 10_000_000; // ₹1,00,000 per cart line

const pickRaw = (input = {}) => {
  if (input.tipAmountPaise !== undefined && input.tipAmountPaise !== null && input.tipAmountPaise !== "") {
    return { raw: input.tipAmountPaise, unit: "paise" };
  }
  if (input.tipAmount !== undefined && input.tipAmount !== null && input.tipAmount !== "") {
    return { raw: input.tipAmount, unit: "rupees" };
  }
  if (input.tip !== undefined && input.tip !== null && input.tip !== "") {
    return { raw: input.tip, unit: "rupees" };
  }
  return null;
};

/**
 * @returns {{ok: true, provided: boolean, tipAmountPaise: number} | {ok: false, error: string}}
 */
export const coerceTipAmountPaise = (input = {}) => {
  const picked = pickRaw(input);
  if (!picked) return { ok: true, provided: false, tipAmountPaise: 0 };

  const number = Number(picked.raw);
  if (!Number.isFinite(number)) {
    return { ok: false, error: "tipAmount must be a finite number" };
  }
  if (number < 0) {
    return { ok: false, error: "tipAmount cannot be negative" };
  }

  const paise = picked.unit === "paise" ? Math.round(number) : rupeesToPaise(number);
  if (!Number.isFinite(paise)) {
    return { ok: false, error: "tipAmount could not be converted to paise" };
  }
  if (paise > MAX_TIP_AMOUNT_PAISE) {
    return {
      ok: false,
      error: `tipAmount cannot exceed ₹${MAX_TIP_AMOUNT_PAISE / 100}`,
    };
  }

  return { ok: true, provided: true, tipAmountPaise: Math.max(toPaise(paise), 0) };
};

/** Paise from a stored cart/booking value, clamped to a non-negative integer. */
export const sanitizeTipPaise = (value) => {
  const paise = toPaise(value);
  if (!Number.isFinite(paise) || paise <= 0) return 0;
  return Math.min(paise, MAX_TIP_AMOUNT_PAISE);
};
