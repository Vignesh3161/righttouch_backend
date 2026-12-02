import mongoose from "mongoose";
import ServiceCommissionRule from "../Schemas/ServiceCommissionRule.js";
import {
  toPaise,
  rupeesToPaise,
  percentageOf,
  splitWithCommission,
  splitInclusiveGst,
  splitExclusiveGst,
  assertSplit,
  assertV4Split,
  CALCULATION_VERSION,
  CALCULATION_VERSION_V4,
} from "./money.js";

/**
 * 📐 COMMISSION ENGINE — server-side, resolve-ONCE, integer paise.
 *
 * Resolution priority (booking creation ONLY):
 *   1. Booking-level Admin override (booking.commissionOverridden === true)
 *   2. Latest active ServiceCommissionRule (effectiveFrom <= now, isActive)
 *   3. Service-level commissionPercentage
 *   4. COMMISSION_DEFAULT_PERCENTAGE env fallback
 *
 * Products: commission = 0 (product commission not enabled).
 *
 * The result is snapshotted onto the ServiceBooking at creation. Payment-order
 * creation, webhook processing, settlement, and withdrawal NEVER recompute it —
 * they copy the booking snapshot (see paymentController.createPaymentOrder).
 */

const getConfig = () => {
  const ceiling = Number(process.env.COMMISSION_MAX_PERCENTAGE);
  const fallback = Number(process.env.COMMISSION_DEFAULT_PERCENTAGE);
  return {
    ceiling: ceiling > 0 && ceiling <= 100 ? ceiling : 60,
    fallback: Number.isFinite(fallback) && fallback >= 0 ? fallback : 0,
  };
};

/**
 * Get the currently-active versioned commission rule for a service.
 * @param {string} serviceId
 * @param {Function} [findRule] injectable rule finder (tests)
 */
export const getActiveCommissionRule = async (serviceId, findRule = null) => {
  if (!mongoose.Types.ObjectId.isValid(serviceId)) return null;
  const finder =
    findRule ||
    ((sid) =>
      ServiceCommissionRule.findOne({
        serviceId: sid,
        isActive: true,
        effectiveFrom: { $lte: new Date() },
      })
        .sort({ effectiveFrom: -1 })
        .lean());
  return (await finder(serviceId)) || null;
};

/**
 * Resolve the authoritative commission snapshot for a booking, in paise.
 * Called ONCE at booking creation (or admin override). NEVER at payment time.
 *
 * @param {object} opts
 * @param {object} opts.booking       booking draft (servicePricePaise / baseAmount, discount)
 * @param {object} [opts.service]     Service doc
 * @param {number} [opts.tipAmountRupees] tip in rupees (legacy callers)
 * @param {number} [opts.tipAmountPaise]  tip in paise (preferred; per-line tips)
 * @param {number} [opts.gstPercentage]   global inclusive GST rate, read once
 *   per checkout and snapshotted onto the booking. NEVER a per-service rate.
 * @param {boolean} [opts.isProduct]
 * @param {object|null} [opts.gstConfig]  live GST config snapshot
 *   ({ gstModel, gstPercentage, commissionGstPercentage, tcsPercentage, tcsEnabled })
 * @param {Function} [opts.findRule]  injectable rule finder (tests)
 *
 * @returns {Promise<{
 *   baseAmountPaise, discountAmountPaise, totalAmountPaise,
 *   gstPercentage, gstAmountPaise, gstIncluded, tipAmountPaise,
 *   commissionPercentage, commissionAmountPaise, technicianAmountPaise,
 *   commissionRuleSource, commissionRuleId, calculationVersion,
 *   commissionOverridden, financialSnapshotAt
 * }>}
 */
