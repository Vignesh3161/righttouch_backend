import { toPaise, splitInclusiveGst, splitExclusiveGst, percentageOf } from "./money.js";
import { getGstConfig, GST_MODEL_EXCLUSIVE_V4 } from "./gstConfig.js";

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

const clampPercentage = (value) => {
  const pct = Number(value);
  if (!Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, pct));
};

const pickAllowedFields = (source, keys) => {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
};

/**
 * Resolve the authoritative selling price in integer paise for a Service.
 * Priority:
 *   1. Persisted `sellingPricePaise` (schema source of truth)
 *   2. Recomputed from `serviceCost` and clamped `serviceDiscountPercentage`
 *   3. Legacy fixture fallback `discountedPrice` only when discount % is absent
 * Never falls back to MRP when discounted price is legitimately ₹0 (100% off).
 */
export const resolveServiceSellingPricePaise = (service = {}) => {
  if (
    service?.sellingPricePaise !== undefined &&
    service?.sellingPricePaise !== null &&
    Number.isFinite(Number(service.sellingPricePaise)) &&
    Number(service.sellingPricePaise) >= 0
  ) {
    return Math.round(Number(service.sellingPricePaise));
  }

  const serviceCost = Math.max(finiteNumber(service?.serviceCost, 0), 0);
  if (
    service?.serviceDiscountPercentage !== undefined &&
    service?.serviceDiscountPercentage !== null &&
    Number.isFinite(Number(service.serviceDiscountPercentage))
  ) {
    const pct = clampPercentage(service.serviceDiscountPercentage);
    return Math.max(0, Math.round(serviceCost * 100 * (1 - pct / 100)));
  }

  if (
    service?.discountedPrice !== undefined &&
    service?.discountedPrice !== null &&
    Number.isFinite(Number(service.discountedPrice)) &&
    Number(service.discountedPrice) >= 0
  ) {
    return Math.round(Number(service.discountedPrice) * 100);
  }

  return Math.round(serviceCost * 100);
};

export const resolveServiceSellingPriceRupees = (service = {}) =>
  resolveServiceSellingPricePaise(service) / 100;

const SHARED_PUBLIC_SERVICE_FIELDS = [
  "_id",
  "categoryId",
  "serviceName",
  "description",
  "serviceType",
  "pricingType",
  "whatIncluded",
  "whatNotIncluded",
  "serviceImages",
  "serviceHighlights",
  "serviceWarranty",
  "frequentlyAskedQuestions",
  "supportedBrands",
  "rectifyMethod",
  "faultReasons",
  "toolsEquipments",
  "serviceChecklist",
  "requiresSpareParts",
  "duration",
  "durationMinutes",
  "siteVisitRequired",
  "ratingSummary",
  "isPopular",
  "isRecommended",
  "isActive",
  "zoneRestricted",
  "availabilityMetadata",
  "createdAt",
  "updatedAt",
];

const CUSTOMER_SERVICE_FIELDS = [
  ...SHARED_PUBLIC_SERVICE_FIELDS,
  "serviceCost",
  "minimumVisitCharge",
  "serviceDiscountPercentage",
];

const ADMIN_SERVICE_FIELDS = [
  ...CUSTOMER_SERVICE_FIELDS,
  "gstPercentage",
  "commissionPercentage",
  "commissionAmount",
  "technicianAmount",
  "deletedAt",
  "deletedBy",
  "coveragePolygon",
  "__v",
];

/**
 * Serialize a Service document using a strict per-role ALLOWLIST.
 * - Admin / Owner (exact case): full admin fields + canonical display price
 * - Technician (exact case): operational details + technicianAmount only
 * - Customer / anonymous / unknown / mismatched-case roles: customer-safe fields
 *   showing full admin price without GST deduction or margin leaks.
 */
