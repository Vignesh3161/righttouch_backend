/**
 * 💰 MONEY UTILITIES — integer-paise financial math.
 *
 * ALL persisted financial amounts are integer PAISE (1 ₹ = 100 paise).
 * Floating-point arithmetic is NEVER persisted. Razorpay uses
 * integer paise natively, so no precision is lost across the wire.
 */

export const toPaise = (v) => {
  if (v == null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
};

/** Round to the nearest integer paise (alias used by the quotation engine). */
export const roundPaise = (v) => toPaise(v);

export const rupeesToPaise = (rupees) => {
  if (rupees == null || rupees === "") return 0;
  const n = Number(rupees);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
};

export const paiseToRupees = (paise) => {
  const p = toPaise(paise);
  return p / 100;
};

/**
 * percentageOf — integer-paise safe percentage (banker's-style round-half-up,
 * identical to Razorpay's own paise rounding).
 */
export const percentageOf = (amountPaise, percent) => {
  const amt = toPaise(amountPaise);
  const pct = Number(percent);
  if (!Number.isFinite(pct)) return 0;
  if (amt <= 0 || pct <= 0) return 0;
  return Math.round((amt * pct) / 100);
};

export const add = (...values) => values.reduce((s, v) => s + toPaise(v), 0);

export const sub = (a, b) => toPaise(a) - toPaise(b);

/**
 * splitWithCommission — the ONLY commission math in the system.
 *
 *   commissionAmountPaise  = round(totalAmountPaise × commissionPercentage / 100)
 *   technicianAmountPaise  = totalAmountPaise − commissionAmountPaise
 *
 * Invariants enforced:
 *   0 <= commissionPercentage <= ceiling
 *   0 <= commissionAmountPaise <= totalAmountPaise
 *   technicianAmountPaise >= 0
 *   commissionAmountPaise + technicianAmountPaise === totalAmountPaise
 *
 * @returns {{ok: boolean, commissionAmountPaise: number, technicianAmountPaise: number, error?: string}}
 */
export const splitWithCommission = (totalAmountPaise, commissionPercentage, ceiling = 60) => {
  const total = toPaise(totalAmountPaise);
  const pct = Number(commissionPercentage);
  const cap = Number(ceiling) > 0 && Number(ceiling) <= 100 ? Number(ceiling) : 60;

  if (total < 0) return { ok: false, commissionAmountPaise: 0, technicianAmountPaise: 0, error: "negative_total" };
  if (!Number.isFinite(pct) || pct < 0) return { ok: false, commissionAmountPaise: 0, technicianAmountPaise: 0, error: "invalid_percentage" };
  if (pct > cap) return { ok: false, commissionAmountPaise: 0, technicianAmountPaise: 0, error: "percentage_above_ceiling" };

  const commissionAmountPaise = Math.min(percentageOf(total, pct), total);
  const technicianAmountPaise = total - commissionAmountPaise;

  if (commissionAmountPaise + technicianAmountPaise !== total) {
    return { ok: false, commissionAmountPaise: 0, technicianAmountPaise: 0, error: "split_invariant_broken" };
  }
  return { ok: true, commissionAmountPaise, technicianAmountPaise };
};

/** Assert a money object satisfies the additive invariant. Throws otherwise.
 *  GST is a pass-through liability, so the correct identity is
 *  commission + technician + gst === total. */
export const assertSplit = ({ totalAmountPaise, commissionAmountPaise, technicianAmountPaise, gstAmountPaise = 0 }) => {
  const total = toPaise(totalAmountPaise);
  const c = toPaise(commissionAmountPaise);
  const t = toPaise(technicianAmountPaise);
  const g = toPaise(gstAmountPaise);
  if (c < 0 || t < 0 || g < 0) throw new Error(`negative split component (commission=${c}, technician=${t}, gst=${g})`);
  if (c + t + g !== total) {
    throw new Error(
      `split invariant violated: commission(${c}) + technician(${t}) + gst(${g}) !== total(${total})`
    );
  }
  return true;
};

/** Minimum payable amount for an online payment (Razorpay enforces ₹1). */
export const MIN_PAYABLE_PAISE = 100;

/**
 * A booking is payable online only when its total is exactly ₹0 (free) or at
 * least ₹1. Amounts between ₹0.01–₹0.99 can never be charged via Razorpay.
 * @returns {boolean}
 */
export const isPayableTotalPaise = (totalPaise) => {
  const t = toPaise(totalPaise);
  return t === 0 || t >= MIN_PAYABLE_PAISE;
};

/**
 * 🧾 splitInclusiveGst — extract GST out of an INCLUSIVE customer price.
 *
 *   baseAmountPaise = round(servicePricePaise × 100 / (100 + gstPercentage))
 *   gstAmountPaise  = servicePricePaise − baseAmountPaise
 *
 * The subtraction guarantees the invariant
 *   baseAmountPaise + gstAmountPaise === servicePricePaise
 * with zero rounding drift. At rate 0 the base equals the price and GST is 0,
 * so customer totals are byte-identical to the pre-inclusive behaviour.
 *
 * @param {number} servicePricePaise inclusive price in integer paise
 * @param {number} gstPercentage     rate in percent (0–100)
 * @returns {{baseAmountPaise: number, gstAmountPaise: number, gstPercentage: number}}
 */
export const splitInclusiveGst = (servicePricePaise, gstPercentage) => {
  const price = Math.max(toPaise(servicePricePaise), 0);
  let pct = Number(gstPercentage);
  if (!Number.isFinite(pct) || pct <= 0) {
    return { baseAmountPaise: price, gstAmountPaise: 0, gstPercentage: 0 };
  }
  if (pct > 100) pct = 100;
  const baseAmountPaise = Math.round((price * 100) / (100 + pct));
  const gstAmountPaise = price - baseAmountPaise;
  return { baseAmountPaise, gstAmountPaise, gstPercentage: pct };
};


/**
 * 🧾 splitExclusiveGst — add GST ON TOP of an ex-GST base price.
 *
 *   gstAmountPaise  = round(baseAmountPaise × gstPercentage / 100)
 *   totalAmountPaise = baseAmountPaise + gstAmountPaise
 *
 * At rate 0 the total equals the base, so callers that have not enabled GST
 * are byte-identical to the pre-GST behaviour.
 */
export const splitExclusiveGst = (baseAmountPaise, gstPercentage) => {
  const base = Math.max(toPaise(baseAmountPaise), 0);
  let pct = Number(gstPercentage);
  if (!Number.isFinite(pct) || pct <= 0) {
    return { baseAmountPaise: base, gstAmountPaise: 0, totalAmountPaise: base, gstPercentage: 0 };
  }
  if (pct > 100) pct = 100;
  const gstAmountPaise = percentageOf(base, pct);
  return {
    baseAmountPaise: base,
    gstAmountPaise,
    totalAmountPaise: base + gstAmountPaise,
    gstPercentage: pct,
  };
};

/**
 * Assert the v4 payout invariant:
 *   commission + commissionGst + tcs + technician === customerTotal
 * Service GST is a technician liability and is already inside technicianAmount.
 */
export const assertV4Split = ({
  totalAmountPaise,
  commissionAmountPaise,
  commissionGstAmountPaise = 0,
  tcsAmountPaise = 0,
  technicianAmountPaise,
}) => {
  const total = toPaise(totalAmountPaise);
  const commission = toPaise(commissionAmountPaise);
  const commissionGst = toPaise(commissionGstAmountPaise);
  const tcs = toPaise(tcsAmountPaise);
  const technician = toPaise(technicianAmountPaise);
  if (commission < 0 || commissionGst < 0 || tcs < 0 || technician < 0) {
    throw new Error(
      `negative v4 split component (commission=${commission}, commissionGst=${commissionGst}, tcs=${tcs}, technician=${technician})`
    );
  }
  if (commission + commissionGst + tcs + technician !== total) {
    throw new Error(
      `v4 split invariant violated: commission(${commission}) + commissionGst(${commissionGst}) + tcs(${tcs}) + technician(${technician}) !== total(${total})`
    );
  }
  return true;
};

/** True for snapshots created under the inclusive-GST pricing model (v3). */
export const isInclusiveGstVersion = (version) => toPaise(version) === 3;

/** True for snapshots created under the exclusive-GST pricing model (v4+). */
export const isExclusiveGstVersion = (version) => toPaise(version) >= 4;

export const CALCULATION_VERSION = 3;
export const CALCULATION_VERSION_V4 = 4;

export const zeroSnapshot = () => ({
  baseAmountPaise: 0,
  discountAmountPaise: 0,
  totalAmountPaise: 0,
  commissionPercentage: 0,
  commissionAmountPaise: 0,
  technicianAmountPaise: 0,
  commissionRuleSource: "none",
  commissionRuleId: null,
  calculationVersion: CALCULATION_VERSION,
  commissionOverridden: false,
  financialSnapshotAt: null,
  gstPercentage: 0,
  gstAmountPaise: 0,
  gstIncluded: true,
  tipAmountPaise: 0,
});
