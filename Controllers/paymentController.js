import crypto from "node:crypto";
import mongoose from "mongoose";

import Payment from "../Schemas/Payment.js";
import PaymentEvent from "../Schemas/PaymentEvent.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Service from "../Schemas/Service.js";
import Product from "../Schemas/Product.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import Quotation from "../Schemas/Quotation.js";

import {
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyRazorpaySignature,
  verifyWebhookSignature,
} from "../Utils/razorpay.js";
import { dummyPaymentsActive, DUMMY_PAYMENT_PREFIX } from "../Utils/dummyPayments.js";
import { toPaise, rupeesToPaise } from "../Utils/money.js";
import { coerceTipAmountPaise } from "../Utils/tip.js";
import { buildPriceBreakdownFromSnapshot } from "../Utils/priceBreakdown.js";
import { normalizeBookingStatus } from "../Utils/bookingStatus.js";
import { isServicePaymentEligible } from "../Utils/servicePaymentEligibility.js";

// C6: the record-offline `amount` contract is RUPEES (all admin money inputs
// in this codebase are rupees; the audit mirror below stores targetPaise/100).
// Convert exactly once at this boundary via rupeesToPaise. Paise-denominated
// snapshot fields keep using toPaise — never mix the two converters.
export const MAX_OFFLINE_AMOUNT_RUPEES = 10000000; // ₹1cr sanity cap per recording

export const parseOfflineRupees = (amount) => {
  const n = typeof amount === "string" && amount.trim() !== "" ? Number(amount.trim()) : Number(amount);
  if (!Number.isFinite(n)) {
    const err = new Error("Invalid amount: must be a finite number in rupees");
    err.statusCode = 400;
    throw err;
  }
  if (n <= 0) {
    const err = new Error("Invalid amount: must be greater than zero");
    err.statusCode = 400;
    throw err;
  }
  if (n > MAX_OFFLINE_AMOUNT_RUPEES) {
    const err = new Error(`Invalid amount: exceeds maximum of ₹${MAX_OFFLINE_AMOUNT_RUPEES}`);
    err.statusCode = 400;
    throw err;
  }
  const paise = rupeesToPaise(n);
  if (!Number.isFinite(paise) || paise <= 0) {
    const err = new Error("Invalid amount: conversion failed");
    err.statusCode = 400;
    throw err;
  }
  return paise;
};

export const OFFLINE_PAYMENT_MODES = [
  "cash",
  "bank_transfer",
  "upi_direct",
  "cheque",
  "card",
  "other",
  "offline",
];

export const normalizeOfflinePaymentMode = (paymentMode) => {
  const raw = String(paymentMode || "cash").trim().toLowerCase();
  const aliases = {
    upi: "upi_direct",
    bank: "bank_transfer",
    banktransfer: "bank_transfer",
    pos: "card",
    pos_card: "card",
    debit_card: "card",
    credit_card: "card",
  };
  const mode = aliases[raw] || raw;
  return OFFLINE_PAYMENT_MODES.includes(mode) ? mode : null;
};

import {
  markPaymentSucceeded,
  markPaymentFailed,
  resolveManualReview as resolveManualReviewPaymentTransition,
} from "../Utils/paymentTransitions.js";
import { settleBookingEarningsIfEligible } from "../Utils/settlement.js";
import { writeAuditLog } from "../Utils/audit.js";
import { handleRefundWebhook } from "../Utils/refundEngine.js";
import { sendPushNotification } from "../Utils/sendNotification.js";
import {
  applyPaymentRewardDiscount,
  releaseRedemptionForPayment,
} from "../Services/rewardService.js";
import { emitProductBookingChanged } from "../Utils/productRealtime.js";

/* ================= HELPERS ================= */

import { ok, fail } from "../Utils/apiResponse.js";

const toMoney = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const isPrivilegedRole = (role) => ["Admin", "Owner"].includes(role);

const requireAdminOrOwner = (req, res) => {
  if (!isPrivilegedRole(req.user?.role)) {
    fail(res, 403, "Admin/Owner access only");
    return false;
  }
  return true;
};

/**
 * Create the Payment record as a pure COPY of the booking's financial snapshot
 * (never recomputed). Shared by the paid and the free (₹0) flows.
 */
const createPaymentFromSnapshot = async ({ bookingId, itemType, snapshot, snapshotTotalPaise }) => {
  try {
    const paymentType = itemType ? itemType.toUpperCase() : "SERVICE";
    const settlementType = paymentType === "SERVICE" ? "TECHNICIAN_COMMISSION" : "COMPANY_REVENUE";

    return await Payment.create({
      bookingId,
      itemType,
      paymentType,
      settlementType,
      idempotencyKey: `payment-booking:${bookingId}`,
      baseAmountPaise: snapshot.baseAmountPaise ?? 0,
      grossTotalAmountPaise: snapshotTotalPaise,
      totalAmountPaise: snapshotTotalPaise,
      rewardDiscountPaise: 0,
      rewardCoinsRedeemed: 0,
      commissionPercentage: snapshot.commissionPercentage ?? 0,
      commissionAmountPaise: snapshot.commissionAmountPaise ?? 0,
      commissionGstPercentage: snapshot.commissionGstPercentage ?? 0,
      commissionGstAmountPaise: snapshot.commissionGstAmountPaise ?? 0,
      technicianAmountPaise: snapshot.technicianAmountPaise ?? 0,
      gstAmountPaise: snapshot.gstAmountPaise ?? 0,
      gstIncluded: snapshot.gstIncluded !== false,
      gstMode: snapshot.gstMode ?? "inclusive_v3",
      tcsPercentage: snapshot.tcsPercentage ?? 0,
      tcsEnabled: snapshot.tcsEnabled === true,
      tcsAmountPaise: snapshot.tcsAmountPaise ?? 0,
      technicianGstLiabilityPaise: snapshot.technicianGstLiabilityPaise ?? 0,
      technicianNetPocketPaise: snapshot.technicianNetPocketPaise ?? 0,
      platformNetRevenuePaise: snapshot.platformNetRevenuePaise ?? 0,
      tipAmountPaise: snapshot.tipAmountPaise ?? 0,
      commissionRuleSource: snapshot.commissionRuleSource ?? null,
      commissionRuleId: snapshot.commissionRuleId ?? null,
      calculationVersion: snapshot.calculationVersion ?? 1,
      // Legacy rupee mirrors
      serviceAmount: toPaise(snapshot.baseAmountPaise) / 100,
      baseAmount: toPaise(snapshot.baseAmountPaise) / 100,
      gstPercentage: snapshot.gstPercentage ?? 0,
      gstAmount: toPaise(snapshot.gstAmountPaise) / 100,
      tipAmount: toPaise(snapshot.tipAmountPaise) / 100,
      totalAmount: snapshotTotalPaise / 100,
      commissionAmount: toPaise(snapshot.commissionAmountPaise) / 100,
      technicianAmount: toPaise(snapshot.technicianAmountPaise) / 100,
      provider: "razorpay",
      mode: "online",
      currency: "INR",
    });
  } catch (err) {
    // 🔒 Two concurrent requests both tried to create the Payment for the same
    // booking (unique bookingId). Treat the race as a conflict-safe reuse of the
    // first-created record instead of throwing a 500 double-charge error.
    if (err?.code === 11000) {
      const existing = await Payment.findOne({ bookingId });
      if (existing) return existing;
    }
    throw err;
  }
};

/**
 * Notify customer + technician once a payment actually transitions to success
 * (never on idempotent duplicates). Push + socket; failures are logged only.
 */
