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

const presentFields = (input = {}) => {
  const fields = [];
  if (input.tipAmountPaise !== undefined && input.tipAmountPaise !== null && input.tipAmountPaise !== "") {
    fields.push({ name: "tipAmountPaise", raw: input.tipAmountPaise, unit: "paise" });
  }
  if (input.tipAmount !== undefined && input.tipAmount !== null && input.tipAmount !== "") {
    fields.push({ name: "tipAmount", raw: input.tipAmount, unit: "rupees" });
  }
  if (input.tip !== undefined && input.tip !== null && input.tip !== "") {
    fields.push({ name: "tip", raw: input.tip, unit: "rupees" });
  }
  if (input.customTip !== undefined && input.customTip !== null && input.customTip !== "") {
    fields.push({ name: "customTip", raw: input.customTip, unit: "rupees" });
  }
  return fields;
};

/**
 * Canonical paise-based tip coercion & validation.
 * Rejects negative, non-finite, fractional-paise, over-cap, or conflicting
 * tip fields (e.g. `tipAmountPaise: 7500` paired with `tipAmount: 50`).
 * @returns {{ok: true, provided: boolean, tipAmountPaise: number} | {ok: false, error: string}}
 */
export const coerceTipAmountPaise = (input = {}) => {
  const fields = presentFields(input);
  if (fields.length === 0) return { ok: true, provided: false, tipAmountPaise: 0 };

  let canonicalPaise = null;
  let canonicalName = null;

  for (const f of fields) {
    const number = Number(f.raw);
    if (!Number.isFinite(number)) {
      return { ok: false, error: `${f.name} must be a finite number` };
    }
    if (number < 0) {
      return { ok: false, error: "tipAmount cannot be negative" };
    }
    if (f.unit === "paise" && !Number.isInteger(number)) {
      return { ok: false, error: "tipAmountPaise must be an integer" };
    }

    const paise = f.unit === "paise" ? number : rupeesToPaise(number);
    if (!Number.isFinite(paise)) {
      return { ok: false, error: `${f.name} could not be converted to paise` };
    }
    if (paise > MAX_TIP_AMOUNT_PAISE) {
      return {
        ok: false,
        error: `tipAmount cannot exceed ₹${MAX_TIP_AMOUNT_PAISE / 100}`,
      };
    }

    const normalized = Math.max(toPaise(paise), 0);
    if (canonicalPaise === null) {
      canonicalPaise = normalized;
      canonicalName = f.name;
    } else if (normalized !== canonicalPaise) {
      return {
        ok: false,
        error: `Conflicting tip values: ${canonicalName} (${canonicalPaise} paise) does not match ${f.name} (${normalized} paise)`,
      };
    }
  }

  return { ok: true, provided: true, tipAmountPaise: canonicalPaise ?? 0 };
};

/** Paise from a stored cart/booking value, clamped to a non-negative integer. */
export const sanitizeTipPaise = (value) => {
  const paise = toPaise(value);
  if (!Number.isFinite(paise) || paise <= 0) return 0;
  return Math.min(paise, MAX_TIP_AMOUNT_PAISE);
};
