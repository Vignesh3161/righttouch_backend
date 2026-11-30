import { toPaise, splitInclusiveGst } from "./money.js";

/**
 * 🧾 CANONICAL PRICE BREAKDOWN DTO
 *
 * The customer-facing price is GST-INCLUSIVE: `totalAmountPaise` is the
 * amount the customer sees and pays (plus any tip). `baseAmountPaise` is the
 * ex-GST taxable value extracted out of that total. `discountAmountPaise` is
 * the reduction from MRP and is informational — it is already reflected in
 * the inclusive price.
 *
 * Two variants:
 *   - customer: no commission, no technician amounts
 *   - admin:    adds commission + technician payout for the dashboard
 *
 * Existing fields keep their names/types; this DTO is additive.
 */

const finiteNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

export const buildPriceBreakdownFromSnapshot = (snapshot = {}, { variant = "customer" } = {}) => {
  const baseAmountPaise = toPaise(snapshot.baseAmountPaise);
  const gstAmountPaise = toPaise(snapshot.gstAmountPaise);
  const gstPercentage = finiteNumber(snapshot.gstPercentage, 0);
  const calculationVersion = finiteNumber(snapshot.calculationVersion, 1);

  const breakdown = {
    baseAmountPaise,
    discountAmountPaise: toPaise(snapshot.discountAmountPaise),
    taxableAmountPaise: baseAmountPaise,
    gstPercentage,
    gstAmountPaise,
    // v1/v2 snapshots used EXCLUSIVE GST; only v3+ (or an explicit flag on the
    // snapshot) is inclusive. Historical snapshots render exactly as before.
    gstIncluded: snapshot.gstIncluded === true || calculationVersion >= 3,
    tipAmountPaise: toPaise(snapshot.tipAmountPaise),
    totalAmountPaise: toPaise(snapshot.totalAmountPaise),
  };

  if (variant === "admin") {
    breakdown.commissionPercentage = finiteNumber(snapshot.commissionPercentage, 0);
    breakdown.commissionAmountPaise = toPaise(snapshot.commissionAmountPaise);
    breakdown.technicianAmountPaise = toPaise(snapshot.technicianAmountPaise);
    breakdown.commissionRuleSource = snapshot.commissionRuleSource ?? null;
    breakdown.calculationVersion = calculationVersion;
  }

  return breakdown;
};

/**
 * Pre-booking preview for a cart line, using the same inclusive math as the
 * booking snapshot (live discounted price, global GST rate, per-line tip).
 */
export const buildCartLinePriceBreakdown = ({
  service = {},
  quantity = 1,
  tipAmountPaise = 0,
  gstPercentage = 0,
} = {}) => {
  const qty = Math.max(Math.floor(Number(quantity) || 1), 1);
  const serviceCost = Math.max(Number(service.serviceCost) || 0, 0);
  const unitPrice =
    Number(service.discountedPrice) > 0 ? Number(service.discountedPrice) : serviceCost;
  const inclusivePricePaise = Math.round(unitPrice * qty * 100);
  const discountAmountPaise = Math.round(Math.max(serviceCost - unitPrice, 0) * qty * 100);

  const {
    baseAmountPaise,
    gstAmountPaise,
    gstPercentage: resolvedRate,
  } = splitInclusiveGst(inclusivePricePaise, gstPercentage);
  const tipPaise = Math.max(toPaise(tipAmountPaise), 0);

  return {
    baseAmountPaise,
    discountAmountPaise,
    taxableAmountPaise: baseAmountPaise,
    gstPercentage: resolvedRate,
    gstAmountPaise,
    gstIncluded: true,
    tipAmountPaise: tipPaise,
    totalAmountPaise: baseAmountPaise + gstAmountPaise + tipPaise,
  };
};

/** Sum line-level customer breakdowns into a cart/checkout summary. */
export const aggregatePriceBreakdowns = (breakdowns = []) => {
  const totals = {
    baseAmountPaise: 0,
    discountAmountPaise: 0,
    taxableAmountPaise: 0,
    gstAmountPaise: 0,
    tipAmountPaise: 0,
    totalAmountPaise: 0,
  };

  let rate = null;
  let uniformRate = true;

  for (const item of breakdowns) {
    totals.baseAmountPaise += toPaise(item?.baseAmountPaise);
    totals.discountAmountPaise += toPaise(item?.discountAmountPaise);
    totals.taxableAmountPaise += toPaise(item?.taxableAmountPaise);
    totals.gstAmountPaise += toPaise(item?.gstAmountPaise);
    totals.tipAmountPaise += toPaise(item?.tipAmountPaise);
    totals.totalAmountPaise += toPaise(item?.totalAmountPaise);

    const itemRate = finiteNumber(item?.gstPercentage, 0);
    if (rate === null) rate = itemRate;
    else if (rate !== itemRate) uniformRate = false;
  }

  return {
    ...totals,
    gstPercentage: uniformRate ? (rate ?? 0) : null,
    gstIncluded: true,
  };
};