const notifyPaymentSucceeded = async (req, payment) => {
  try {
    let customerId = null;
    let technicianId = null;

    if (payment.itemType === "product") {
      const pb = await ProductBooking.findById(payment.bookingId).select("customerId").lean();
      customerId = pb?.customerId;
    } else if (payment.itemType === "quotation") {
      const q = await Quotation.findById(payment.bookingId).select("customerId").lean();
      customerId = q?.customerId;
    } else {
      const sb = await ServiceBooking.findById(payment.bookingId).select("customerId technicianId").lean();
      customerId = sb?.customerId;
      technicianId = sb?.technicianId;
    }

    if (!customerId) return;

    const io = req?.io;
    const bodyText = (payment.itemType === "product" || payment.itemType === "quotation")
      ? `Product payment successful. ₹${payment.totalAmount} payment received. Your product order is confirmed.`
      : `Your payment of ₹${payment.totalAmount} for the service is confirmed.`;

    try {
      const { sendAppNotification } = await import("../Services/unifiedNotificationService.js");
      await sendAppNotification({
        userId: customerId.toString(),
        recipientType: "customer",
        type: "PAYMENT_SUCCESS",
        title: "Payment Successful",
        message: bodyText,
        bookingId: payment.bookingId,
        metadata: {
          socketEvent: "payment_success",
          stage: "payment_success",
          ...(payment.itemType === "product" ? { route: "/quotations?tab=3" } : {}),
        },
        priority: "high",
        category: "payment",
        io,
      });
    } catch (notifyErr) {
      console.error("notifyPaymentSucceeded notification error:", notifyErr.message);
    }

    if (io) {
      io.to(`customer_${customerId}`).emit("payment_success", {
        bookingId: payment.bookingId,
        amount: payment.totalAmount,
        status: "success",
      });

      // Notify Admin socket rooms so Admin Dashboard reflects "Paid" state immediately
      io.to("admin_room").to("admin").emit("payment_success", {
        bookingId: payment.bookingId,
        itemType: payment.itemType,
        amount: payment.totalAmount,
        status: "success",
      });
    }

    if (technicianId) {
      await sendPushNotification(technicianId.toString(), {
        title: "Payment Received",
        body: `Payment of ₹${payment.totalAmount} received. Earnings credited to your wallet.`,
        data: { bookingId: payment.bookingId?.toString(), type: "PAYMENT_RECEIVED" },
      }, { recipientType: "technician" });
      if (io) {
        io.to(`technician_${technicianId}`).emit("payment_received", {
          bookingId: payment.bookingId,
          amount: payment.totalAmount,
          status: "success",
        });
      }
    }
  } catch (err) {
    console.error("notifyPaymentSucceeded error:", err.message);
  }
};

/* =====================================================
   1️⃣ CREATE PAYMENT ORDER  (Phase 1 — Collection)
   Commission is computed SERVER-SIDE here — never trusted
   from the client, never recomputed after payout.
===================================================== */

/**
 * Build customer-safe breakdown objects keeping `priceBreakdown`, `split`, and
 * order `amount` strictly aligned when reward coin discounts are applied.
 * TODO(accounting): reward discount lowers totalAmountPaise as platform-funded
 * tender without recomputing baseAmountPaise / gstAmountPaise; confirm rule with accountant.
 */
export const buildAlignedPaymentBreakdowns = ({
  snapshot,
  payment,
  snapshotTotalPaise,
  payablePaise,
}) => {
  const baseBreakdown = buildPriceBreakdownFromSnapshot(snapshot, { variant: "customer" });
  const grossTotalAmountPaise = toPaise(payment?.grossTotalAmountPaise || snapshotTotalPaise);
  const rewardDiscountPaise = toPaise(payment?.rewardDiscountPaise);
  const netPayablePaise = toPaise(payablePaise);
  const catalogDiscountPaise = toPaise(baseBreakdown.discountAmountPaise);

  const priceBreakdown = {
    ...baseBreakdown,
    catalogDiscountPaise,
    rewardDiscountPaise,
    grossTotalAmountPaise,
    totalAmountPaise: netPayablePaise,
  };

  const split = {
    ...priceBreakdown,
    serviceAmountPaise: toPaise(snapshot?.baseAmountPaise),
    calculationVersion: snapshot?.calculationVersion ?? 1,
  };

  return { priceBreakdown, split };
};

const completeZeroAmountPayment = async ({
  res,
  booking,
  bookingId,
  itemType,
  existingPayment,
  snapshot,
  snapshotTotalPaise,
  reason = "Zero-amount booking — no payment required",
}) => {
  let payment = existingPayment;
  if (!payment) {
    payment = await createPaymentFromSnapshot({
      bookingId,
      itemType,
      snapshot,
      snapshotTotalPaise,
    });
  } else if (payment.status !== "success") {
    payment.providerOrderId = null;
    payment.providerPaymentId = null;
    await payment.save();
  }

  await markPaymentSucceeded(payment._id, {
    source: "free",
    reason,
  });

  const refreshedPayment = await Payment.findById(payment._id).lean();
  const finalPayment = refreshedPayment || payment;

  booking.paymentProvider = "free";
  booking.paymentId = payment._id;
  booking.paymentStatus = "paid";
  booking.paidAmount = 0;
  booking.paidAmountPaise = 0;
  booking.paymentOrderId = null;
  await booking.save();

  const { priceBreakdown, split } = buildAlignedPaymentBreakdowns({
    snapshot,
    payment: finalPayment,
    snapshotTotalPaise,
    payablePaise: 0,
  });

  return ok(res, 200, "Free booking — no payment required", {
    free: true,
    amount: 0,
    amountInRupees: 0,
    paymentId: payment._id,
    status: "success",
    reward: {
      coinsRedeemed: finalPayment.rewardCoinsRedeemed || 0,
      discountPaise: finalPayment.rewardDiscountPaise || 0,
      redemptionId: finalPayment.rewardRedemptionId || null,
    },
    priceBreakdown,
    split,
  });
};