export const serializeServiceForRole = (service, role = null) => {
  if (!service || typeof service !== "object") return service;
  const raw = service.toObject ? service.toObject() : service;

  if (role === "Technician") {
    return {
      ...pickAllowedFields(raw, SHARED_PUBLIC_SERVICE_FIELDS),
      technicianAmount: raw.technicianAmount || 0,
    };
  }

  const mrpPricePaise = Math.max(0, Math.round(finiteNumber(raw.serviceCost, 0) * 100));
  const sellingPricePaise = resolveServiceSellingPricePaise(raw);
  const displayPrice = sellingPricePaise / 100;
  const mrp = mrpPricePaise / 100;
  const discountAmount = Math.max(0, mrpPricePaise - sellingPricePaise) / 100;
  const discountPercentage =
    raw.serviceDiscountPercentage !== undefined && raw.serviceDiscountPercentage !== null
      ? clampPercentage(raw.serviceDiscountPercentage)
      : mrp > 0 && discountAmount > 0
        ? Math.round((discountAmount / mrp) * 100)
        : 0;

  const gstConfig = getGstConfig();
  const exclusiveGst = gstConfig.gstModel === GST_MODEL_EXCLUSIVE_V4;
  const exclusiveSplit = exclusiveGst
    ? splitExclusiveGst(sellingPricePaise, gstConfig.gstPercentage)
    : null;

  const baseResult = {
    price: displayPrice,
    exactPriceWithGst: displayPrice,
    discountedPrice: displayPrice,
    sellingPricePaise,
    displayPrice,
    displayPricePaise: sellingPricePaise,
    mrp,
    mrpPrice: mrp,
    mrpPricePaise,
    mrpWithGst: mrp,
    mrpWithGstPaise: mrpPricePaise,
    cardPrice: displayPrice,
    cardPricePaise: sellingPricePaise,
    cardMrp: mrp,
    cardMrpPaise: mrpPricePaise,
    discountAmount,
    discountPercentage,
    gstIncluded: true,
  };

  if (exclusiveGst && exclusiveSplit) {
    const basePricePaise = exclusiveSplit.baseAmountPaise;
    const priceWithGstPaise = exclusiveSplit.totalAmountPaise;
    const mrpWithGstSplit = splitExclusiveGst(
      mrpPricePaise,
      gstConfig.gstPercentage
    );
    baseResult.price = basePricePaise / 100;
    baseResult.exactPriceWithGst = priceWithGstPaise / 100;
    baseResult.discountedPrice = basePricePaise / 100;
    baseResult.sellingPricePaise = priceWithGstPaise;
    baseResult.displayPrice = basePricePaise / 100;
    baseResult.displayPricePaise = basePricePaise;
    baseResult.basePrice = basePricePaise / 100;
    baseResult.basePricePaise = basePricePaise;
    baseResult.priceWithGst = priceWithGstPaise / 100;
    baseResult.priceWithGstPaise = priceWithGstPaise;
    baseResult.gstPercentage = gstConfig.gstPercentage;
    baseResult.gstAmount = exclusiveSplit.gstAmountPaise / 100;
    baseResult.gstAmountPaise = exclusiveSplit.gstAmountPaise;
    baseResult.mrpWithGst = mrpWithGstSplit.totalAmountPaise / 100;
    baseResult.mrpWithGstPaise = mrpWithGstSplit.totalAmountPaise;
    baseResult.cardPrice = priceWithGstPaise / 100;
    baseResult.cardPricePaise = priceWithGstPaise;
    baseResult.cardMrp = mrpWithGstSplit.totalAmountPaise / 100;
    baseResult.cardMrpPaise = mrpWithGstSplit.totalAmountPaise;
    baseResult.gstIncluded = false;
    baseResult.gstMode = "exclusive_v4";
  }

  if (role === "Admin" || role === "Owner") {
    return {
      ...pickAllowedFields(raw, ADMIN_SERVICE_FIELDS),
      ...baseResult,
    };
  }

  return {
    ...pickAllowedFields(raw, CUSTOMER_SERVICE_FIELDS),
    ...baseResult,
  };
};