export const resolveCommissionSnapshot = async ({
  booking = {},
  service = null,
  tipAmountRupees = 0,
  tipAmountPaise = null,
  gstPercentage = null,
  gstConfig = null,
  isProduct = false,
  findRule = null,
}) => {
  const { ceiling } = getConfig();

  // The owner-entered price is the CUSTOMER-FACING TOTAL (GST inclusive).
  // `baseAmountPaise`/`baseAmount` from legacy callers are treated as that
  // inclusive price; GST is extracted out of it, never added on top.
  const servicePricePaise =
    booking.servicePricePaise != null
      ? Math.max(toPaise(booking.servicePricePaise), 0)
      : booking.baseAmountPaise != null
        ? Math.max(toPaise(booking.baseAmountPaise), 0)
        : Math.max(toPaise(rupeesToPaise(booking.baseAmount ?? booking.serviceAmount ?? 0)), 0);

  const tipPaise =
    tipAmountPaise != null
      ? Math.max(toPaise(tipAmountPaise), 0)
      : Math.max(toPaise(rupeesToPaise(Math.max(Number(tipAmountRupees) || 0, 0))), 0);

  const discountAmountPaise = toPaise(
    booking.discountAmountPaise ?? rupeesToPaise(booking.discountAmount ?? 0)
  );
  const explicitMrpPaise =
    booking.mrpAmountPaise != null ? toPaise(booking.mrpAmountPaise) : null;

  const requestedGst =
    gstPercentage != null
      ? Number(gstPercentage)
      : gstConfig?.gstPercentage != null
        ? Number(gstConfig.gstPercentage)
        : Number(booking.gstPercentage ?? 0);
  const exclusiveGst =
    !isProduct &&
    booking?.itemType !== "product" &&
    (gstConfig?.gstModel === "exclusive_v4" || gstConfig?.gstMode === "exclusive");

  // v3 extracts GST out of the owner-entered total; v4 adds GST on top of the
  // owner-entered ex-GST base. Products remain on the legacy inclusive path.
  const split = exclusiveGst
    ? splitExclusiveGst(servicePricePaise, requestedGst)
    : splitInclusiveGst(servicePricePaise, requestedGst);
  const {
    baseAmountPaise,
    gstAmountPaise,
    gstPercentage: resolvedGstPercentage,
  } = split;
  const totalBeforeTip = exclusiveGst ? split.totalAmountPaise : servicePricePaise;

  // ── Products: commission hard-zeroed ──
  if (isProduct || booking?.itemType === "product") {
    const totalAmountPaise = servicePricePaise;
    const serviceSellingPricePaise = totalBeforeTip;
    const mrpAmountPaise =
      explicitMrpPaise != null && explicitMrpPaise > 0
        ? explicitMrpPaise
        : serviceSellingPricePaise + discountAmountPaise;
    const snapshot = {
      mrpAmountPaise,
      serviceTotalPaise: serviceSellingPricePaise,
      serviceSellingPricePaise,
      baseAmountPaise,
      discountAmountPaise,
      totalAmountPaise,
      gstPercentage: resolvedGstPercentage,
      gstAmountPaise,
      gstIncluded: true,
      tipAmountPaise: 0,
      commissionPercentage: 0,
      commissionAmountPaise: 0,
      technicianAmountPaise: 0,
      commissionRuleSource: "product_zero",
      commissionRuleId: null,
      calculationVersion: CALCULATION_VERSION,
      commissionOverridden: false,
      financialSnapshotAt: new Date(),
    };
    // No assertSplit here: products have NO technician share, so the
    // commission + technician === total invariant does not apply.
    return snapshot;
  }

  // ── Services ──
  const totalAmountPaise = toPaise(totalBeforeTip + tipPaise);

  let commissionPercentage = null;
  let ruleSource = null;
  let ruleId = null;
  let overridden = false;

  // 1. Booking-level Admin override
  if (booking.commissionOverridden === true) {
    overridden = true;
    if (booking.commissionAmountPaise != null) {
      commissionPercentage =
        baseAmountPaise > 0 ? (booking.commissionAmountPaise / baseAmountPaise) * 100 : 0;
      ruleSource = "booking_override_amount";
    } else if (booking.commissionPercentage != null) {
      commissionPercentage = Number(booking.commissionPercentage);
      ruleSource = "booking_override_percentage";
    }
    if (commissionPercentage == null) commissionPercentage = 0;
  }

  // 2. Versioned rule
  if (!overridden) {
    const rule = service ? await getActiveCommissionRule(service._id, findRule) : null;
    if (rule) {
      commissionPercentage = Number(rule.commissionPercentage);
      ruleSource = "service_rule";
      ruleId = rule._id;
    } else if (service && Number(service.commissionPercentage) > 0) {
      // 3. Service default
      commissionPercentage = Number(service.commissionPercentage);
      ruleSource = "service_default";
    } else {
      // 4. Global fallback
      commissionPercentage = getConfig().fallback;
      ruleSource = "platform_fallback";
    }
  }

  // Clamp the RATE to the ceiling BEFORE computing money.
  commissionPercentage = Math.min(commissionPercentage || 0, ceiling);

  // NOTE: commission is computed on the EX-GST base amount ONLY (extracted
  // from the inclusive price) and never on GST or tip. GST is a pass-through
  // liability to the government and tips go 100% to the technician, so
  // neither ever pays commission. At GST 0 the base equals the price, so
  // commission/payout amounts are identical to the pre-inclusive model.

  let commissionAmountPaise;
  if (overridden && booking.commissionAmountPaise != null) {
    // Exact override amount — used verbatim, never round-tripped through a
    // percentage (percentage is derived for display only).
    commissionAmountPaise = Math.min(toPaise(booking.commissionAmountPaise), baseAmountPaise);
  } else {
    const split = splitWithCommission(baseAmountPaise, commissionPercentage, ceiling);
    if (!split.ok) {
      throw new Error(`commission resolution failed: ${split.error}`);
    }
    commissionAmountPaise = split.commissionAmountPaise;
  }

  const roundedCommissionPercentage = Math.round(commissionPercentage * 100) / 100;

  if (exclusiveGst) {
    const commissionGstPercentage = Math.max(
      Number(gstConfig?.commissionGstPercentage ?? 0) || 0,
      0
    );
    const commissionGstAmountPaise = percentageOf(
      commissionAmountPaise,
      commissionGstPercentage
    );
    const tcsEnabled = gstConfig?.tcsEnabled !== false;
    const tcsPercentage = tcsEnabled
      ? Math.max(Number(gstConfig?.tcsPercentage ?? 0) || 0, 0)
      : 0;
    const tcsAmountPaise = percentageOf(baseAmountPaise, tcsPercentage);
    const technicianAmountPaise = toPaise(
      totalAmountPaise - commissionAmountPaise - commissionGstAmountPaise - tcsAmountPaise
    );

    const serviceSellingPricePaise = totalBeforeTip;
    const mrpAmountPaise =
      explicitMrpPaise != null && explicitMrpPaise > 0
        ? explicitMrpPaise
        : serviceSellingPricePaise + discountAmountPaise;
    const snapshot = {
      mrpAmountPaise,
      serviceTotalPaise: serviceSellingPricePaise,
      serviceSellingPricePaise,
      baseAmountPaise,
      discountAmountPaise,
      totalAmountPaise,
      gstPercentage: resolvedGstPercentage,
      gstAmountPaise,
      gstIncluded: false,
      gstMode: "exclusive_v4",
      tipAmountPaise: tipPaise,
      commissionPercentage: roundedCommissionPercentage,
      commissionAmountPaise,
      commissionGstPercentage,
      commissionGstAmountPaise,
      tcsPercentage,
      tcsEnabled,
      tcsAmountPaise,
      technicianAmountPaise,
      technicianGstLiabilityPaise: gstAmountPaise,
      technicianNetPocketPaise: toPaise(baseAmountPaise - commissionAmountPaise + tipPaise),
      platformNetRevenuePaise: commissionAmountPaise,
      commissionRuleSource: ruleSource,
      commissionRuleId: ruleId,
      calculationVersion: CALCULATION_VERSION_V4,
      commissionOverridden: overridden,
      financialSnapshotAt: new Date(),
    };

    assertV4Split({
      totalAmountPaise,
      commissionAmountPaise: snapshot.commissionAmountPaise,
      commissionGstAmountPaise: snapshot.commissionGstAmountPaise,
      tcsAmountPaise: snapshot.tcsAmountPaise,
      technicianAmountPaise: snapshot.technicianAmountPaise,
    });

    return snapshot;
  }

  const serviceSellingPricePaise = baseAmountPaise + gstAmountPaise;
  const mrpAmountPaise =
    explicitMrpPaise != null && explicitMrpPaise > 0
      ? explicitMrpPaise
      : serviceSellingPricePaise + discountAmountPaise;
  const snapshot = {
    mrpAmountPaise,
    serviceTotalPaise: serviceSellingPricePaise,
    serviceSellingPricePaise,
    baseAmountPaise,
    discountAmountPaise,
    totalAmountPaise,
    gstPercentage: resolvedGstPercentage,
    gstAmountPaise,
    gstIncluded: true,
    gstMode: "inclusive_v3",
    tipAmountPaise: tipPaise,
    commissionPercentage: roundedCommissionPercentage,
    commissionAmountPaise,
    commissionGstPercentage: 0,
    commissionGstAmountPaise: 0,
    tcsPercentage: 0,
    tcsEnabled: false,
    tcsAmountPaise: 0,
    technicianAmountPaise: toPaise(baseAmountPaise - commissionAmountPaise + tipPaise),
    commissionRuleSource: ruleSource,
    commissionRuleId: ruleId,
    calculationVersion: CALCULATION_VERSION,
    commissionOverridden: overridden,
    financialSnapshotAt: new Date(),
  };

  // commission + technician + gst must reconcile to total (GST is a
  // pass-through liability, not part of the commission/technician split).
  assertSplit({
    totalAmountPaise,
    commissionAmountPaise: snapshot.commissionAmountPaise,
    technicianAmountPaise: snapshot.technicianAmountPaise,
    gstAmountPaise: snapshot.gstAmountPaise,
  });

  return snapshot;
};

/**
 * Sanitize an incoming booking payload: strip every client-submitted monetary
 * field. The server is the ONLY source of money values.
 */
export const stripClientMoneyFields = (payload = {}) => {
  const banned = [
    "commissionPercentage",
    "commissionAmount",
    "commissionAmountPaise",
    "technicianAmount",
    "technicianAmountPaise",
    "totalAmount",
    "totalAmountPaise",
    "platformRevenue",
    "platformRevenuePaise",
    "walletAmount",
    "gstAmount",
    "gstAmountPaise",
  ];
  const out = { ...payload };
  for (const k of banned) delete out[k];
  return out;
};