export const createPaymentOrder = async (req, res) => {
  try {
    const isPrivileged = isPrivilegedRole(req.user?.role);
    if (req.user?.role !== "Customer" && !isPrivileged) {
      return fail(res, 403, "Customer/Admin access only");
    }

    if (!req.user?.userId && !isPrivileged) {
      return fail(res, 401, "Unauthorized");
    }

    const { bookingId } = req.body;
    const requestedRedeemCoins = Math.max(0, Math.floor(Number(req.body?.redeemCoins) || 0));
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "Valid bookingId required");
    }

    let booking = await ServiceBooking.findById(bookingId);
    let itemType = "service";

    if (!booking) {
      booking = await ProductBooking.findById(bookingId);
      itemType = "product";
    }

    if (!booking) {
      return fail(res, 404, "Booking not found. Accept the product quotation to create a booking before paying.", {
        code: "PRODUCT_BOOKING_REQUIRED",
      });
    }

    if (!isPrivileged) {
      const custId = booking.customerId || booking.userId;
      if (!custId) {
        return fail(res, 500, "Booking missing customerId");
      }
      if (String(custId) !== String(req.user.userId)) {
        return fail(res, 403, "Access denied");
      }
    }

    // Already-paid guard — money already captured for this booking
    const existingPayment = await Payment.findOne({ bookingId: booking._id });
    if (
      booking.paymentStatus === "paid" ||
      (existingPayment && existingPayment.status === "success")
    ) {
      return fail(res, 409, "Booking already paid", {
        paymentId: existingPayment?._id,
        orderId: existingPayment?.providerOrderId || null,
      });
    }

    // Never re-issue a provider order while ambiguity is unresolved. The
    // manual-review record carries provider evidence that must not be cleared.
    if (existingPayment && existingPayment.status === "manual_review") {
      return fail(res, 409, "Payment is in manual review — resolve via the manual-review resolution endpoint", {
        code: "UNDER_REVIEW",
        paymentId: existingPayment._id,
        status: "manual_review",
      });
    }

    // Service payment opens when the technician requests completion
    // verification (completionOtpRequestedAt) and must be settled before the
    // OTP can be verified. Product payment is allowed only while active.
    if (itemType === "service") {
      if (!isServicePaymentEligible(booking)) {
        return fail(
          res,
          400,
          "Payment is not due yet — the technician must request completion verification first",
          { code: "PAYMENT_NOT_DUE", bookingStatus: normalizeBookingStatus(booking.status) }
        );
      }
    } else if (itemType === "product" && booking.status !== "active") {
      return fail(res, 400, `Payment is not available for a ${booking.status} product booking`, {
        code: "PRODUCT_BOOKING_NOT_PAYABLE",
      });
    }

    let payableAmount;
    let snapshot = booking.financialSnapshot;

    if (
      !snapshot ||
      snapshot.totalAmountPaise == null ||
      snapshot.calculationVersion == null ||
      toPaise(snapshot.totalAmountPaise) < 0
    ) {
      // Auto-reconstruct financial snapshot on the fly if valid amount exists on booking/quotation
      const rupees = toMoney(
        booking.totalAmount ??
        booking.amount ??
        booking.finalAmount ??
        booking.pricing?.totalAmount ??
        (booking.totalAmountPaise ? booking.totalAmountPaise / 100 : null) ??
        (booking.amountPaise ? booking.amountPaise / 100 : null)
      );

      if (rupees != null && rupees >= 0) {
        const totalPaise = toPaise(rupees * 100);
        const tipPaise = Math.max(toPaise((booking.tipAmount || 0) * 100), 0);
        const basePaise = toPaise(booking.baseAmount != null ? booking.baseAmount * 100 : Math.max(totalPaise - tipPaise, 0));
        const gstPaise = Math.max(totalPaise - tipPaise - basePaise, 0);

        snapshot = {
          baseAmountPaise: basePaise,
          tipAmountPaise: tipPaise,
          gstPercentage: booking.gstPercentage ?? 5,
          gstAmountPaise: gstPaise,
          commissionPercentage: 0,
          commissionAmountPaise: 0,
          technicianAmountPaise: basePaise + tipPaise,
          totalAmountPaise: totalPaise,
          calculationVersion: 1,
          computedAt: new Date(),
          isFree: totalPaise === 0
        };

        booking.financialSnapshot = snapshot;
        if (booking.amountPaise == null) booking.amountPaise = totalPaise;
        await booking.save().catch(() => {});
      } else {
        return fail(
          res,
          409,
          "Booking has no valid financial snapshot. Re-book or run the snapshot backfill migration.",
          { bookingId }
        );
      }
    }

    // 💝 The customer may set the tip right up to payment. It goes 100% to the
    // technician, so only the tip, total and technician amounts move.
    const tip = coerceTipAmountPaise(req.body || {});
    if (!tip.ok) return fail(res, 400, tip.error, { code: "INVALID_TIP" });
    const currentTipPaise = toPaise(snapshot.tipAmountPaise);
    if (itemType === "service" && tip.provided && tip.tipAmountPaise !== currentTipPaise) {
      if (existingPayment?.providerPaymentId || existingPayment?.capturedAmountPaise != null) {
        return fail(res, 409, "Payment is already in progress, the tip cannot change", { code: "TIP_LOCKED" });
      }
      const delta = tip.tipAmountPaise - currentTipPaise;
      const money = {
        "financialSnapshot.tipAmountPaise": tip.tipAmountPaise,
        "financialSnapshot.totalAmountPaise": toPaise(snapshot.totalAmountPaise) + delta,
        "financialSnapshot.technicianAmountPaise": toPaise(snapshot.technicianAmountPaise) + delta,
        tipAmount: tip.tipAmountPaise / 100,
        technicianAmount: (toPaise(snapshot.technicianAmountPaise) + delta) / 100,
      };
      // Only the exclusive-GST model fills this in.
      if (toPaise(snapshot.technicianNetPocketPaise) > 0) {
        money["financialSnapshot.technicianNetPocketPaise"] = toPaise(snapshot.technicianNetPocketPaise) + delta;
      }
      booking = await ServiceBooking.findOneAndUpdate(
        {
          _id: booking._id,
          paymentStatus: { $ne: "paid" },
          "financialSnapshot.totalAmountPaise": snapshot.totalAmountPaise,
          "financialSnapshot.tipAmountPaise": currentTipPaise || { $in: [0, null] },
        },
        { $set: money },
        { returnDocument: "after" }
      );
      if (!booking) {
        return fail(res, 409, "The bill changed, please try again", { code: "TIP_CONFLICT" });
      }
      snapshot = booking.financialSnapshot;
    }

    const snapshotTotalPaise = toPaise(snapshot.totalAmountPaise);

    // ── FREE BOOKING — snapshot total is ₹0: no provider money movement. ──
    if (snapshotTotalPaise === 0) {
      return await completeZeroAmountPayment({
        res,
        booking,
        bookingId,
        itemType,
        existingPayment,
        snapshot,
        snapshotTotalPaise,
        reason: "Zero-amount booking — no payment required",
      });
    }

    if (snapshotTotalPaise < 100) {
      return fail(res, 400, `Minimum payment amount is ₹1 (booking total is ₹${(snapshotTotalPaise / 100).toFixed(2)})`, {
        bookingId,
        snapshotTotalPaise,
      });
    }

    // ── Copy the booking snapshot into Payment. NEVER recompute commission. ──
    let payment = existingPayment;
    if (!payment) {
      payment = await createPaymentFromSnapshot({
        bookingId,
        itemType,
        snapshot,
        snapshotTotalPaise,
      });
    } else if (payment.status !== "success") {
      // 🔒 SNAPSHOT GUARD (Section 5): the Payment must equal the Booking.
      const mismatches = [];
      const paymentGrossPaise = toPaise(
        payment.grossTotalAmountPaise ||
        (toPaise(payment.totalAmountPaise) + toPaise(payment.rewardDiscountPaise))
      );
      if (paymentGrossPaise !== snapshotTotalPaise) mismatches.push("totalAmountPaise");
      if (toPaise(payment.commissionAmountPaise) !== toPaise(snapshot.commissionAmountPaise)) mismatches.push("commissionAmountPaise");
      if (toPaise(payment.technicianAmountPaise) !== toPaise(snapshot.technicianAmountPaise)) mismatches.push("technicianAmountPaise");

      if (mismatches.length > 0) {
        // Has money already moved for this payment? providerPaymentId is only
        // written by the verified capture path and capturedAmountPaise only at
        // success — so a payment without both has never captured a rupee.
        const moneyMoved = Boolean(payment.providerPaymentId) || payment.capturedAmountPaise != null || payment.status === "refunded";

        if (moneyMoved) {
          await writeAuditLog({
            action: "PAYMENT_SNAPSHOT_MISMATCH",
            targetType: "Payment",
            targetId: payment._id,
            before: {
              totalAmountPaise: payment.totalAmountPaise,
              commissionAmountPaise: payment.commissionAmountPaise,
              technicianAmountPaise: payment.technicianAmountPaise,
            },
            after: {
              totalAmountPaise: snapshotTotalPaise,
              commissionAmountPaise: toPaise(snapshot.commissionAmountPaise),
              technicianAmountPaise: toPaise(snapshot.technicianAmountPaise),
            },
            metadata: { bookingId, fields: mismatches },
            reason: "Financial snapshot drift between booking and payment — manual reconciliation required",
          });
          payment.status = "manual_review";
          payment.failureReason = `Snapshot mismatch on: ${mismatches.join(", ")}`;
          await payment.save();
          return fail(res, 409, "Financial snapshot drift — payment flagged for manual review", {
            paymentId: payment._id,
            mismatches,
          });
        }

        // Nothing was captured yet — the booking snapshot is the source of
        // truth, so resync the draft Payment to it and re-issue a fresh order.
        await writeAuditLog({
          action: "PAYMENT_SNAPSHOT_RESYNC",
          targetType: "Payment",
          targetId: payment._id,
          before: {
            totalAmountPaise: payment.totalAmountPaise,
            commissionAmountPaise: payment.commissionAmountPaise,
            technicianAmountPaise: payment.technicianAmountPaise,
          },
          after: {
            totalAmountPaise: snapshotTotalPaise,
            commissionAmountPaise: toPaise(snapshot.commissionAmountPaise),
            technicianAmountPaise: toPaise(snapshot.technicianAmountPaise),
          },
          metadata: { bookingId, fields: mismatches },
          reason: "Pre-capture payment resynced to current booking snapshot",
        });

        if (payment.rewardRedemptionId || (payment.rewardDiscountPaise || 0) > 0) {
          await releaseRedemptionForPayment({
            paymentId: payment._id,
            reason: "snapshot_resync",
          });
        }

        payment.baseAmountPaise = toPaise(snapshot.baseAmountPaise);
        payment.grossTotalAmountPaise = snapshotTotalPaise;
        payment.totalAmountPaise = snapshotTotalPaise;
        payment.rewardDiscountPaise = 0;
        payment.rewardCoinsRedeemed = 0;
        payment.rewardRedemptionId = null;
        payment.commissionPercentage = snapshot.commissionPercentage ?? 0;
        payment.commissionAmountPaise = toPaise(snapshot.commissionAmountPaise);
        payment.commissionGstPercentage = snapshot.commissionGstPercentage ?? 0;
        payment.commissionGstAmountPaise = toPaise(snapshot.commissionGstAmountPaise);
        payment.technicianAmountPaise = toPaise(snapshot.technicianAmountPaise);
        payment.gstAmountPaise = toPaise(snapshot.gstAmountPaise);
        payment.gstIncluded = snapshot.gstIncluded !== false;
        payment.gstMode = snapshot.gstMode ?? "inclusive_v3";
        payment.tcsPercentage = snapshot.tcsPercentage ?? 0;
        payment.tcsEnabled = snapshot.tcsEnabled === true;
        payment.tcsAmountPaise = toPaise(snapshot.tcsAmountPaise);
        payment.technicianGstLiabilityPaise = toPaise(snapshot.technicianGstLiabilityPaise);
        payment.technicianNetPocketPaise = toPaise(snapshot.technicianNetPocketPaise);
        payment.platformNetRevenuePaise = toPaise(snapshot.platformNetRevenuePaise);
        payment.tipAmountPaise = toPaise(snapshot.tipAmountPaise);
        payment.commissionRuleSource = snapshot.commissionRuleSource ?? null;
        payment.commissionRuleId = snapshot.commissionRuleId ?? null;
        payment.calculationVersion = snapshot.calculationVersion ?? 1;
        // Legacy rupee mirrors
        payment.serviceAmount = toPaise(snapshot.baseAmountPaise) / 100;
        payment.baseAmount = toPaise(snapshot.baseAmountPaise) / 100;
        payment.gstPercentage = snapshot.gstPercentage ?? 0;
        payment.gstAmount = toPaise(snapshot.gstAmountPaise) / 100;
        payment.tipAmount = toPaise(snapshot.tipAmountPaise) / 100;
        payment.totalAmount = snapshotTotalPaise / 100;
        payment.commissionAmount = toPaise(snapshot.commissionAmountPaise) / 100;
        payment.technicianAmount = toPaise(snapshot.technicianAmountPaise) / 100;

        payment.providerOrderId = null;
        payment.providerPaymentId = null;
        payment.status = "pending";
        payment.failureReason = null;
        await payment.save();
      } else {
        // Safe to re-issue a fresh provider order id for this unchanged amount.
        payment.providerOrderId = null;
        payment.providerPaymentId = null;
        await payment.save();
      }
    }

    if (itemType !== "service" && requestedRedeemCoins > 0) {
      return fail(res, 400, "Reward redemption is available for service bookings only");
    }

    // 🪙 Payment-time redemption: reserve coins + net the payable amount.
    // Commission/technician snapshot fields are deliberately untouched — the
    // discount is platform-funded and only reduces the customer's payable.
    if (itemType === "service") {
      const rewardResult = await applyPaymentRewardDiscount({
        paymentId: payment._id,
        requestedCoins: requestedRedeemCoins,
      });
      payment = rewardResult.payment;
    }

    const payablePaise = toPaise(payment.totalAmountPaise);
    if (payablePaise === 0) {
      return await completeZeroAmountPayment({
        res,
        booking,
        bookingId,
        itemType,
        existingPayment: payment,
        snapshot,
        snapshotTotalPaise,
        reason: "Zero-amount payable after reward redemption — no payment required",
      });
    }

    if (payablePaise > 0 && payablePaise < 100) {
      return fail(res, 400, "Payable amount must be zero or at least ₹1 after rewards", {
        payablePaise,
        grossTotalPaise: toPaise(payment.grossTotalAmountPaise || snapshotTotalPaise),
      });
    }

    // Staging test mode: settle now, as if Razorpay had captured it. `free`
    // tells the apps to skip the Razorpay screen.
    if (dummyPaymentsActive(req)) {
      const result = await markPaymentSucceeded(payment._id, {
        providerPaymentId: `${DUMMY_PAYMENT_PREFIX}${payment._id}`,
        providerAmountPaise: payablePaise,
        source: "dummy",
        reason: "Dummy payment (DUMMY_PAYMENTS_UNTIL) - no money moved",
      });
      if (result.manualReview || result.amountMismatch) {
        return fail(res, 409, "Dummy payment needs manual review", { paymentId: payment._id });
      }
      if (!result.alreadyProcessed) await notifyPaymentSucceeded(req, payment);
      const { priceBreakdown, split } = buildAlignedPaymentBreakdowns({
        snapshot,
        payment,
        snapshotTotalPaise,
        payablePaise,
      });
      return ok(res, 200, "Test payment successful - no money was charged", {
        free: true,
        dummy: true,
        status: "success",
        tipAmountPaise: toPaise(snapshot.tipAmountPaise),
        amount: payablePaise,
        amountInRupees: payablePaise / 100,
        paymentId: payment._id,
        reward: {
          coinsRedeemed: payment.rewardCoinsRedeemed || 0,
          discountPaise: payment.rewardDiscountPaise || 0,
          redemptionId: payment.rewardRedemptionId || null,
        },
        priceBreakdown,
        split,
      });
    }

    booking.paymentProvider = "razorpay";
    booking.paymentId = payment._id;

    if (!payment.providerOrderId) {
      const order = await createRazorpayOrder({
        amountInPaisa: payablePaise,
        currency: "INR",
        receipt: `booking_${bookingId}`,
        notes: {
          bookingId: bookingId?.toString(),
          customerId: booking?.customerId?.toString(),
          itemType,
          paymentId: payment._id?.toString(),
        },
      });

      payment.providerOrderId = order.id;
      await payment.save();

      booking.paymentOrderId = order.id;
    }

    await booking.save();
    console.log(`[Payment] Razorpay order created for booking ${bookingId}: orderId=${payment.providerOrderId}, amountPaise=${payablePaise}`);

    const { priceBreakdown, split } = buildAlignedPaymentBreakdowns({
      snapshot,
      payment,
      snapshotTotalPaise,
      payablePaise,
    });

    // Amount is returned in PAISE (as Razorpay Checkout SDK expects).
    return ok(res, 201, "Payment order created", {
      keyId: (process.env.RAZORPAY_KEY_ID || "").trim(),
      key: (process.env.RAZORPAY_KEY_ID || "").trim(),
      orderId: payment.providerOrderId,
      razorpayOrderId: payment.providerOrderId,
      id: payment.providerOrderId,
      amount: payablePaise,
      amountInRupees: payablePaise / 100,
      tipAmountPaise: toPaise(snapshot.tipAmountPaise),
      currency: payment.currency || "INR",
      paymentId: payment._id,
      reward: {
        coinsRedeemed: payment.rewardCoinsRedeemed || 0,
        discountPaise: payment.rewardDiscountPaise || 0,
        redemptionId: payment.rewardRedemptionId || null,
      },
      // Customer-safe breakdown — commission and technician amounts are
      // deliberately omitted. `priceBreakdown`, `split`, and top-level `amount`
      // all agree on net `totalAmountPaise` after reward discounts.
      priceBreakdown,
      split,
    });
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message, err.details);
  }
};