export const buildPriceBreakdownFromSnapshot = (snapshot = {}, { variant = "customer" } = {}) => {
  const baseAmountPaise = toPaise(snapshot.baseAmountPaise);
  const gstAmountPaise = toPaise(snapshot.gstAmountPaise);
  const discountAmountPaise = toPaise(snapshot.discountAmountPaise);
  const tipAmountPaise = toPaise(snapshot.tipAmountPaise);
  const totalAmountPaise = toPaise(snapshot.totalAmountPaise);
  const gstPercentage = finiteNumber(snapshot.gstPercentage, 0);
  const calculationVersion = finiteNumber(snapshot.calculationVersion, 1);
  const gstIncluded = snapshot.gstIncluded === true || calculationVersion === 3;

  const baseAmount = baseAmountPaise / 100;
  const gstAmount = gstAmountPaise / 100;
  const discountAmount = discountAmountPaise / 100;
  const tipAmount = tipAmountPaise / 100;
  const totalAmount = totalAmountPaise / 100;
  const serviceSellingPricePaise = baseAmountPaise + gstAmountPaise;
  const serviceSellingPrice = serviceSellingPricePaise / 100;
  const mrpAmountPaise = serviceSellingPricePaise + discountAmountPaise;
  const mrpAmount = mrpAmountPaise / 100;

  const split = {
    mrp: mrpAmount,
    mrpAmount,
    discount: discountAmount,
    discountAmount,
    itemTotal: serviceSellingPrice,
    serviceSellingPrice,
    subtotal: serviceSellingPrice,
    baseAmount,
    taxableAmount: baseAmount,
    gstPercentage,
    gstAmount,
    tipAmount,
    totalAmount,
    gstIncluded,
    mrpAmountPaise,
    serviceSellingPricePaise,
    baseAmountPaise,
    discountAmountPaise,
    taxableAmountPaise: baseAmountPaise,
    gstAmountPaise,
    tipAmountPaise,
    totalAmountPaise,
  };

  const breakdown = {
    mrpAmountPaise,
    mrpAmount,
    serviceSellingPricePaise,
    serviceSellingPrice,
    itemTotal: serviceSellingPrice,
    subtotal: serviceSellingPrice,
    baseAmountPaise,
    baseAmount,
    discountAmountPaise,
    discountAmount,
    taxableAmountPaise: baseAmountPaise,
    taxableAmount: baseAmount,
    gstPercentage,
    gstAmountPaise,
    gstAmount,
    // v1/v2 snapshots used EXCLUSIVE GST; only v3 (or an explicit flag on
    // the snapshot) is inclusive. v4 is explicit exclusive GST.
    gstIncluded,
    gstMode: snapshot.gstMode ?? (gstIncluded ? "inclusive_v3" : "exclusive_v4"),
    pricingVersion: calculationVersion,
    commissionGstPercentage: finiteNumber(snapshot.commissionGstPercentage, 0),
    commissionGstAmountPaise: toPaise(snapshot.commissionGstAmountPaise),
    tcsPercentage: finiteNumber(snapshot.tcsPercentage, 0),
    tcsEnabled: snapshot.tcsEnabled === true,
    tcsAmountPaise: toPaise(snapshot.tcsAmountPaise),
    technicianGstLiabilityPaise: toPaise(snapshot.technicianGstLiabilityPaise),
    technicianNetPocketPaise: toPaise(snapshot.technicianNetPocketPaise),
    platformNetRevenuePaise: toPaise(snapshot.platformNetRevenuePaise),
    tipAmountPaise,
    tipAmount,
    totalAmountPaise,
    totalAmount,
    split,
  };

  if (variant === "admin") {
    breakdown.commissionPercentage = finiteNumber(snapshot.commissionPercentage, 0);
    breakdown.commissionAmountPaise = toPaise(snapshot.commissionAmountPaise);
    breakdown.technicianAmountPaise = toPaise(snapshot.technicianAmountPaise);
    breakdown.commissionAmount = breakdown.commissionAmountPaise / 100;
    breakdown.technicianAmount = breakdown.technicianAmountPaise / 100;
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
  gstConfig = null,
} = {}) => {
  const qty = Math.max(Math.floor(Number(quantity) || 1), 1);
  const serviceCost = Math.max(finiteNumber(service?.serviceCost, 0), 0);
  const unitPricePaise = resolveServiceSellingPricePaise(service);
  const mrpAmountPaise = Math.round(serviceCost * qty * 100);
  const inclusivePricePaise = unitPricePaise * qty;
  const discountAmountPaise = Math.max(mrpAmountPaise - inclusivePricePaise, 0);

  const liveConfig = gstConfig || getGstConfig();
  const exclusiveGst = liveConfig.gstModel === GST_MODEL_EXCLUSIVE_V4;
  const resolvedGstRate =
    gstPercentage != null && gstPercentage !== 0
      ? gstPercentage
      : liveConfig.gstPercentage;
  const {
    baseAmountPaise,
    gstAmountPaise,
    gstPercentage: resolvedRate,
  } = exclusiveGst
    ? splitExclusiveGst(inclusivePricePaise, resolvedGstRate)
    : splitInclusiveGst(inclusivePricePaise, resolvedGstRate);
  const tipPaise = Math.max(toPaise(tipAmountPaise), 0);
  const totalAmountPaise =
    (exclusiveGst ? baseAmountPaise + gstAmountPaise : baseAmountPaise + gstAmountPaise) + tipPaise;
  const customerPricePaise = baseAmountPaise + gstAmountPaise;

  const unitPrice = (exclusiveGst ? baseAmountPaise / qty : unitPricePaise) / 100;
  const mrp = serviceCost;
  const mrpAmount = mrpAmountPaise / 100;
  const serviceSellingPrice = customerPricePaise / 100;
  const itemTotal = serviceSellingPrice;
  const discountAmount = discountAmountPaise / 100;
  const baseAmount = baseAmountPaise / 100;
  const taxableAmount = baseAmountPaise / 100;
  const gstAmount = gstAmountPaise / 100;
  const tipAmount = tipPaise / 100;
  const totalAmount = totalAmountPaise / 100;

  const split = {
    mrp: mrpAmount,
    mrpAmount,
    discount: discountAmount,
    discountAmount,
    itemTotal,
    serviceSellingPrice,
    subtotal: serviceSellingPrice,
    baseAmount,
    taxableAmount,
    gstPercentage: resolvedRate,
    gstAmount,
    tipAmount,
    totalAmount,
    gstIncluded: !exclusiveGst,
    gstMode: exclusiveGst ? "exclusive_v4" : "inclusive_v3",
    pricingVersion: exclusiveGst ? 4 : 3,
    mrpAmountPaise,
    serviceSellingPricePaise: customerPricePaise,
    baseAmountPaise,
    discountAmountPaise,
    taxableAmountPaise: baseAmountPaise,
    gstAmountPaise,
    tipAmountPaise: tipPaise,
    totalAmountPaise,
  };

  return {
    unitPrice,
    price: unitPrice,
    exactPriceWithGst: serviceSellingPrice,
    mrp,
    mrpAmount,
    mrpAmountPaise,
    serviceSellingPrice,
    serviceSellingPricePaise: customerPricePaise,
    itemTotal,
    subtotal: serviceSellingPrice,
    baseAmount,
    baseAmountPaise,
    discountAmount,
    discountAmountPaise,
    taxableAmount,
    taxableAmountPaise: baseAmountPaise,
    gstPercentage: resolvedRate,
    gstAmount,
    gstAmountPaise,
    gstIncluded: !exclusiveGst,
    gstMode: exclusiveGst ? "exclusive_v4" : "inclusive_v3",
    pricingVersion: exclusiveGst ? 4 : 3,
    tipAmount,
    tipAmountPaise: tipPaise,
    totalAmount,
    totalAmountPaise,
    split,
  };
};