/* =====================================================
   2️⃣ VERIFY PAYMENT  (fast path — NOT authoritative)
   Webhook is the source of truth; this is a convenience
   that gives the customer instant feedback. Idempotent.
===================================================== */

export const verifyPayment = async (req, res) => {
  try {
    const isPrivileged = isPrivilegedRole(req.user?.role);
    if (req.user?.role !== "Customer" && !isPrivileged) {
      return fail(res, 403, "Customer/Admin access only");
    }

    const {
      bookingId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (
      !bookingId ||
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature
    ) {
      return fail(res, 400, "Missing payment details");
    }

    // I2: the Razorpay order id is the only key. It is server-created and is
    // covered by the HMAC signature, so a payment whose stored order id is
    // missing or different can never be settled through this endpoint.
    const payment = await Payment.findOne({ providerOrderId: razorpay_order_id }).lean();

    if (!payment) return fail(res, 404, "Payment not found");

    if (!payment.providerOrderId || payment.providerOrderId !== razorpay_order_id) {
      return fail(res, 400, "Order mismatch");
    }

    // Ownership check — customers may only verify their own booking
    if (!isPrivileged) {
      let owned = false;
      if (payment.itemType === "product") {
        const pb = await ProductBooking.findById(payment.bookingId)
          .select("customerId")
          .lean();
        owned = pb && String(pb.customerId) === String(req.user.userId);
        if (!owned) {
          const q = await Quotation.findById(payment.bookingId)
            .select("customerId")
            .lean();
          owned = q && String(q.customerId) === String(req.user.userId);
        }
      } else if (payment.itemType === "quotation") {
        const q = await Quotation.findById(payment.bookingId)
          .select("customerId")
          .lean();
        owned = q && String(q.customerId) === String(req.user.userId);
        if (!owned) {
          const pb = await ProductBooking.findOne({ quotationId: payment.bookingId })
            .select("customerId")
            .lean();
          owned = pb && String(pb.customerId) === String(req.user.userId);
        }
      } else {
        const sb = await ServiceBooking.findById(payment.bookingId)
          .select("customerId")
          .lean();
        owned = sb && String(sb.customerId) === String(req.user.userId);
      }
      if (!owned) return fail(res, 403, "Access denied");
    }

    // HMAC signature verification (server-side, never client-asserted)
    if (
      !verifyRazorpaySignature({
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        signature: razorpay_signature,
      })
    ) {
      // H8: never clear manual_review via the generic failed path — a bad
    // signature on an ambiguous payment must preserve review state.
    try {
      await markPaymentFailed(payment._id, {
        failureReason: "Invalid signature",
        source: "verify",
      });
    } catch (sigErr) {
      if (sigErr?.code === "MANUAL_REVIEW_RESOLUTION_REQUIRED") {
        return fail(res, 409, "Payment is in manual review — resolve via the manual-review resolution endpoint", { status: "manual_review" });
      }
      throw sigErr;
    }
      return fail(res, 400, "Verification failed", { status: "failed" });
    }

    // I3: the signature proves the ids, not the amount. Read the captured
    // amount from Razorpay; if that read fails or the payment is not yet
    // captured, leave settlement to the webhook / reconciliation cron.
    let providerPayment = null;
    try {
      providerPayment = await fetchRazorpayPayment(razorpay_payment_id);
    } catch (fetchErr) {
      console.error("[Verify] Razorpay payment fetch failed:", fetchErr.message);
      return ok(res, 202, "Payment received — confirmation pending", { status: "pending", bookingId });
    }
    if (providerPayment?.order_id !== razorpay_order_id) {
      return fail(res, 400, "Order mismatch");
    }
    if (providerPayment?.status !== "captured") {
      return ok(res, 202, "Payment not captured yet — confirmation pending", { status: "pending", bookingId });
    }

    const result = await markPaymentSucceeded(payment._id, {
      providerPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      providerAmountPaise: toMoney(providerPayment.amount),
      source: "verify",
    });

    if (result.alreadyProcessed) {
      return ok(res, 200, "Payment already verified", {
        status: "success",
        bookingId,
        paidAmount: payment.totalAmount,
      });
    }

    if (result.manualReview) {
      return ok(res, 200, "Payment captured — reward reservation requires manual review", {
        status: "manual_review",
        bookingId,
        paymentId: payment._id,
      });
    }

    await notifyPaymentSucceeded(req, payment);

    // Fetch technician wallet balance after settlement
    let technicianWalletBalance = null;
    if (payment.itemType === "service") {
      const booking = await ServiceBooking.findById(bookingId)
        .select("technicianId")
        .lean();
      if (booking?.technicianId) {
        const TechnicianProfile = (await import("../Schemas/TechnicianProfile.js")).default;
        const techProfile = await TechnicianProfile.findById(booking.technicianId)
          .select("walletBalance")
          .lean();
        technicianWalletBalance = techProfile?.walletBalance || 0;
      }
    }

    return ok(res, 200, "Payment verified successfully", {
      status: "success",
      bookingId,
      paidAmount: payment.totalAmount,
      technicianWalletBalance,
    });
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

/* =====================================================
   3️⃣ RAZORPAY WEBHOOK  (AUTHORITATIVE)
   Signature verified over rawBody, deduped by eventId,
   and drives the actual state transition. Whatever of
   /verify vs webhook arrives first wins — the other is
   an idempotent no-op.
===================================================== */

export const razorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (!verifyWebhookSignature(req.rawBody, signature)) {
      return fail(res, 400, "Invalid webhook signature");
    }

    const event = req.body;

    // I4: Razorpay identifies an event by the x-razorpay-event-id header (the
    // body has no top-level id). Without it every event shared eventId=null and
    // the unique index dropped all webhooks after the first as duplicates.
    const eventId =
      req.headers["x-razorpay-event-id"] ||
      event?.id ||
      crypto.createHash("sha256").update(req.rawBody || JSON.stringify(event)).digest("hex");

    // I1: dedupe only events whose state change already committed. A row
    // without appliedAt is a failed attempt: re-process it (every transition
    // below is idempotent) and answer 5xx on failure so Razorpay retries.
    let eventRecord;
    try {
      eventRecord = await PaymentEvent.create({
        provider: "razorpay",
        eventId,
        eventType: event.event,
        payload: event,
      });
    } catch (e) {
      if (e?.code !== 11000) throw e;
      eventRecord = await PaymentEvent.findOne({ eventId });
      if (!eventRecord || eventRecord.appliedAt || String(eventRecord.eventType || "").endsWith(":applied")) {
        return ok(res, 200, "Already processed");
      }
    }

    const done = async (message) => {
      eventRecord.appliedAt = new Date();
      eventRecord.lastError = null;
      await eventRecord.save();
      return ok(res, 200, message);
    };

    try {
      return await handleWebhookEvent(req, res, event, done);
    } catch (procErr) {
      await PaymentEvent.updateOne(
        { _id: eventRecord._id },
        { $set: { lastError: String(procErr?.message || procErr).slice(0, 500) } }
      ).catch(() => {});
      throw procErr;
    }
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

/** Applies one deduped webhook event. Every success path ends with done(). */
const handleWebhookEvent = async (req, res, event, done) => {
  // P4 — correct Razorpay nested-entity extraction. For payment.* events the
  // entity lives at event.payload.payment.entity; for order.* at
  // event.payload.order.entity; refund.* at event.payload.refund.entity.
  const entity =
    event.payload?.payment?.entity ||
    event.payload?.refund?.entity ||
    event.payload?.order?.entity ||
    event.payload?.entity ||
    {};

  // Refund lifecycle events are routed to the refund engine (idempotent).
  // I1: errors propagate (5xx) so Razorpay retries instead of losing the event.
  if (event.event === "refund.processed" || event.event === "refund.failed") {
    await handleRefundWebhook(event.event, event.payload);
    return done("Refund webhook received");
  }

  // payment.* events carry payment.order_id; order.* events carry the order
  // id on the ORDER entity (order.paid also includes a payment entity, which
  // `entity` above prefers, so read the order entity explicitly).
  let orderId = null;
  let providerPaymentId = null;

  if (event.event === "payment.captured" || event.event === "payment.failed") {
    orderId = entity?.order_id || null;
    providerPaymentId = entity?.id || null;
  } else if (event.event === "order.paid" || event.event === "order.pending") {
    orderId = event.payload?.order?.entity?.id || entity?.order_id || null;
    providerPaymentId = event.payload?.payment?.entity?.id || null;
  }

  if (!orderId) {
    // Nothing actionable without an order reference
    return done("Webhook received");
  }

  const payment = await Payment.findOne({ providerOrderId: orderId }).lean();

  if (event.event === "payment.captured" || event.event === "order.paid") {
    if (!payment) return done("Payment not found for order");

    // 🔒 Amount guard — never book a partial/mismatched capture as success.
    // Amounts are in PAISE; markPaymentSucceeded compares against
    // Payment.totalAmountPaise and flags manual_review on mismatch.
    const providerAmount =
      event.event === "order.paid"
        ? event.payload?.order?.entity?.amount_paid ?? event.payload?.payment?.entity?.amount
        : entity?.amount;
    const transition = await markPaymentSucceeded(payment._id, {
      providerPaymentId,
      providerAmountPaise: toMoney(providerAmount),
      source: "webhook",
    });
    if (transition.amountMismatch) {
      return done("Amount mismatch — manual review required");
    }
    if (transition.manualReview) {
      return done("Payment captured — reward reservation requires manual review");
    }
    if (!transition.alreadyProcessed) {
      // State is committed; a notification failure must not trigger a retry.
      await notifyPaymentSucceeded(req, payment).catch((e) =>
        console.error("[Webhook] notify failed:", e.message)
      );
    }
    return done("Payment captured and settled");
  }

  if (event.event === "payment.failed") {
    if (!payment) return done("Payment not found for order");

    // H8: a provider failure notice must not clear manual_review ambiguity.
    // Preserve review state and let an admin resolve with evidence.
    if (payment.status === "manual_review") {
      return done("Manual review preserved — resolve via resolve-review");
    }
    try {
      await markPaymentFailed(payment._id, {
        failureReason: entity?.error_description || entity?.error?.description || "Razorpay reported failure",
        source: "webhook",
      });
    } catch (whErr) {
      if (whErr?.code === "MANUAL_REVIEW_RESOLUTION_REQUIRED") {
        return done("Manual review preserved — resolve via resolve-review");
      }
      throw whErr;
    }
    return done("Payment failed recorded");
  }

  // order.pending / checkout events — informational only.
  return done("Webhook received");
};

/* =====================================================
   4️⃣ MANUAL STATUS UPDATE  (Admin/Owner, audited)
   The ONLY endpoint that can mutate payment state by
   hand. Requires a reason; writes before/after to AuditLog.
===================================================== */

export const updatePaymentStatus = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;

    const { id } = req.params;
    const { status, failureReason, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return fail(res, 400, "Invalid payment ID");
    }

    if (!["pending", "success", "failed"].includes(status)) {
      return fail(res, 400, "Invalid status");
    }

    if (!reason || !String(reason).trim()) {
      return fail(res, 400, "A reason is required for manual status changes");
    }

    const payment = await Payment.findById(id);
    if (!payment) return fail(res, 404, "Payment not found");

    // H8: manual_review payments carry unresolved provider ambiguity and must
    // NEVER be cleared through the generic status override (which would mark
    // success without evidence and trigger settlement). They resolve only via
    // PUT /:id/resolve-review with verified provider evidence or confirmed
    // failure, both fully audited.
    if (payment.status === "manual_review") {
      return fail(res, 409, "Payment is in manual review — resolve via the manual-review resolution endpoint", {
        code: "MANUAL_REVIEW_RESOLUTION_REQUIRED",
        paymentId: payment._id,
      });
    }

    const before = payment.toObject();
    const actor = { userId: req.user.userId, role: req.user.role };

    let finalStatus;
    if (status === "success") {
      if (payment.status === "success") {
        return ok(res, 200, "Payment already in requested state", {
          paymentId: payment._id,
          status: payment.status,
          settlementTriggered: false,
        });
      }
      const transition = await markPaymentSucceeded(payment._id, {
        source: "manual",
        actor,
        reason,
      });
      finalStatus = transition.payment?.status || "success";
    } else if (status === "failed") {
      const transition = await markPaymentFailed(payment._id, {
        failureReason: failureReason || "Manual override by admin",
        source: "manual",
        actor,
        reason,
      });
      finalStatus = transition.payment?.status || "failed";
    } else {
      // pending — allow rescue of wrongly-failed payments
      if (payment.status === "failed") {
        payment.status = "pending";
        payment.failureReason = null;
        // 🔄 Reset reconciliation counters so the cron treats this as a
        // fresh order instead of instantly re-marking it failed.
        payment.reconciliationAttempts = 0;
        payment.lastReconciliationAt = null;
        await payment.save();
      }
      finalStatus = payment.status;
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "PAYMENT_STATUS_MANUAL_UPDATE",
      targetType: "Payment",
      targetId: payment._id,
      before: { status: before.status, failureReason: before.failureReason },
      after: { status },
      reason,
    });

    let settlementTriggered = false;
    if (status === "success") {
      const settlement = await settleBookingEarningsIfEligible(payment.bookingId);
      settlementTriggered = settlement.settled;
      await notifyPaymentSucceeded(req, payment);
    }

    return ok(res, 200, "Payment status updated", {
      paymentId: payment._id,
      status: finalStatus,
      settlementTriggered,
    });
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

/* =====================================================
   H8 — MANUAL-REVIEW RESOLUTION (Admin/Owner, audited, evidence-gated)
   The ONLY supported exit from `manual_review`:
     decision "confirm-failed" → failed (reason required, always allowed)
     decision "confirm-success" → success ONLY with matching provider
       evidence (providerPaymentId + providerAmountPaise == booking total)
   Ambiguous captures stay in manual_review. Concurrent resolutions are
   serialized by the atomic status claim (losers get 409).
===================================================== */

export const resolveManualReviewPayment = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;

    const { id } = req.params;
    const { decision, providerPaymentId = null, providerAmountPaise = null, reason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return fail(res, 400, "Invalid payment ID");
    }
    if (!["confirm-success", "confirm-failed"].includes(decision)) {
      return fail(res, 400, "decision must be 'confirm-success' or 'confirm-failed'");
    }
    if (!reason || !String(reason).trim()) {
      return fail(res, 400, "An audit reason is required to resolve manual review");
    }

    const actor = { userId: req.user.userId, role: req.user.role };
    const outcome = await resolveManualReviewPaymentTransition(id, {
      decision,
      providerPaymentId,
      providerAmountPaise,
      actor,
      reason,
    });

    return ok(res, 200, "Manual review resolved", {
      paymentId: outcome.payment._id,
      status: outcome.payment.status,
      settlementTriggered: outcome.payment.status === "success",
    });
  } catch (err) {
    if (res.headersSent) return;
    return fail(
      res,
      err.statusCode || 500,
      err.message,
      err.code ? { code: err.code } : {}
    );
  }
};

/* =====================================================
   5️⃣ GET PAYMENT BY BOOKING  (Customer owns / Admin-Owner)
===================================================== */

export const getPaymentByBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "Valid bookingId required");
    }

    let payment = await Payment.findOne({ bookingId }).lean();

    if (!payment) {
      // Fallback: Resolve bookingId if it's a Quotation ID linking to a ProductBooking or vice versa
      let altBookingId = null;
      const pb = await ProductBooking.findOne({ quotationId: bookingId }).lean();
      if (pb) {
        altBookingId = pb._id;
      } else {
        const q = await Quotation.findById(bookingId).lean();
        if (q) {
          const existingPb = await ProductBooking.findOne({ quotationId: q._id }).lean();
          if (existingPb) altBookingId = existingPb._id;
        }
      }
      if (altBookingId) {
        payment = await Payment.findOne({ bookingId: altBookingId }).lean();
      }
    }

    if (!payment) return fail(res, 404, "Payment not found");

    // Ownership check for customers
    if (req.user?.role === "Customer") {
      let ownerId = null;
      if (payment.itemType === "product") {
        const pb = await ProductBooking.findById(payment.bookingId)
          .select("customerId userId")
          .lean();
        ownerId = pb?.customerId || pb?.userId || null;
        if (!ownerId) {
          const q = await Quotation.findById(payment.bookingId).select("customerId").lean();
          ownerId = q?.customerId || null;
        }
      } else if (payment.itemType === "quotation") {
        const q = await Quotation.findById(payment.bookingId).select("customerId").lean();
        ownerId = q?.customerId || null;
      } else {
        const booking = await ServiceBooking.findById(payment.bookingId)
          .select("customerId")
          .lean();
        ownerId = booking?.customerId || null;
      }
      if (!ownerId || String(ownerId) !== String(req.user.userId)) {
        return fail(res, 403, "Access denied");
      }
    } else if (!isPrivilegedRole(req.user?.role)) {
      return fail(res, 403, "Access denied");
    }

    let catalogDiscountPaise = 0;
    if (payment.itemType === "service") {
      const svcBooking = await ServiceBooking.findById(payment.bookingId)
        .select("financialSnapshot.discountAmountPaise")
        .lean();
      catalogDiscountPaise = toPaise(svcBooking?.financialSnapshot?.discountAmountPaise || 0);
    }
    const rewardDiscountPaise = toPaise(payment.rewardDiscountPaise || 0);
    const grossTotalPaise = toPaise(
      payment.grossTotalAmountPaise || (toPaise(payment.totalAmountPaise) + rewardDiscountPaise)
    );

    const result = {
      paymentId: payment._id,
      status: payment.status,
      providerOrderId: payment.providerOrderId,
      providerPaymentId: payment.providerPaymentId,
      serviceAmount: payment.serviceAmount || payment.baseAmount || 0,
      gstPercentage: payment.gstPercentage || 0,
      gstAmount: payment.gstAmount || 0,
      tipAmount: payment.tipAmount || 0,
      catalogDiscountPaise,
      catalogDiscountAmount: catalogDiscountPaise / 100,
      rewardDiscountPaise,
      rewardDiscountAmount: rewardDiscountPaise / 100,
      rewardCoinsRedeemed: payment.rewardCoinsRedeemed || 0,
      grossTotalAmountPaise: grossTotalPaise,
      grossTotalAmount: grossTotalPaise / 100,
      totalAmount: payment.totalAmount,
      totalAmountPaise: toPaise(payment.totalAmountPaise),
      failureReason: payment.failureReason,
      paidAt: payment.verifiedAt,
    };

    // Customers must not see the platform margin or technician earnings.
    if (req.user?.role !== "Customer") {
      result.commissionAmount = payment.commissionAmount;
      result.technicianAmount = payment.technicianAmount;
      result.commissionRuleSource = payment.commissionRuleSource;
    }

    return ok(res, 200, "Payment fetched", result);
  } catch (err) {
    return fail(res, err.statusCode || 500, err.message);
  }
};