/** Sum line-level customer breakdowns into a cart/checkout summary. */
export const aggregatePriceBreakdowns = (breakdowns = []) => {
  const totals = {
    mrpAmountPaise: 0,
    serviceSellingPricePaise: 0,
    baseAmountPaise: 0,
    discountAmountPaise: 0,
    taxableAmountPaise: 0,
    gstAmountPaise: 0,
    tipAmountPaise: 0,
    totalAmountPaise: 0,
  };

  let rate = null;
  let uniformRate = true;
  let gstIncluded = true;
  let gstMode = "inclusive_v3";

  for (const item of breakdowns) {
    const base = toPaise(item?.baseAmountPaise);
    const gst = toPaise(item?.gstAmountPaise);
    const disc = toPaise(item?.discountAmountPaise);
    const selling =
      item?.serviceSellingPricePaise !== undefined
        ? toPaise(item.serviceSellingPricePaise)
        : base + gst;
    const mrp =
      item?.mrpAmountPaise !== undefined ? toPaise(item.mrpAmountPaise) : selling + disc;

    totals.mrpAmountPaise += mrp;
    totals.serviceSellingPricePaise += selling;
    totals.baseAmountPaise += base;
    totals.discountAmountPaise += disc;
    totals.taxableAmountPaise += toPaise(item?.taxableAmountPaise);
    totals.gstAmountPaise += gst;
    totals.tipAmountPaise += toPaise(item?.tipAmountPaise);
    totals.totalAmountPaise += toPaise(item?.totalAmountPaise);

    const itemRate = finiteNumber(item?.gstPercentage, 0);
    if (rate === null) rate = itemRate;
    else if (rate !== itemRate) uniformRate = false;
    if (item?.gstIncluded === false) gstIncluded = false;
    if (item?.gstMode) gstMode = item.gstMode;
  }

  const gstPercentage = uniformRate ? (rate ?? 0) : null;
  const mrpAmount = totals.mrpAmountPaise / 100;
  const serviceSellingPrice = totals.serviceSellingPricePaise / 100;
  const itemTotal = serviceSellingPrice;
  const subtotal = serviceSellingPrice;
  const baseAmount = totals.baseAmountPaise / 100;
  const taxableAmount = totals.taxableAmountPaise / 100;
  const discountAmount = totals.discountAmountPaise / 100;
  const gstAmount = totals.gstAmountPaise / 100;
  const tipAmount = totals.tipAmountPaise / 100;
  const totalAmount = totals.totalAmountPaise / 100;

  const split = {
    mrp: mrpAmount,
    mrpAmount,
    discount: discountAmount,
    discountAmount,
    itemTotal,
    serviceSellingPrice,
    subtotal,
    baseAmount,
    taxableAmount,
    gstPercentage,
    gstAmount,
    tipAmount,
    totalAmount,
    gstIncluded: true,
    mrpAmountPaise: totals.mrpAmountPaise,
    serviceSellingPricePaise: totals.serviceSellingPricePaise,
    baseAmountPaise: totals.baseAmountPaise,
    discountAmountPaise: totals.discountAmountPaise,
    taxableAmountPaise: totals.taxableAmountPaise,
    gstAmountPaise: totals.gstAmountPaise,
    tipAmountPaise: totals.tipAmountPaise,
    totalAmountPaise: totals.totalAmountPaise,
  };

  return {
    ...totals,
    mrpAmount,
    serviceSellingPrice,
    itemTotal,
    subtotal,
    baseAmount,
    discountAmount,
    taxableAmount,
    gstAmount,
    tipAmount,
    totalAmount,
    gstPercentage,
    gstIncluded,
    gstMode,
    split,
  };
};