/* =====================================================
   6️⃣ RETRY SETTLEMENT  (Admin/Owner, audited)
===================================================== */

export const retryPaymentSettlement = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;

    const { bookingId } = req.body;
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "Valid bookingId is required", {});
    }

    const { settled, reason } = await settleBookingEarningsIfEligible(bookingId);

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "SETTLEMENT_MANUAL_RETRY",
      targetType: "ServiceBooking",
      targetId: bookingId,
      after: { settled, reason },
      reason: req.body.reason || null,
    });

    if (settled) {
      return ok(res, 200, "Settlement successful", { reason });
    }
    return fail(res, 400, "Settlement not applicable or failed", { reason });
  } catch (error) {
    return fail(res, 500, error.message, { error: error?.message });
  }
};

/* =====================================================
   7️⃣ RECORD ADMIN OFFLINE PAYMENT  (Admin/Owner)
   Product bookings only. Admin offline recording always settles the full
   remaining balance; partial product payments are not supported.
===================================================== */

export const recordAdminOfflinePayment = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;

    const bookingId = req.params.bookingId || req.body.bookingId;
    const {
      paymentMode = "cash",
      transactionReference = null,
      notes = "",
      note = "",
      amount = null,
      receivedAt = null,
    } = req.body;

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "Valid bookingId is required");
    }

    const modeLower = normalizeOfflinePaymentMode(paymentMode);
    if (!modeLower) {
      return fail(res, 400, `Invalid paymentMode. Must be one of: ${OFFLINE_PAYMENT_MODES.join(", ")}`);
    }

    const resolvedNotes = String(notes || note || "").trim();
    const booking = await ProductBooking.findById(bookingId);

    if (!booking) {
      const serviceBooking = await ServiceBooking.findById(bookingId).select("_id").lean();
      if (serviceBooking) {
        return fail(res, 400, "Admin offline payments are available for product bookings only", {
          code: "PRODUCT_PAYMENT_ONLY",
        });
      }
      return fail(res, 404, "Booking not found. Accept the product quotation to create a booking before recording payment.", {
        code: "PRODUCT_BOOKING_REQUIRED",
      });
    }

    if (booking.status !== "active") {
      return fail(res, 400, `Payment is not available for a ${booking.status} product booking`, {
        code: "PRODUCT_BOOKING_NOT_PAYABLE",
      });
    }

    const existingPayment = await Payment.findOne({ bookingId: booking._id });
    if (
      booking.paymentStatus === "paid" ||
      (existingPayment && existingPayment.status === "success")
    ) {
      return fail(res, 409, "Booking is already marked as paid", {
        bookingId: booking._id,
        paymentStatus: booking.paymentStatus,
        paymentId: existingPayment?._id,
      });
    }

    // Resolve the authoritative full balance from the booking snapshot. The
    // explicit `amount` is in rupees and may only confirm that full balance.
    let expectedPaise = toPaise(booking.financialSnapshot?.totalAmountPaise);
    if (expectedPaise <= 0) {
      const rupees = toMoney(
        booking.totalAmount ??
        booking.amount ??
        booking.finalAmount ??
        booking.pricing?.totalAmount ??
        (booking.amountPaise ? booking.amountPaise / 100 : null)
      );
      if (rupees && rupees > 0) {
        if (rupees > MAX_OFFLINE_AMOUNT_RUPEES) {
          return fail(res, 400, `Invalid booking amount: exceeds maximum of ₹${MAX_OFFLINE_AMOUNT_RUPEES}`);
        }
        expectedPaise = rupeesToPaise(rupees);
      }
    }

    const alreadyPaidPaise = Math.max(0, Math.round(Number(booking.paidAmountPaise || 0)));
    expectedPaise = Math.max(0, expectedPaise - alreadyPaidPaise);

    if (expectedPaise <= 0) {
      return fail(res, 400, "Booking has no valid payable amount");
    }

    if (amount != null && !(typeof amount === "string" && amount.trim() === "")) {
      let requestedPaise = 0;
      try {
        requestedPaise = parseOfflineRupees(amount);
      } catch (e) {
        return fail(res, e.statusCode || 400, e.message);
      }
      if (requestedPaise !== expectedPaise) {
        return fail(res, 400, "Product payments must settle the full remaining balance", {
          code: "PRODUCT_FULL_PAYMENT_REQUIRED",
          amountPaise: expectedPaise,
          amount: expectedPaise / 100,
        });
      }
    }

    const targetPaise = expectedPaise;
    let snapshot = booking.financialSnapshot;
    if (!snapshot || !snapshot.totalAmountPaise) {
      snapshot = {
        baseAmountPaise: targetPaise,
        tipAmountPaise: 0,
        gstPercentage: booking.gstPercentage ?? 0,
        gstAmountPaise: 0,
        commissionPercentage: 0,
        commissionAmountPaise: 0,
        technicianAmountPaise: targetPaise,
        totalAmountPaise: targetPaise,
        calculationVersion: 1,
        computedAt: new Date(),
        isFree: false,
      };
      booking.financialSnapshot = snapshot;
      if (booking.amountPaise == null) booking.amountPaise = targetPaise;
      await booking.save().catch(() => {});
    }

    const refId = transactionReference && String(transactionReference).trim()
      ? String(transactionReference).trim()
      : `OFFLINE_${modeLower.toUpperCase()}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    let payment = existingPayment;
    if (!payment) {
      payment = await Payment.create({
        bookingId: booking._id,
        itemType: "product",
        provider: "offline",
        mode: modeLower,
        currency: "INR",
        idempotencyKey: `offline-payment:${booking._id}`,
        baseAmountPaise: snapshot.baseAmountPaise ?? targetPaise,
        totalAmountPaise: targetPaise,
        commissionPercentage: snapshot.commissionPercentage ?? 0,
        commissionAmountPaise: snapshot.commissionAmountPaise ?? 0,
        commissionGstPercentage: snapshot.commissionGstPercentage ?? 0,
        commissionGstAmountPaise: snapshot.commissionGstAmountPaise ?? 0,
        technicianAmountPaise: snapshot.technicianAmountPaise ?? targetPaise,
        gstAmountPaise: snapshot.gstAmountPaise ?? 0,
        gstIncluded: snapshot.gstIncluded !== false,
        gstMode: snapshot.gstMode ?? "inclusive_v3",
        tcsPercentage: snapshot.tcsPercentage ?? 0,
        tcsEnabled: snapshot.tcsEnabled === true,
        tcsAmountPaise: snapshot.tcsAmountPaise ?? 0,
        technicianGstLiabilityPaise: snapshot.technicianGstLiabilityPaise ?? 0,
        technicianNetPocketPaise: snapshot.technicianNetPocketPaise ?? 0,
        platformNetRevenuePaise: snapshot.platformNetRevenuePaise ?? 0,
        tipAmountPaise: snapshot.tipAmountPaise ?? 0,
        serviceAmount: (snapshot.baseAmountPaise ?? targetPaise) / 100,
        baseAmount: (snapshot.baseAmountPaise ?? targetPaise) / 100,
        totalAmount: targetPaise / 100,
        status: "pending",
        providerPaymentId: refId,
        offlineDetails: {
          transactionReference: refId,
          receivedAt: receivedAt ? new Date(receivedAt) : new Date(),
          recordedBy: req.user.userId,
          notes: resolvedNotes || `Admin recorded offline payment (${modeLower})`,
        },
      });
    } else {
      payment.provider = "offline";
      payment.mode = modeLower;
      payment.providerPaymentId = refId;
      payment.offlineDetails = {
        transactionReference: refId,
        receivedAt: receivedAt ? new Date(receivedAt) : new Date(),
        recordedBy: req.user.userId,
        notes: resolvedNotes || `Admin recorded offline payment (${modeLower})`,
      };
      await payment.save();
    }

    const actor = { userId: req.user.userId, role: req.user.role };
    const transition = await markPaymentSucceeded(payment._id, {
      providerPaymentId: refId,
      source: "admin_offline",
      actor,
      reason: resolvedNotes || `Admin recorded payment via ${modeLower.toUpperCase()}`,
    });

    if (transition.manualReview) {
      return fail(res, 409, "Payment recorded but reward reservation requires manual review", {
        status: "manual_review",
        paymentId: payment._id,
        code: "REWARD_REDEMPTION_UNBACKED",
      });
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ADMIN_OFFLINE_PAYMENT_RECORDED",
      targetType: "Payment",
      targetId: payment._id,
      after: {
        bookingId: booking._id,
        itemType: "product",
        paymentMode: modeLower,
        amount: targetPaise / 100,
        transactionReference: refId,
      },
      reason: resolvedNotes || `Recorded ${modeLower} payment`,
    });

    await notifyPaymentSucceeded(req, payment);

    emitProductBookingChanged({
      action: "paid",
      bookingId: booking._id,
      quotationId: booking.quotationId,
      requestId: booking.quoteRequestId,
      status: booking.status,
      paymentStatus: "paid",
      paymentMode: modeLower,
      totalAmountPaise: targetPaise,
    });

    return ok(res, 200, `Offline payment recorded successfully via ${modeLower.toUpperCase()}`, {
      paymentId: payment._id,
      bookingId: booking._id,
      itemType: "product",
      paymentMode: modeLower,
      transactionReference: refId,
      amount: targetPaise / 100,
      amountPaise: targetPaise,
      paymentStatus: "paid",
      verifiedAt: payment.verifiedAt,
    });
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

/* =====================================================
   8️⃣ GET PRODUCT PAYMENTS LIST & SUMMARY (Admin/Owner)
===================================================== */
import { getProductPaymentsList, getProductPaymentsSummary } from "../Services/paymentSettlementService.js";

export const adminGetProductPaymentsListController = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;
    const result = await getProductPaymentsList({ query: req.query });
    return ok(res, 200, "Product payments fetched successfully", result);
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

export const adminGetProductPaymentsSummaryController = async (req, res) => {
  try {
    if (!requireAdminOrOwner(req, res)) return;
    const summary = await getProductPaymentsSummary();
    return ok(res, 200, "Product payments summary fetched successfully", summary);
  } catch (err) {
    if (res.headersSent) return;
    return fail(res, err.statusCode || 500, err.message);
  }
};

