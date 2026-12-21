import crypto from "node:crypto";
import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import User from "../Schemas/User.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import Payment from "../Schemas/Payment.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianPenaltyDeduction from "../Schemas/TechnicianPenaltyDeduction.js";
import { createStructuredPenalty, listTechnicianPenalties } from "../Services/adminPenaltyService.js";
import { writeAuditLog } from "../Utils/audit.js";
import { okLegacy } from "../Utils/apiResponse.js";
import { toPaise, rupeesToPaise, paiseToRupees } from "../Utils/money.js";
import { getIo } from "../Utils/ioAccess.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import Notification from "../Schemas/Notification.js";
import { getDekForKycDoc, decryptBankDetails } from "../Utils/kycFieldCrypto.js";
import { fingerprintBankDetails } from "../Utils/kycPrivacy.js";
import { postPayoutLedgerEntry, postLedgerEntry } from "../Utils/ledger.js";
import { sendPushNotification } from "../Utils/sendNotification.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { notify } from "../Services/notificationService.js";
import {
  AUTO_PAYOUT_EXECUTION_ENABLED,
  DEFAULT_DUAL_APPROVAL_THRESHOLD_PAISE,
  getAutoPayoutConfig,
  setAutoPayoutConfig,
  resolveTechPayoutSettings,
} from "../Utils/autoPayout.js";
import AuditLog from "../Schemas/AuditLog.js";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import Report from "../Schemas/Report.js";
import { adminResolveManualReview } from "../Utils/paymentCrons.js";
import { hasActivePayoutBlock, getTechnicianWithdrawableSummary } from "../Utils/complaintFreeze.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";

const isValidObjectId = (v) => mongoose.Types.ObjectId.isValid(v);

const FY_TDS_THRESHOLD_PAISE = 50_000_000; // ₹5,00,000
const TDS_SECTIONS = ["194O", "194C", "194J", "MANUAL"];

const generatePayoutCode = () =>
  `PAY-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

const getFyRangeIst = (now = new Date()) => {
  // Compute current Indian Financial Year (Apr 1 – Mar 31 IST)
  const istOffsetMs = 330 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const year = istNow.getUTCMonth() >= 3 ? istNow.getUTCFullYear() : istNow.getUTCFullYear() - 1;
  const start = new Date(Date.UTC(year, 3, 1, 0, 0, 0, 0) - istOffsetMs);
  const end = new Date(Date.UTC(year + 1, 2, 31, 23, 59, 59, 999) - istOffsetMs);
  return { start, end, fyLabel: `FY ${year}-${String(year + 1).slice(-2)}` };
};

const parseTdsInputs = (body = {}, grossPaise = 0) => {
  const hasPaise = body.tdsDeductedPaise != null && body.tdsDeductedPaise !== "";
  const hasRupees = body.tdsDeducted != null && body.tdsDeducted !== "";
  const tdsDeductedPaise = hasPaise
    ? toPaise(body.tdsDeductedPaise)
    : hasRupees
      ? rupeesToPaise(body.tdsDeducted)
      : 0;

  if (!Number.isFinite(tdsDeductedPaise) || tdsDeductedPaise < 0) {
    const err = new Error("tdsDeductedPaise must be a non-negative integer");
    err.statusCode = 400;
    throw err;
  }
  if (grossPaise > 0 && tdsDeductedPaise >= grossPaise) {
    const err = new Error("TDS deducted cannot equal or exceed gross payout amount");
    err.statusCode = 400;
    throw err;
  }

  const tdsRateBps =
    body.tdsRateBps != null && body.tdsRateBps !== ""
      ? Math.max(0, Math.round(Number(body.tdsRateBps) || 0))
      : grossPaise > 0 && tdsDeductedPaise > 0
        ? Math.round((tdsDeductedPaise * 10000) / grossPaise)
        : 0;

  let tdsSection = null;
  if (body.tdsSection != null && String(body.tdsSection).trim() !== "") {
    const sec = String(body.tdsSection).trim().toUpperCase();
    if (!TDS_SECTIONS.includes(sec)) {
      const err = new Error(`tdsSection must be one of ${TDS_SECTIONS.join(", ")}`);
      err.statusCode = 400;
      throw err;
    }
    tdsSection = sec;
  } else if (tdsDeductedPaise > 0) {
    tdsSection = "194O";
  }

  return {
    provided: hasPaise || hasRupees,
    tdsDeductedPaise: Math.round(tdsDeductedPaise),
    tdsRateBps,
    tdsSection,
  };
};

const getTechnicianPrePayoutContext = async (technicianId) => {
  const { start, end, fyLabel } = getFyRangeIst();
  const techOid = new mongoose.Types.ObjectId(technicianId);

  const [fyAgg, structuredPenalties, legacyPenaltyTxns, recentJobs] = await Promise.all([
    WalletTransaction.aggregate([
      {
        $match: {
          technicianId: techOid,
          type: "credit",
          source: { $in: ["job", "bonus", "tip"] },
          createdAt: { $gte: start, $lte: end },
        },
      },
      { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
    ]),
    TechnicianPenaltyDeduction.find({ technicianId })
      .sort({ createdAt: -1 })
      .limit(5)
      .select("referenceCode category baseAmountPaise gstAmountPaise totalAmountPaise description bookingId createdAt status")
      .lean(),
    WalletTransaction.find({ technicianId, source: "penalty", penaltyDeductionId: null })
      .sort({ createdAt: -1 })
      .limit(5)
      .select("amountPaise note reason referenceId bookingId createdAt")
      .lean(),
    ServiceBooking.find({ technicianId, status: "completed" })
      .sort({ completedAt: -1, updatedAt: -1 })
      .limit(5)
      .populate("serviceId", "serviceName")
      .select("_id completedAt technicianAmount financialSnapshot paymentStatus serviceId")
      .lean(),
  ]);

  const fyCumulativeEarningsPaise = toPaise(fyAgg?.[0]?.totalPaise || 0) || 0;
  const recentPenalties = [
    ...structuredPenalties.map((p) => ({
      _id: p._id,
      referenceCode: p.referenceCode,
      category: p.category,
      amountPaise: p.totalAmountPaise,
      gstAmountPaise: p.gstAmountPaise || 0,
      description: p.description,
      bookingId: p.bookingId || null,
      createdAt: p.createdAt,
      source: "structured",
    })),
    ...legacyPenaltyTxns.map((t) => ({
      _id: t._id,
      referenceCode: t.referenceId || null,
      category: "OTHER",
      amountPaise: t.amountPaise,
      gstAmountPaise: 0,
      description: t.reason || t.note || "Penalty deduction",
      bookingId: t.bookingId || null,
      createdAt: t.createdAt,
      source: "ledger",
    })),
  ]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 5);

  return {
    fyLabel,
    fyCumulativeEarningsPaise,
    fyTdsThresholdPaise: FY_TDS_THRESHOLD_PAISE,
    fyTdsThresholdCrossed: fyCumulativeEarningsPaise >= FY_TDS_THRESHOLD_PAISE,
    recentPenalties,
    recentJobs: recentJobs.map((j) => ({
      bookingId: j._id,
      serviceName: j.serviceId?.serviceName || "Service",
      technicianAmountPaise:
        j.financialSnapshot?.technicianAmountPaise ?? rupeesToPaise(j.technicianAmount || 0),
      paymentStatus: j.paymentStatus,
      completedAt: j.completedAt,
    })),
  };
};

const getStartOfDay = (date) => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const getEndOfDay = (date) => {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
};

const buildRangeFromQuery = (query = {}) => {
  const type = String(query.type || query.period || query.preset || "").toLowerCase();
  const now = new Date();

  // Presets
  if (["today"].includes(type)) {
    return { type: "today", start: getStartOfDay(now), end: getEndOfDay(now) };
  }

  if (["yesterday"].includes(type)) {
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    return { type: "yesterday", start: getStartOfDay(y), end: getEndOfDay(y) };
  }

  if (["last7days", "last_7_days", "last7"].includes(type)) {
    const s = new Date(now);
    s.setDate(s.getDate() - 7);
    return { type: "last7days", start: getStartOfDay(s), end: getEndOfDay(now) };
  }

  if (["last30days", "last_30_days", "last30"].includes(type)) {
    const s = new Date(now);
    s.setDate(s.getDate() - 30);
    return { type: "last30days", start: getStartOfDay(s), end: getEndOfDay(now) };
  }

  if (["thismonth", "this_month"].includes(type)) {
    const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const end = getEndOfDay(now);
    return { type: "thisMonth", start, end };
  }

  if (["lastmonth", "last_month"].includes(type)) {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return { type: "lastMonth", start, end };
  }

  if (query.startDate || query.endDate || type === "custom") {
    const s = query.startDate ? new Date(query.startDate) : null;
    const e = query.endDate ? new Date(query.endDate) : null;

    if (s && Number.isNaN(s.getTime())) {
      const err = new Error("Invalid startDate format");
      err.statusCode = 400;
      throw err;
    }

    if (e && Number.isNaN(e.getTime())) {
      const err = new Error("Invalid endDate format");
      err.statusCode = 400;
      throw err;
    }

    if (s && e && s > e) {
      const err = new Error("startDate cannot be after endDate");
      err.statusCode = 400;
      throw err;
    }

    const start = s ? getStartOfDay(s) : new Date(0);
    const end = e ? getEndOfDay(e) : getEndOfDay(now);
    return { type: "custom", start, end };
  }

  if (type === "day" && query.date) {
    const date = new Date(`${query.date}T00:00:00`);
    if (!Number.isNaN(date.getTime())) {
      return { type, start: getStartOfDay(date), end: getEndOfDay(date) };
    }
    return null;
  }

  if (type === "month" && query.month) {
    let year;
    let monthIndex;

    if (String(query.month).includes("-")) {
      const [y, m] = String(query.month).split("-");
      year = Number(y);
      monthIndex = Number(m) - 1;
    } else {
      year = Number(query.year || now.getFullYear());
      monthIndex = Number(query.month) - 1;
    }

    if (
      Number.isInteger(year) &&
      Number.isInteger(monthIndex) &&
      monthIndex >= 0 &&
      monthIndex <= 11
    ) {
      const start = new Date(year, monthIndex, 1, 0, 0, 0, 0);
      const end = new Date(year, monthIndex + 1, 0, 23, 59, 59, 999);
      return { type, start, end };
    }
    return null;
  }

  if (type === "year" && query.year) {
    const year = Number(query.year);
    if (Number.isInteger(year) && year > 0) {
      const start = new Date(year, 0, 1, 0, 0, 0, 0);
      const end = new Date(year, 11, 31, 23, 59, 59, 999);
      return { type, start, end };
    }
    return null;
  }

  return null;
};

/* 🔐 Admin only */
const ensureAdmin = (req) => {
  const role = req.user?.role;
  if (role !== "Admin" && role !== "Owner") {
    const err = new Error("Admin or Owner access only");
    err.statusCode = 403;
    throw err;
  }
};

// An Owner may run every payout step alone; other finance roles still need a
// second person. The audit log records who did each step.
const ownerMayActAlone = (req) => req.user?.role === "Owner";

/* WALLET SUMMARY */
export const getAdminWalletSummary = async (req, res) => {
  try {
    ensureAdmin(req);

    const filterRange = buildRangeFromQuery(req.query);
    const startToday = getStartOfDay(new Date());
    const endToday = getEndOfDay(new Date());

    // 🔒 Efficient: 3 aggregation queries (instead of 6+ full-collection scans).
    // One $facet pass computes all-time + today + optional range buckets.
    const paymentsBucket = (rangeMatch) => {
      const facet = {
        allTime: [
          { $group: {
              _id: null,
              collected: { $sum: "$totalAmount" },
              commission: { $sum: "$commissionAmount" },
              serviceAmount: { $sum: { $ifNull: ["$serviceAmount", "$baseAmount", 0] } },
              gst: { $sum: { $ifNull: ["$gstAmount", 0] } },
              tip: { $sum: { $ifNull: ["$tipAmount", 0] } },
              technicianPayable: { $sum: { $ifNull: ["$technicianAmount", 0] } },
          } },
        ],
        today: [
          { $match: { createdAt: { $gte: startToday, $lte: endToday } } },
          { $group: {
              _id: null,
              collected: { $sum: "$totalAmount" },
              commission: { $sum: "$commissionAmount" },
              serviceAmount: { $sum: { $ifNull: ["$serviceAmount", "$baseAmount", 0] } },
              gst: { $sum: { $ifNull: ["$gstAmount", 0] } },
              tip: { $sum: { $ifNull: ["$tipAmount", 0] } },
              technicianPayable: { $sum: { $ifNull: ["$technicianAmount", 0] } },
          } },
        ],
      };
      if (rangeMatch) {
        facet.range = [
          { $match: rangeMatch },
          { $group: {
              _id: null,
              collected: { $sum: "$totalAmount" },
              commission: { $sum: "$commissionAmount" },
              serviceAmount: { $sum: { $ifNull: ["$serviceAmount", "$baseAmount", 0] } },
              gst: { $sum: { $ifNull: ["$gstAmount", 0] } },
              tip: { $sum: { $ifNull: ["$tipAmount", 0] } },
              technicianPayable: { $sum: { $ifNull: ["$technicianAmount", 0] } },
          } },
        ];
      }
      return { $facet: facet };
    };

    const withdrawalBucket = (rangeMatch) => {
      const facet = {
        allTime: [{ $group: { _id: null, withdrawn: { $sum: "$amount" } } }],
        today: [
          { $match: { createdAt: { $gte: startToday, $lte: endToday } } },
          { $group: { _id: null, withdrawn: { $sum: "$amount" } } },
        ],
      };
      if (rangeMatch) {
        facet.range = [
          { $match: rangeMatch },
          { $group: { _id: null, withdrawn: { $sum: "$amount" } } },
        ];
      }
      return { $facet: facet };
    };

    const [paymentAgg, withdrawalAgg, statusCounts, walletAgg, originAgg, todayAgg] =
      await Promise.all([
        Payment.aggregate([
          { $match: { status: "success" } },
          paymentsBucket(filterRange ? { createdAt: { $gte: filterRange.start, $lte: filterRange.end } } : null),
        ]),
        WithdrawalRequest.aggregate([
          { $match: { status: "paid" } },
          withdrawalBucket(filterRange ? { createdAt: { $gte: filterRange.start, $lte: filterRange.end } } : null),
        ]),
        // All-status counts + sums → dashboard status buckets
        WithdrawalRequest.aggregate([
          { $group: { _id: "$status", sum: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        // Total technician wallet balance (available + reserved)
        TechnicianProfile.aggregate([
          {
            $group: {
              _id: null,
              available: { $sum: "$availableBalancePaise" },
              reserved: { $sum: "$inTransitPaise" },
            },
          },
        ]),
        // Paid payouts split by origin (automatic vs manual admin send)
        WithdrawalRequest.aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: "$origin", sum: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        // Today's withdrawals (any status) — for "Today's Withdrawals"
        WithdrawalRequest.aggregate([
          { $match: { createdAt: { $gte: startToday, $lte: endToday } } },
          { $group: { _id: "$status", sum: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
      ]);

    const p = paymentAgg[0] || {};
    const w = withdrawalAgg[0] || {};
    const pick = (facet, key) => facet?.find((f) => f?._id === null)?.[key] || 0;
    const bucket = (facet, name) => (facet?.[name]?.[0] || {});

    const allTimeCollected = pick(p.allTime, "collected");
    const allTimeCommission = pick(p.allTime, "commission");
    const allTimeGst = pick(p.allTime, "gst");
    const allTimeTip = pick(p.allTime, "tip");
    const allTimeTechnicianPayable = pick(p.allTime, "technicianPayable");
    const allTimeWithdrawn = pick(w.allTime, "withdrawn");
    const todayCollected = pick(p.today, "collected");
    const todayCommission = pick(p.today, "commission");
    const todayWithdrawn = pick(w.today, "withdrawn");

    const rangeBucketP = p.range ? bucket(p, "range") : null;
    const rangeBucketW = w.range ? bucket(w, "range") : null;
    const totalCollected = rangeBucketP?.collected ?? allTimeCollected;
    const totalCommission = rangeBucketP?.commission ?? allTimeCommission;
    const totalGst = rangeBucketP?.gst ?? allTimeGst;
    const totalTip = rangeBucketP?.tip ?? allTimeTip;
    const totalTechnicianPayable = rangeBucketP?.technicianPayable ?? allTimeTechnicianPayable;
    const totalWithdrawn = rangeBucketW?.withdrawn ?? allTimeWithdrawn;

    // ── Withdrawal status buckets ──
    const statusMap = new Map(statusCounts.map((s) => [s._id, s]));
    const sumOf = (...keys) => keys.reduce((acc, k) => acc + (statusMap.get(k)?.sum || 0), 0);
    const countOf = (...keys) => keys.reduce((acc, k) => acc + (statusMap.get(k)?.count || 0), 0);

    const allStatusRows = [...statusMap.values()];
    const totalWithdrawalCount = allStatusRows.reduce((a, v) => a + v.count, 0);
    const totalWithdrawalAmount = allStatusRows.reduce((a, v) => a + v.sum, 0);

    // ── Today's withdrawals by status ──
    const todayMap = new Map(todayAgg.map((t) => [t._id, t]));
    const todayCount = [...todayMap.values()].reduce((a, v) => a + v.count, 0);
    const todayPaid = todayMap.get("paid") || { sum: 0, count: 0 };

    // ── Origin split (automatic vs manual admin send) ──
    const originMap = new Map(originAgg.map((o) => [o._id, o]));
    const autoOrigin = originMap.get("auto") || { sum: 0, count: 0 };
    const techReqOrigin = originMap.get("technician_request") || { sum: 0, count: 0 };
    const adminDirectOrigin = originMap.get("admin_direct") || { sum: 0, count: 0 };
    const automaticWithdrawals = {
      count: autoOrigin.count + techReqOrigin.count,
      amount: Math.round(autoOrigin.sum + techReqOrigin.sum),
    };
    const manualWithdrawals = {
      count: adminDirectOrigin.count,
      amount: Math.round(adminDirectOrigin.sum),
    };

    // Stage 1 manual flow: age of the longest-waiting approved payout (bank-run SLA).
    let oldestApprovedAgeHours = null;
    try {
      const oldestApproved = await WithdrawalRequest.findOne({ status: "approved" })
        .sort({ createdAt: 1 })
        .select("createdAt")
        .lean();
      if (oldestApproved?.createdAt) {
        oldestApprovedAgeHours =
          Math.round(((Date.now() - new Date(oldestApproved.createdAt).getTime()) / 36e5) * 10) / 10;
      }
    } catch (ageErr) {
      console.warn("[getAdminWalletSummary] oldest-approved lookup failed:", ageErr.message);
    }

    res.json({
      success: true,
      result: {
        totalCollected: Math.round(totalCollected),
        totalCommission: Math.round(totalCommission),
        // 🧾 GST collected (separate liability — remitted to government)
        totalGst: Math.round(totalGst),
        // 💝 Tips collected (100% pass-through to technicians)
        totalTip: Math.round(totalTip),
        // 👨‍🔧 Amount owed to technicians (service net share + tips)
        totalPayableToTechnician: Math.round(totalTechnicianPayable),
        // Platform net revenue = commission (GST is a pass-through liability)
        platformRevenue: Math.round(totalCommission),
        availableBalance: Math.round(allTimeCollected - allTimeWithdrawn),

        /* ── Technician wallet + withdrawal monitoring (spec §8/§9) ── */
        totalTechnicianWalletBalance: Math.round(walletAgg[0]?.available || 0),
        totalReservedBalance: Math.round(walletAgg[0]?.reserved || 0),
        totalWithdrawals: totalWithdrawalCount,
        totalWithdrawalsAmount: Math.round(totalWithdrawalAmount),
        totalAmountPaid: Math.round(sumOf("paid")),
        todayWithdrawals: { count: todayCount, paidAmount: Math.round(todayPaid.sum) },
        processingWithdrawals: {
          count: countOf("processing"),
          amount: Math.round(sumOf("processing")),
        },
        successfulWithdrawals: {
          count: countOf("paid"),
          amount: Math.round(sumOf("paid")),
        },
        failedWithdrawals: {
          count: countOf("failed"),
          amount: Math.round(sumOf("failed")),
        },
        manualReviewWithdrawals: {
          count: countOf("manual_review"),
          amount: Math.round(sumOf("manual_review")),
        },
        pendingWithdrawals: {
          count: countOf("pending", "requested"),
          amount: Math.round(sumOf("pending", "requested")),
        },
        // Stage 1 manual flow: the offline bank-run queue.
        awaitingPayment: {
          count: countOf("approved"),
          amount: Math.round(sumOf("approved")),
        },
        oldestApprovedAgeHours,
        automaticWithdrawals,
        manualWithdrawals,

        // (kept for backwards-compatible dashboard widgets)
        totalWithdrawn: Math.round(totalWithdrawn),
        totalPendingWithdrawals: Math.round(sumOf("pending", "requested")),
        approvedWithdrawCount: countOf("approved"),
        rejectedWithdrawCount: countOf("rejected"),
        processingWithdrawCount: countOf("processing"),
        todayCollected: Math.round(todayCollected),
        todayCommission: Math.round(todayCommission),
        todayGst: Math.round(pick(p.today, "gst")),
        todayTip: Math.round(pick(p.today, "tip")),
        todayAvailableBalance: Math.round(todayCollected - todayWithdrawn),
        allTimeCollected: Math.round(allTimeCollected),
        allTimeCommission: Math.round(allTimeCommission),
        allTimeGst: Math.round(allTimeGst),
        allTimeTip: Math.round(allTimeTip),
        allTimePayableToTechnician: Math.round(allTimeTechnicianPayable),
        allTimeAvailableBalance: Math.round(allTimeCollected - allTimeWithdrawn),
        filter: filterRange
          ? {
              type: filterRange.type,
              from: filterRange.start,
              to: filterRange.end,
            }
          : null,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

const buildWithdrawalFilterQuery = (queryObj, extra = {}) => {
  const query = {};

  if (queryObj.status) {
    if (Array.isArray(queryObj.status)) {
      const list = queryObj.status.map((s) => String(s).trim()).filter(Boolean);
      if (list.length === 1) query.status = list[0];
      else if (list.length > 1) query.status = { $in: list };
    } else {
      const raw = String(queryObj.status).trim();
      if (raw.includes(",")) {
        const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
        if (list.length === 1) query.status = list[0];
        else if (list.length > 1) query.status = { $in: list };
      } else if (raw) {
        query.status = raw;
      }
    }
  }

  const searchTerm = String(queryObj.search || queryObj.q || "").trim();
  if (searchTerm) {
    const isOid = mongoose.isValidObjectId(searchTerm);
    const searchConditions = [
      { utr: { $regex: searchTerm, $options: "i" } },
      { payoutReference: { $regex: searchTerm, $options: "i" } },
      { payoutDestination: { $regex: searchTerm, $options: "i" } },
      { adminNote: { $regex: searchTerm, $options: "i" } },
    ];
    if (isOid) {
      searchConditions.push({ _id: searchTerm });
      searchConditions.push({ technicianId: searchTerm });
    }
    if (Array.isArray(extra.technicianIds) && extra.technicianIds.length > 0) {
      searchConditions.push({ technicianId: { $in: extra.technicianIds } });
    }
    query.$or = searchConditions;
  } else if (Array.isArray(extra.technicianIds) && extra.technicianIds.length > 0) {
    query.technicianId = { $in: extra.technicianIds };
  }

  const payoutType = queryObj.payoutType || queryObj.type || queryObj.origin;
  if (payoutType && ["manual", "automatic", "auto", "technician_request", "admin_direct"].includes(String(payoutType))) {
    const pt = String(payoutType);
    if (pt === "manual" || pt === "admin_direct") {
      query.origin = "admin_direct";
    } else if (pt === "technician_request") {
      query.origin = "technician_request";
    } else {
      query.origin = { $in: ["technician_request", "auto"] };
    }
  }

  if (queryObj.payoutMode && String(queryObj.payoutMode).trim()) {
    query.payoutMode = String(queryObj.payoutMode).trim().toUpperCase();
  }

  if (queryObj.technicianId && mongoose.isValidObjectId(queryObj.technicianId)) {
    query.technicianId = queryObj.technicianId;
  }

  const minAmount = Number(queryObj.minAmount);
  const maxAmount = Number(queryObj.maxAmount);
  if (Number.isFinite(minAmount) && Number.isFinite(maxAmount) && minAmount > maxAmount) {
    const err = new Error("minAmount cannot be greater than maxAmount");
    err.statusCode = 400;
    throw err;
  }

  if ((Number.isFinite(minAmount) && minAmount > 0) || (Number.isFinite(maxAmount) && maxAmount > 0)) {
    const paiseRange = {};
    const rupeeRange = {};
    if (Number.isFinite(minAmount) && minAmount > 0) {
      paiseRange.$gte = Math.round(minAmount * 100);
      rupeeRange.$gte = minAmount;
    }
    if (Number.isFinite(maxAmount) && maxAmount > 0) {
      paiseRange.$lte = Math.round(maxAmount * 100);
      rupeeRange.$lte = maxAmount;
    }
    const rangeConditions = [
      { requestedAmountPaise: paiseRange },
      { amountPaise: paiseRange },
      { amount: rupeeRange },
    ];
    query.$and = [...(query.$and || []), { $or: rangeConditions }];
  }

  if (queryObj.destination && String(queryObj.destination).trim()) {
    query.payoutDestination = {
      $regex: String(queryObj.destination).trim(),
      $options: "i",
    };
  }

  if (queryObj.utr && String(queryObj.utr).trim()) {
    query.utr = {
      $regex: String(queryObj.utr).trim(),
      $options: "i",
    };
  }

  if (queryObj.withdrawalId && String(queryObj.withdrawalId).trim()) {
    const idv = String(queryObj.withdrawalId).trim();
    if (mongoose.isValidObjectId(idv)) {
      query._id = idv;
    } else {
      query.payoutReference = idv;
    }
  }

  const filterRange = buildRangeFromQuery(queryObj);
  if (filterRange) {
    const dateField = ["createdAt", "decidedAt", "paidAt", "failedAt"].includes(queryObj.dateField)
      ? queryObj.dateField
      : "createdAt";
    query[dateField] = { $gte: filterRange.start, $lte: filterRange.end };
  }

  return query;
};

const resolveTechnicianSearchIds = async (searchTerm) => {
  const term = String(searchTerm || "").trim();
  if (!term) return [];
  const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const users = await User.find({
    $or: [
      { fname: regex },
      { lname: regex },
      { mobileNumber: regex },
      { email: regex },
    ],
  })
    .select("_id")
    .limit(200)
    .lean();
  if (users.length === 0) return [];
  const technicians = await TechnicianProfile.find({
    userId: { $in: users.map((u) => u._id) },
  })
    .select("_id")
    .limit(500)
    .lean();
  return technicians.map((t) => t._id);
};

/* ALL WITHDRAWALS (optional ?status= filter, paginated) */
export const getAllWithdrawalRequests = async (req, res) => {
  try {
    ensureAdmin(req);
    const technicianIds = await resolveTechnicianSearchIds(
      req.query.search || req.query.q || req.query.mobileNumber
    );
    const query = buildWithdrawalFilterQuery(req.query, { technicianIds });

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      WithdrawalRequest.find(query)
        .populate({
          path: "technicianId",
          select: "walletBalance availableBalancePaise status workStatus payoutBlocked payoutBlockedReason",
          populate: { path: "userId", select: "fname lname mobileNumber email" }
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      WithdrawalRequest.countDocuments(query),
    ]);

    // Masked beneficiary for the list (P17 A8). Full numbers never leave the
    // details endpoint; one KYC read per distinct technician on the page.
    const bankByTech = new Map();
    for (const w of data) {
      const profileId = String(w.technicianId?._id || w.technicianId || "");
      if (!profileId || bankByTech.has(profileId)) continue;
      let bank = null;
      try {
        const kyc = await TechnicianKyc.findOne({ technicianId: profileId })
          .select("bankDetails encryptedDek bankVerified")
          .lean();
        if (kyc?.bankDetails) {
          const dek = await getDekForKycDoc(kyc);
          const plain = decryptBankDetails(kyc.bankDetails, dek) || {};
          const acc = String(plain.accountNumber || "").replace(/\s/g, "");
          bank = {
            accountHolderName: plain.accountHolderName || "",
            bankName: plain.bankName || "",
            accountNumber: acc ? `XXXX${acc.slice(-4)}` : "",
            ifscCode: plain.ifscCode || "",
            upiId: plain.upiId || "",
            verified: Boolean(kyc.bankVerified),
          };
        }
      } catch (decErr) {
        console.warn(`[withdrawals] bank decrypt failed for technician ${profileId}:`, decErr.message);
      }
      bankByTech.set(profileId, bank);
    }
    for (const w of data) {
      const profileId = String(w.technicianId?._id || w.technicianId || "");
      if (!w.bankDetails && bankByTech.get(profileId)) w.bankDetails = bankByTech.get(profileId);
    }

    res.json({
      success: true,
      result: data,
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
      limit,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/* EXPORT WITHDRAWAL REQUESTS (CSV) */
export const exportWithdrawalRequests = async (req, res) => {
  try {
    ensureAdmin(req);
    const technicianIds = await resolveTechnicianSearchIds(
      req.query.search || req.query.q || req.query.mobileNumber
    );
    const query = buildWithdrawalFilterQuery(req.query, { technicianIds });

    const withdrawals = await WithdrawalRequest.find(query)
      .populate({
        path: "technicianId",
        select: "userId",
        populate: { path: "userId", select: "fname lname mobileNumber email" },
      })
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    const sanitizeCsvCell = (val) => {
      if (val == null) return "N/A";
      let str = String(val).trim();
      if (!str) return "N/A";
      if (/^[=+@\-\t\r|]/.test(str)) {
        str = '\x27' + str;
      }
      return '"' + str.replace(/"/g, '""') + '"';
    };

    const headers = [
      "Withdrawal ID",
      "Technician Name",
      "Technician Phone",
      "Technician Email",
      "Requested Amount (INR)",
      "Net Payout Amount (INR)",
      "Commission Deduction (INR)",
      "Penalty Deduction (INR)",
      "Penalty Reason",
      "Status",
      "Origin",
      "Payout Mode",
      "Payout Destination",
      "Payout Reference",
      "Bank UTR",
      "Requested Date",
      "Paid Date",
    ];

    const rows = withdrawals.map((w) => {
      const user = w.technicianId?.userId || {};
      const requestedPaise = w.requestedAmountPaise ?? w.amountPaise ?? rupeesToPaise(w.amount);
      const netPaise = w.netPayoutAmountPaise ?? requestedPaise;

      return [
        sanitizeCsvCell(w._id),
        sanitizeCsvCell((`${user.fname || ""} ${user.lname || ""}`).trim()),
        sanitizeCsvCell(user.mobileNumber),
        sanitizeCsvCell(user.email),
        paiseToRupees(requestedPaise).toFixed(2),
        paiseToRupees(netPaise).toFixed(2),
        paiseToRupees(w.commissionDeductionPaise || 0).toFixed(2),
        paiseToRupees(w.penaltyDeductionPaise || 0).toFixed(2),
        sanitizeCsvCell(w.penaltyReason),
        sanitizeCsvCell(w.status),
        sanitizeCsvCell(w.origin),
        sanitizeCsvCell(w.payoutMode),
        sanitizeCsvCell(w.payoutDestination),
        sanitizeCsvCell(w.payoutReference),
        sanitizeCsvCell(w.utr),
        w.createdAt ? new Date(w.createdAt).toISOString() : "N/A",
        w.paidAt ? new Date(w.paidAt).toISOString() : "N/A",
      ].join(",");
    });

    const csvContent = [headers.join(","), ...rows].join("\n");
    const filename = `RightTouch_Payouts_${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc    Bulk-payment export of APPROVED requests for the offline bank run:
 *          request id, technician name/phone, account holder, MASKED account
 *          (last 4 only), IFSC, net amount. Masked values only — full account
 *          numbers are available solely via getWithdrawalDetails (audited).
 *          Suitable for copy-paste into bank bulk-upload sheets.
 */
export const exportApprovedBulkPayments = async (req, res) => {
  try {
    ensureAdmin(req);

    const limit = Math.min(parseInt(req.query.limit, 10) || 500, 1000);
    const withdrawals = await WithdrawalRequest.find({ status: "approved" })
      .populate({
        path: "technicianId",
        select: "userId",
        populate: { path: "userId", select: "fname lname mobileNumber email" },
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();

    const headers = [
      "Withdrawal ID",
      "Payout Code",
      "Technician Name",
      "Technician Phone",
      "Account Holder",
      "Account (masked)",
      "IFSC",
      "TDS (INR)",
      "Net Amount (INR)",
      "Net Amount (paise)",
      "Requested Date",
    ];

    const rows = [];
    for (const w of withdrawals) {
      const user = w.technicianId?.userId || {};
      const profileId = w.technicianId?._id || w.technicianId;
      let holder = "";
      let masked = "";
      let ifsc = "";
      try {
        const kyc = await TechnicianKyc.findOne({ technicianId: profileId })
          .select("bankDetails encryptedDek")
          .lean();
        if (kyc) {
          const dek = await getDekForKycDoc(kyc);
          const plain = decryptBankDetails(kyc.bankDetails, dek) || {};
          holder = plain.accountHolderName || "";
          const acc = String(plain.accountNumber || "").replace(/\s/g, "");
          masked = acc ? `****${acc.slice(-4)}` : "";
          ifsc = plain.ifscCode || "";
        }
      } catch (decErr) {
        console.warn(`[bulkExport] bank decrypt failed for withdrawal ${w._id}:`, decErr.message);
      }
      const netPaise = toPaise(w.netPayoutAmountPaise ?? w.requestedAmountPaise ?? w.amountPaise ?? 0);
      const tdsPaise = toPaise(w.tdsDeductedPaise || 0);
      rows.push(
        [
          String(w._id),
          `"${w.payoutCode || ""}"`,
          `"${(`${user.fname || ""} ${user.lname || ""}`).trim() || "N/A"}"`,
          `"${user.mobileNumber || "N/A"}"`,
          `"${String(holder).replace(/"/g, "") || "N/A"}"`,
          `"${masked || "N/A"}"`,
          `"${ifsc || "N/A"}"`,
          paiseToRupees(tdsPaise).toFixed(2),
          paiseToRupees(netPaise).toFixed(2),
          netPaise,
          w.createdAt ? new Date(w.createdAt).toISOString() : "N/A",
        ].join(",")
      );
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "BULK_PAYMENT_EXPORTED",
      targetType: "WithdrawalRequest",
      targetId: null,
      after: { status: "approved", count: withdrawals.length },
    });

    const csvContent = [headers.join(","), ...rows].join("\n");
    const filename = `RightTouch_BulkPayments_${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc    Approve Withdrawal — status only, NO money movement.
 *          (Balance is reserved at request time; debited ledger entry exists.)
 *          Stage 1 manual flow: technician_request origins are approved here,
 *          then paid offline via mark-paid. Compare-and-set so concurrent
 *          approves cannot double-process.
 */
export const approveWithdrawal = async (req, res) => {
  try {
    ensureAdmin(req);

    const body = req.body || {};
    const adminNote = body.adminNote;

    // Manual penalty / commission / other deductions are retired for the
    // simplified payout flow. Penalties are recovered automatically at the
    // source (wallet debit + outstanding dues), and commission is already
    // deducted at job settlement. Reject any attempt to deduct again.
    const pPaise =
      body.penaltyPaise != null
        ? toPaise(body.penaltyPaise)
        : body.penaltyAmount != null
          ? rupeesToPaise(body.penaltyAmount)
          : 0;
    const cPaise =
      body.commissionPaise != null
        ? toPaise(body.commissionPaise)
        : body.commissionAmount != null
          ? rupeesToPaise(body.commissionAmount)
          : 0;
    const oPaise =
      body.otherDeductionsPaise != null
        ? toPaise(body.otherDeductionsPaise)
        : body.otherDeductions != null
          ? rupeesToPaise(body.otherDeductions)
          : 0;

    if (pPaise > 0 || cPaise > 0 || oPaise > 0) {
      return res.status(400).json({
        success: false,
        message:
          "Manual deductions are no longer supported. Penalties are recovered automatically and commission is deducted at settlement; approve the full requested amount.",
      });
    }

    const existing = await WithdrawalRequest.findById(req.params.id)
      .select("technicianId requestedAmountPaise amountPaise amount status origin requiresApproval initiatedBy")
      .lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    // Maker-checker separation: The admin who initiated an admin_direct payout
    // cannot approve it, unless they are an Owner.
    if (
      !ownerMayActAlone(req) &&
      existing.origin === "admin_direct" &&
      existing.initiatedBy?.actorId &&
      String(existing.initiatedBy.actorId) === String(req.user.userId)
    ) {
      return res.status(403).json({
        success: false,
        message: "Maker-checker violation: The admin who initiated this payout cannot also approve it.",
      });
    }

    // Dual-control guard: high-value admin_direct payouts parked with
    // requiresApproval must go through the second-admin endpoint
    // (approve-manual-payout, initiator != approver). The generic approve
    // endpoint must not bypass that check.
    if (existing.origin === "admin_direct") {
      const dualThreshold = await getAdminManualDualApprovalPaise();
      const grossPaise = toPaise(
        existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
      );
      if (existing.requiresApproval || (grossPaise != null && grossPaise >= dualThreshold)) {
        return res.status(400).json({
          success: false,
          message: "This payout requires second-admin approval via approve-manual-payout.",
        });
      }
    }

    if (!["pending", "requested"].includes(existing.status)) {
      return res.status(400).json({ success: false, message: "Invalid or non-pending request" });
    }

    const requestedAmountPaise = toPaise(
      existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
    );
    if (requestedAmountPaise <= 0) {
      return res.status(422).json({
        success: false,
        message: "Withdrawal has no payable amount. Cancel the request instead of approving it.",
      });
    }

    const tds = parseTdsInputs(body, requestedAmountPaise);
    const netPayoutAmountPaise = requestedAmountPaise - tds.tdsDeductedPaise;

    const before = existing.status;
    // Compare-and-set: only pending/requested flip to approved.
    const withdrawal = await WithdrawalRequest.findOneAndUpdate(
      { _id: existing._id, status: { $in: ["pending", "requested"] } },
      {
        $set: {
          status: "approved",
          approvedAt: new Date(),
          approvedBy: req.user.userId,
          decidedAt: new Date(),
          decidedBy: req.user.userId,
          adminNote: adminNote || "Approved by Admin",
          requestedAmountPaise,
          commissionDeductionPaise: 0,
          penaltyDeductionPaise: 0,
          penaltyCaseId: null,
          penaltyReason: null,
          otherDeductionsPaise: 0,
          otherDeductionsReason: null,
          tdsDeductedPaise: tds.tdsDeductedPaise,
          tdsRateBps: tds.tdsRateBps,
          tdsSection: tds.tdsSection,
          netPayoutAmountPaise,
        },
      },
      { returnDocument: "after" }
    );

    if (!withdrawal) {
      return res.status(409).json({
        success: false,
        message: "Withdrawal is no longer pending (concurrent decision). Refresh and retry.",
      });
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_APPROVED",
      targetType: "WithdrawalRequest",
      targetId: withdrawal._id,
      before: { status: before },
      after: {
        status: "approved",
        requestedAmountPaise,
        tdsDeductedPaise: tds.tdsDeductedPaise,
        tdsSection: tds.tdsSection,
        netPayoutAmountPaise,
        manualDeductions: false,
      },
      reason: adminNote || null,
    });

    try {
      const netRupees = paiseToRupees(netPayoutAmountPaise);
      await notify({
        eventType: "WITHDRAWAL_APPROVED",
        recipientId: withdrawal.technicianId,
        recipientType: "technician",
        data: {
          withdrawalId: String(withdrawal._id),
          netRupees,
          netPayoutAmountPaise,
        },
        source: { type: "WithdrawalRequest", id: String(withdrawal._id) },
        correlationId: String(withdrawal._id),
        idempotencyKey: `withdrawal-approved:${withdrawal._id}`,
      });
      const io = getIo();
      const techRoom = SOCKET_ROOMS.TECHNICIAN(String(withdrawal.technicianId));
      io?.to(techRoom).emit(SOCKET_EVENTS.WITHDRAWAL_STATE, {
        action: "approved",
        withdrawalId: String(withdrawal._id),
        status: "approved",
        netPayoutAmount: netRupees,
        netPayoutAmountPaise,
      });
      io?.to(techRoom).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
        type: "WITHDRAWAL_APPROVED",
        title: "Withdrawal Approved",
        body: `Your withdrawal request of ₹${netRupees} has been approved and is queued for payout.`,
        withdrawalId: String(withdrawal._id),
        createdAt: new Date().toISOString(),
      });
    } catch (notifyErr) {
      console.warn("[approveWithdrawal] technician notify failed:", notifyErr.message);
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.WITHDRAWAL_STATE, {
      action: "approved",
      withdrawalId: String(withdrawal._id),
      technicianId: String(withdrawal.technicianId),
      status: "approved",
    });

    res.json({
      success: true,
      message:
        tds.tdsDeductedPaise > 0
          ? "Withdrawal approved with TDS deduction"
          : "Withdrawal approved for the full requested amount",
      result: {
        withdrawalId: withdrawal._id,
        requestedAmount: paiseToRupees(requestedAmountPaise),
        requestedAmountPaise,
        tdsDeducted: paiseToRupees(tds.tdsDeductedPaise),
        tdsDeductedPaise: tds.tdsDeductedPaise,
        tdsSection: tds.tdsSection,
        netPayoutAmount: paiseToRupees(netPayoutAmountPaise),
        netPayoutAmountPaise,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc    Reject Withdrawal — refunds the reserved balance ONLY if a
 *          reserve debit ledger entry exists (protects legacy requests
 *          that never deducted at request time from double-crediting).
 *          Compare-and-set; reason required (min 5 chars).
 */
export const rejectWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);

    const reason = String(req.body?.adminNote || req.body?.reason || "").trim();
    if (reason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A rejection reason of at least 5 characters is required.",
      });
    }

    const existing = await WithdrawalRequest.findById(req.params.id)
      .select("status amountPaise amount technicianId")
      .lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    if (existing.status === "processing" || existing.status === "manual_review") {
      return res.status(400).json({
        success: false,
        message: "Withdrawal is a legacy in-flight record under review and cannot be rejected here. Use resolve-manual-review with verified evidence.",
      });
    }

    if (!["pending", "requested", "approved"].includes(existing.status)) {
      return res.status(400).json({ success: false, message: "Invalid or non-rejectable request (only pending/requested/approved)" });
    }

    const before = existing.status;
    let refundedToWalletPaise = 0;
    const amountPaiseNum = toPaise(existing.amountPaise ?? rupeesToPaise(existing.amount));
    let rejectedId = null;

    await session.withTransaction(async () => {
      const updated = await WithdrawalRequest.findOneAndUpdate(
        { _id: existing._id, status: { $in: ["pending", "requested", "approved"] } },
        {
          $set: {
            status: "rejected",
            rejectedAt: new Date(),
            decidedAt: new Date(),
            decidedBy: req.user.userId,
            adminNote: reason,
          },
        },
        { session, returnDocument: "after" }
      );
      if (!updated) {
        const err = new Error("Withdrawal is no longer rejectable (concurrent decision). Refresh and retry.");
        err.statusCode = 409;
        throw err;
      }
      rejectedId = updated._id;

      const reserveDebit = await WalletTransaction.findOne(
        { withdrawalId: updated._id, type: "debit", source: "withdraw" },
        null,
        { session }
      );

      if (reserveDebit && amountPaiseNum > 0) {
        // Move reserved → available (the reserve was deducted at request time),
        // guarded so reserved never goes negative; bump walletVersion.
        // H11: honor the guard — on a miss no funds moved, so skip the
        // credit row and surface the shortfall for human review.
        const moved = await TechnicianProfile.findOneAndUpdate(
          { _id: updated.technicianId, inTransitPaise: { $gte: amountPaiseNum } },
          [
            {
              $set: {
                availableBalancePaise: { $add: ["$availableBalancePaise", amountPaiseNum] },
                inTransitPaise: { $subtract: ["$inTransitPaise", amountPaiseNum] },
                walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
              },
            },
          ],
          { updatePipeline: true, session, returnDocument: "after" }
        );

        if (moved) {
          const postNetBalance =
            (Math.round(moved.availableBalancePaise) || 0) -
            (Math.round(moved.outstandingDuesPaise) || 0);
          const reversalNote = `Refund for rejected withdrawal #${updated._id}`;
          try {
            await WalletTransaction.create(
              [
                {
                  technicianId: updated.technicianId,
                  amountPaise: amountPaiseNum,
                  amount: paiseToRupees(amountPaiseNum),
                  type: "credit",
                  source: "adjustment",
                  entryType: "PAYOUT_REVERSAL",
                  direction: "CREDIT",
                  grossAmountPaise: amountPaiseNum,
                  commissionAmountPaise: 0,
                  gstAmountPaise: 0,
                  netAmountPaise: amountPaiseNum,
                  balanceAfterPaise: postNetBalance,
                  referenceId: updated.payoutCode || String(updated._id),
                  withdrawalId: updated._id,
                  idempotencyKey: `withdrawal-refund:${updated._id}`,
                  note: reversalNote,
                  reasonNote: `${reversalNote} (${reason})`,
                  createdBy: {
                    actorType: "ADMIN",
                    actorId: req.user.userId,
                    label: req.user.role || "Admin",
                  },
                },
              ],
              { session }
            );
          } catch (creditErr) {
            // Replay-safe: double-click reuses the same idempotency key.
            if (creditErr?.code !== 11000) throw creditErr;
          }
          refundedToWalletPaise = amountPaiseNum;
        } else {
          refundedToWalletPaise = 0;
          await writeAuditLog({
            actor: req.user.userId,
            actorRole: req.user.role,
            action: "WITHDRAWAL_REJECT_RESERVE_SHORTFALL",
            targetType: "WithdrawalRequest",
            targetId: updated._id,
            after: { requestedPaise: amountPaiseNum, refundedToWalletPaise: 0 },
            reason: "Reserved balance insufficient at reject time — requires human review",
            session,
          });
        }
      }
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_REJECTED",
      targetType: "WithdrawalRequest",
      targetId: rejectedId,
      before: { status: before },
      after: { status: "rejected", refundedToWalletPaise },
      reason,
    });

    // Best-effort technician notification (never breaks the committed flow).
    try {
      const rejectBody = `Your withdrawal request was rejected by Admin. Reason: ${reason}. ${refundedToWalletPaise > 0 ? `₹${paiseToRupees(refundedToWalletPaise).toFixed(2)} has been returned to your wallet.` : ""}`.trim();
      await Notification.create({
        recipientId: existing.technicianId,
        recipientType: "technician",
        eventType: "WITHDRAWAL_REJECTED",
        title: "Withdrawal request rejected",
        body: rejectBody,
        data: { type: "WITHDRAWAL_REJECTED", withdrawalId: String(rejectedId) },
        category: "finance",
      });
      const io = getIo();
      const techRoom = SOCKET_ROOMS.TECHNICIAN(String(existing.technicianId));
      io?.to(techRoom).emit(SOCKET_EVENTS.WITHDRAWAL_FAILED, {
        withdrawalId: String(rejectedId),
        reason,
        message: rejectBody,
        status: "rejected",
      });
      io?.to(techRoom).emit(SOCKET_EVENTS.WALLET_UPDATED, {
        action: "withdrawal_rejected",
        withdrawalId: String(rejectedId),
        refundedToWalletPaise,
      });
      io?.to(techRoom).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
        type: "WITHDRAWAL_REJECTED",
        title: "Withdrawal request rejected",
        body: rejectBody,
        withdrawalId: String(rejectedId),
        createdAt: new Date().toISOString(),
      });
      await sendPushNotification(
        existing.technicianId,
        {
          title: "Withdrawal request rejected",
          body: rejectBody,
          data: { type: "WITHDRAWAL_REJECTED", withdrawalId: String(rejectedId) },
        },
        { recipientType: "technician" }
      );
    } catch (notifyErr) {
      console.warn("[rejectWithdrawal] technician notify failed:", notifyErr.message);
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.WITHDRAWAL_STATE, {
      action: "rejected",
      withdrawalId: String(req.params.id),
      status: "rejected",
    });

    res.json({
      success: true,
      message: "Withdrawal rejected and balance refunded",
      result: { refundedToWallet: paiseToRupees(refundedToWalletPaise), refundedToWalletPaise },
    });
  } catch (error) {
    console.error("rejectWithdrawal Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};


/**
 * @desc    Cancel Withdrawal — admins can cancel a pending/requested payout
 *          or an already-approved but not-yet-paid payout. The reserved
 *          balance is returned to the technician's available balance.
 *          Compare-and-set; reason required (min 5 chars).
 */
export const cancelWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);

    const reason = String(req.body?.adminNote || req.body?.reason || "").trim();
    if (reason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A cancellation reason of at least 5 characters is required.",
      });
    }

    const existing = await WithdrawalRequest.findById(req.params.id)
      .select("status requestedAmountPaise amountPaise amount technicianId")
      .lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    if (existing.status === "processing" || existing.status === "manual_review") {
      return res.status(400).json({
        success: false,
        message: "Withdrawal is a legacy in-flight record under review and cannot be cancelled here. Use resolve-manual-review with verified evidence.",
      });
    }

    if (!["pending", "requested", "approved"].includes(existing.status)) {
      return res.status(400).json({
        success: false,
        message: "Only pending, requested or approved withdrawals can be cancelled.",
      });
    }

    const before = existing.status;
    let refundedToWalletPaise = 0;
    const amountPaiseNum = toPaise(
      existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
    );
    let cancelledId = null;

    await session.withTransaction(async () => {
      const updated = await WithdrawalRequest.findOneAndUpdate(
        { _id: existing._id, status: { $in: ["pending", "requested", "approved"] } },
        {
          $set: {
            status: "cancelled",
            cancelledAt: new Date(),
            decidedAt: new Date(),
            decidedBy: req.user.userId,
            adminNote: reason,
          },
        },
        { session, returnDocument: "after" }
      );
      if (!updated) {
        const err = new Error("Withdrawal is no longer cancellable (concurrent decision). Refresh and retry.");
        err.statusCode = 409;
        throw err;
      }
      cancelledId = updated._id;

      const reserveDebit = await WalletTransaction.findOne(
        { withdrawalId: updated._id, type: "debit", source: "withdraw" },
        null,
        { session }
      );

      if (reserveDebit && amountPaiseNum > 0) {
        const moved = await TechnicianProfile.findOneAndUpdate(
          { _id: updated.technicianId, inTransitPaise: { $gte: amountPaiseNum } },
          [
            {
              $set: {
                availableBalancePaise: { $add: ["$availableBalancePaise", amountPaiseNum] },
                inTransitPaise: { $subtract: ["$inTransitPaise", amountPaiseNum] },
                walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
              },
            },
          ],
          { updatePipeline: true, session, returnDocument: "after" }
        );

        if (moved) {
          const postNetBalance =
            (Math.round(moved.availableBalancePaise) || 0) -
            (Math.round(moved.outstandingDuesPaise) || 0);
          const cancelNote = `Refund for cancelled withdrawal #${updated._id}`;
          try {
            await WalletTransaction.create(
              [
                {
                  technicianId: updated.technicianId,
                  amountPaise: amountPaiseNum,
                  amount: paiseToRupees(amountPaiseNum),
                  type: "credit",
                  source: "adjustment",
                  entryType: "PAYOUT_REVERSAL",
                  direction: "CREDIT",
                  grossAmountPaise: amountPaiseNum,
                  commissionAmountPaise: 0,
                  gstAmountPaise: 0,
                  netAmountPaise: amountPaiseNum,
                  balanceAfterPaise: postNetBalance,
                  referenceId: updated.payoutCode || String(updated._id),
                  withdrawalId: updated._id,
                  idempotencyKey: `withdrawal-cancel-refund:${updated._id}`,
                  note: cancelNote,
                  reasonNote: `${cancelNote} (${reason})`,
                  createdBy: {
                    actorType: "ADMIN",
                    actorId: req.user.userId,
                    label: req.user.role || "Admin",
                  },
                },
              ],
              { session }
            );
          } catch (creditErr) {
            if (creditErr?.code !== 11000) throw creditErr;
          }
          refundedToWalletPaise = amountPaiseNum;
        } else {
          refundedToWalletPaise = 0;
          await writeAuditLog({
            actor: req.user.userId,
            actorRole: req.user.role,
            action: "WITHDRAWAL_CANCEL_RESERVE_SHORTFALL",
            targetType: "WithdrawalRequest",
            targetId: updated._id,
            after: { requestedPaise: amountPaiseNum, refundedToWalletPaise: 0 },
            reason: "Reserved balance insufficient at cancel time — requires human review",
            session,
          });
        }
      }
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_CANCELLED",
      targetType: "WithdrawalRequest",
      targetId: cancelledId,
      before: { status: before },
      after: { status: "cancelled", refundedToWalletPaise },
      reason,
    });

    try {
      await Notification.create({
        recipientId: existing.technicianId,
        recipientType: "technician",
        eventType: "WITHDRAWAL_CANCELLED",
        title: "Withdrawal request cancelled",
        body: `Your withdrawal request was cancelled by Admin. Reason: ${reason}. ${refundedToWalletPaise > 0 ? `₹${paiseToRupees(refundedToWalletPaise).toFixed(2)} has been returned to your wallet.` : ""}`,
        data: { type: "WITHDRAWAL_CANCELLED", withdrawalId: String(cancelledId) },
        category: "finance",
      });
    } catch (notifyErr) {
      console.warn("[cancelWithdrawal] technician notify failed:", notifyErr.message);
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.WITHDRAWAL_STATE, {
      action: "cancelled",
      withdrawalId: String(req.params.id),
      status: "cancelled",
    });

    res.json({
      success: true,
      message: "Withdrawal cancelled and balance refunded",
      result: {
        refundedToWallet: paiseToRupees(refundedToWalletPaise),
        refundedToWalletPaise,
      },
    });
  } catch (error) {
    console.error("cancelWithdrawal Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};



/* ── Stage 1 manual-flow helpers ── */

const UTR_RE = /^[A-Z0-9]{8,30}$/;
const CASH_VOUCHER_RE = /^[A-Z0-9][A-Z0-9-]{5,29}$/;
const MANUAL_PAYOUT_MODES = ["IMPS", "NEFT", "UPI", "RTGS", "CASH"];

const normalizeUtr = (v) => String(v || "").trim().toUpperCase();

/**
 * Re-run the payout gates at mark-paid time (complaint block, dues, KYC bank
 * verified + fingerprint). Read-only; throws with .statusCode on failure.
 * Same semantics as the old automated engine gates, minus any mutation.
 */
const assertManualPayable = async (technicianId, options = {}) => {
  if (await hasActivePayoutBlock(technicianId)) {
    const err = new Error(
      "Payout blocked: an open complaint is holding the retention reserve. Resolve the complaint first."
    );
    err.statusCode = 409;
    throw err;
  }

  const techProfile = await TechnicianProfile.findById(technicianId)
    .select("outstandingDuesPaise")
    .lean();
  if (!techProfile) {
    const err = new Error("Technician profile not found");
    err.statusCode = 404;
    throw err;
  }
  const outstandingDuesPaise = toPaise(techProfile.outstandingDuesPaise || 0) || 0;
  const allowDuesRecoveryPaise = toPaise(options.allowDuesRecoveryPaise || 0) || 0;
  if (outstandingDuesPaise > 0 && outstandingDuesPaise > allowDuesRecoveryPaise) {
    const err = new Error(
      `Payout blocked: technician has outstanding dues of ₹${paiseToRupees(outstandingDuesPaise).toFixed(2)}. Recover via earnings first.`
    );
    err.statusCode = 409;
    throw err;
  }

  const technicianKyc = await TechnicianKyc.findOne({ technicianId });
  const dek = await getDekForKycDoc(technicianKyc);
  const bankDetails = decryptBankDetails(technicianKyc?.bankDetails, dek) || {};
  const hasBank = Boolean(bankDetails.accountNumber && bankDetails.ifscCode);
  const hasUpi = Boolean(bankDetails.upiId);
  if (!hasBank && !hasUpi) {
    const err = new Error("No bank/UPI on file for technician. Verify bank details before marking paid.");
    err.statusCode = 422;
    throw err;
  }
  const bankVerified =
    technicianKyc?.bankVerified === true ||
    technicianKyc?.bankVerificationStatus === "approved";
  if (!bankVerified) {
    const err = new Error("Technician bank/UPI details are not verified. Verify them before marking paid.");
    err.statusCode = 422;
    throw err;
  }
  const currentFingerprint = fingerprintBankDetails(bankDetails);
  const storedFingerprint = technicianKyc?.bankDetailsFingerprint;
  if (!storedFingerprint || !currentFingerprint || storedFingerprint !== currentFingerprint) {
    const err = new Error(
      "Bank details changed since verification. Re-verify the technician's bank details before marking paid."
    );
    err.statusCode = 422;
    throw err;
  }
};

const paidResultOf = (w) => ({
  withdrawalId: w._id,
  payoutCode: w.payoutCode || null,
  status: w.status,
  requestedAmount: paiseToRupees(w.requestedAmountPaise ?? w.amountPaise ?? 0),
  tdsDeducted: paiseToRupees(w.tdsDeductedPaise || 0),
  tdsDeductedPaise: w.tdsDeductedPaise || 0,
  tdsSection: w.tdsSection || null,
  netPayoutAmount: paiseToRupees(w.netPayoutAmountPaise ?? w.amountPaise ?? 0),
  utr: w.utr || null,
  payoutMode: w.payoutMode || null,
  proofUrl: w.proofUrl || null,
  paidAt: w.paidAt || null,
});

/**
 * @desc  Mark an approved withdrawal as PAID after an offline manual bank
 *        transfer. The admin pays from the bank account directly, then records
 *        {utr, paymentMode, paidAt} here. ONE transaction, compare-and-set
 *        approved->paid. Idempotent on same UTR; 409 on different UTR.
 */
export const markWithdrawalPaid = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);

    const paymentMode = String(req.body?.paymentMode || req.body?.payoutMode || "").trim().toUpperCase();
    if (!MANUAL_PAYOUT_MODES.includes(paymentMode)) {
      return res.status(400).json({
        success: false,
        message: `paymentMode is required: one of ${MANUAL_PAYOUT_MODES.join("|")}.`,
      });
    }
    const utr = normalizeUtr(req.body?.utr);
    const refRegex = paymentMode === "CASH" ? CASH_VOUCHER_RE : UTR_RE;
    if (!refRegex.test(utr)) {
      return res.status(400).json({
        success: false,
        message:
          paymentMode === "CASH"
            ? "Cash voucher/receipt reference is required: 6-30 uppercase alphanumerics or hyphens."
            : "utr is required: 8-30 uppercase alphanumerics (bank UTR / UPI reference).",
      });
    }
    let paidAt = new Date();
    if (req.body?.paidAt != null && String(req.body.paidAt).trim() !== "") {
      paidAt = new Date(req.body.paidAt);
      if (Number.isNaN(paidAt.getTime())) {
        return res.status(400).json({ success: false, message: "paidAt must be a valid date." });
      }
      if (paidAt.getTime() > Date.now()) {
        return res.status(400).json({ success: false, message: "paidAt cannot be in the future." });
      }
    }
    const proofUrl = req.body?.proofUrl != null ? String(req.body.proofUrl).trim().slice(0, 2048) : null;
    const adminNote = req.body?.adminNote != null ? String(req.body.adminNote).trim().slice(0, 2000) : null;

    const existing = await WithdrawalRequest.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    // Idempotency: already paid with the SAME utr → return existing, write nothing.
    if (existing.status === "paid") {
      if (normalizeUtr(existing.utr) === utr) {
        return res.status(200).json({
          success: true,
          message: "Withdrawal already marked paid with this UTR (idempotent).",
          result: paidResultOf(existing),
        });
      }
      return res.status(409).json({
        success: false,
        message: "Withdrawal is already paid with a different UTR. Use revert-paid to correct it.",
        result: { withdrawalId: existing._id, recordedUtr: existing.utr || null },
      });
    }

    if (existing.status !== "approved") {
      return res.status(400).json({
        success: false,
        message: `Only approved withdrawals can be marked paid (current: "${existing.status}"). Approve it first.`,
      });
    }

    // Application-level UTR uniqueness (the unique partial index
    // uniq_withdrawal_utr backs this up against races).
    const utrClash = await WithdrawalRequest.findOne({ utr, _id: { $ne: existing._id } })
      .select("_id")
      .lean();
    if (utrClash) {
      return res.status(409).json({
        success: false,
        message: "This UTR is already recorded on another withdrawal.",
        result: { withdrawalId: utrClash._id },
      });
    }

    const penaltyRecoveryMode = existing.penaltyRecoveryMode || "wallet_debit";
    const penaltyPaise = toPaise(existing.penaltyDeductionPaise || 0);
    const allowDuesRecoveryPaise =
      penaltyRecoveryMode === "dues_recovery" ? penaltyPaise : 0;

    // Re-run gates at record time. Dues are allowed only when this approved
    // withdrawal is explicitly recovering them from the payout.
    try {
      await assertManualPayable(existing.technicianId, { allowDuesRecoveryPaise });
    } catch (gateErr) {
      return res.status(gateErr.statusCode || 422).json({ success: false, message: gateErr.message });
    }

    // Separation of duties: maker/initiator and approver cannot execute
    // mark-paid, unless they are an Owner.
    const duties = [
      ["Executor", req.user.userId, "Approver", existing.approvedBy],
      ["Executor", req.user.userId, "Maker", existing.origin === "admin_direct" ? existing.initiatedBy?.actorId : null],
    ];
    if (!ownerMayActAlone(req)) {
      assertDistinctActors(
        duties,
        "Maker-checker violation: executor must be distinct from maker and approver"
      );
    }
    const singleOwner = duties.some(([, a, , b]) => a && b && String(a) === String(b));

    const grossPaise = toPaise(
      existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
    );
    const commissionPaise = toPaise(existing.commissionDeductionPaise || 0);
    const otherPaise = toPaise(existing.otherDeductionsPaise || 0);
    const tdsInput = parseTdsInputs(req.body || {}, grossPaise);
    const effectiveTdsPaise = tdsInput.provided
      ? tdsInput.tdsDeductedPaise
      : toPaise(existing.tdsDeductedPaise || 0);
    const effectiveTdsRateBps = tdsInput.provided
      ? tdsInput.tdsRateBps
      : existing.tdsRateBps || 0;
    const effectiveTdsSection = tdsInput.provided
      ? tdsInput.tdsSection
      : existing.tdsSection || null;

    const netPaise = toPaise(
      grossPaise - commissionPaise - penaltyPaise - otherPaise - effectiveTdsPaise
    );
    if (grossPaise <= 0 || netPaise <= 0) {
      return res.status(422).json({
        success: false,
        message: "Withdrawal has no payable amount. Reject it instead of marking paid.",
      });
    }

    // Additive confirmed-amount cross-check (backward compatible: absent =
    // current behavior). When the admin passes the bank-slip amount, it must
    // equal the approved net payable — partial/over payments are rejected,
    // never silently accepted.
    const { confirmedAmountPaise: rawConfirmedPaise, confirmedAmount: rawConfirmedRupees } = req.body || {};
    if (rawConfirmedPaise != null || rawConfirmedRupees != null) {
      const confirmedPaise =
        rawConfirmedPaise != null ? toPaise(rawConfirmedPaise) : rupeesToPaise(rawConfirmedRupees);
      if (confirmedPaise !== netPaise) {
        return res.status(409).json({
          success: false,
          message: "Confirmed amount does not match the net payable amount (after any TDS).",
          result: { confirmedAmountPaise: confirmedPaise, netPayoutAmountPaise: netPaise },
        });
      }
    }

    const ip = req.ip || null;
    let paid = null;

    await session.withTransaction(async () => {
      // Compare-and-set approved->paid.
      paid = await WithdrawalRequest.findOneAndUpdate(
        { _id: existing._id, status: "approved" },
        {
          $set: {
            status: "paid",
            paidAt,
            processedAt: new Date(),
            utr,
            payoutMode: paymentMode,
            payoutProvider: "manual",
            paidBy: req.user.userId,
            proofUrl: proofUrl || existing.proofUrl || null,
            adminNote: adminNote || existing.adminNote || "Paid via manual bank transfer",
            requestedAmountPaise: grossPaise,
            tdsDeductedPaise: effectiveTdsPaise,
            tdsRateBps: effectiveTdsRateBps,
            tdsSection: effectiveTdsSection,
            netPayoutAmountPaise: netPaise,
            amountPaise: netPaise,
            amount: paiseToRupees(netPaise),
            failureReason: null,
          },
        },
        { session, returnDocument: "after" }
      );
      if (!paid) {
        const err = new Error("Withdrawal is no longer approved (concurrent decision). Refresh and retry.");
        err.statusCode = 409;
        throw err;
      }

      // Release the reserve (gross) + record lifetime withdrawn (net),
      // guarded so reserved never goes negative; bump walletVersion.
      const wallet = await TechnicianProfile.findOneAndUpdate(
        { _id: existing.technicianId, inTransitPaise: { $gte: grossPaise } },
        [
          {
            $set: {
              inTransitPaise: { $subtract: ["$inTransitPaise", grossPaise] },
              lifetimeWithdrawnPaise: { $add: [{ $ifNull: ["$lifetimeWithdrawnPaise", 0] }, netPaise] },
              walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
            },
          },
        ],
        { updatePipeline: true, session, returnDocument: "after" }
      );
      if (!wallet) {
        const err = new Error(
          "Reserve mismatch: technician reserved balance is lower than the withdrawal gross. Escalate to engineering — do not retry blindly."
        );
        err.statusCode = 409;
        throw err;
      }

      if (penaltyPaise > 0 && penaltyRecoveryMode === "dues_recovery") {
        if (!existing.penaltyCaseId) {
          const err = new Error(
            "Penalty recovery withdrawal is missing its penalty case. Escalate to engineering."
          );
          err.statusCode = 409;
          throw err;
        }

        const recoveredCase = await Report.findOneAndUpdate(
          {
            _id: existing.penaltyCaseId,
            penaltyStatus: "applied",
            penaltyDuesPaise: { $gte: penaltyPaise },
            $or: [
              { payoutRecoveryWithdrawalId: null },
              { payoutRecoveryWithdrawalId: existing._id },
            ],
          },
          {
            $inc: {
              penaltyDuesPaise: -penaltyPaise,
              payoutRecoveredPaise: penaltyPaise,
            },
            $set: {
              payoutRecoveryWithdrawalId: existing._id,
              payoutRecoveredAt: new Date(),
            },
          },
          { session, returnDocument: "after" }
        );
        if (!recoveredCase) {
          const err = new Error(
            "Penalty case dues changed or were already recovered. Refresh and retry."
          );
          err.statusCode = 409;
          throw err;
        }

        const duesCleared = await TechnicianProfile.findOneAndUpdate(
          {
            _id: existing.technicianId,
            outstandingDuesPaise: { $gte: penaltyPaise },
          },
          {
            $inc: { outstandingDuesPaise: -penaltyPaise, walletVersion: 1 },
          },
          { session, returnDocument: "after" }
        );
        if (!duesCleared) {
          const err = new Error(
            "Technician outstanding dues are lower than the approved penalty recovery. Refresh and retry."
          );
          err.statusCode = 409;
          throw err;
        }
      } else if (penaltyPaise > 0) {
        await WalletTransaction.create(
          [
            {
              technicianId: existing.technicianId,
              amountPaise: penaltyPaise,
              amount: paiseToRupees(penaltyPaise),
              type: "debit",
              source: "penalty",
              withdrawalId: existing._id,
              idempotencyKey: `withdrawal-penalty:${existing._id}`,
              note: `Penalty deduction: ${existing.penaltyReason || "Penalty applied on withdrawal"}`,
            },
          ],
          { session }
        );
      }
      if (commissionPaise > 0) {
        await WalletTransaction.create(
          [
            {
              technicianId: existing.technicianId,
              amountPaise: commissionPaise,
              amount: paiseToRupees(commissionPaise),
              type: "debit",
              source: "adjustment",
              withdrawalId: existing._id,
              idempotencyKey: `withdrawal-commission:${existing._id}`,
              note: `Commission deduction on withdrawal #${existing._id}`,
            },
          ],
          { session }
        );
      }

      const ledger = await postPayoutLedgerEntry({
        withdrawal: { _id: existing._id, technicianId: existing.technicianId, amountPaise: netPaise },
        providerReference: utr,
        session,
      });
      if (!ledger.created) {
        const err = new Error("Payout ledger entry already exists for this withdrawal.");
        err.statusCode = 409;
        throw err;
      }
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "PAYOUT_MARKED_PAID",
      targetType: "WithdrawalRequest",
      targetId: paid._id,
      before: { status: "approved" },
      after: {
        status: "paid",
        grossPaise,
        netPaise,
        penaltyPaise,
        penaltyRecoveryMode,
        penaltyRecoveredPaise:
          penaltyRecoveryMode === "dues_recovery" ? penaltyPaise : 0,
        utr,
        paymentMode,
        paidAt: paidAt.toISOString(),
      },
      reason: adminNote,
      metadata: { ip, singleOwner },
    });

    // Best-effort technician notification (never breaks the committed flow).
    try {
      const net = paiseToRupees(netPaise);
      await Notification.create({
        recipientId: existing.technicianId,
        recipientType: "technician",
        eventType: "WITHDRAWAL_PAID",
        title: "Payout transferred",
        body: `₹${net.toFixed(2)} has been transferred to your verified bank/UPI account. UTR: ${utr}.`,
        data: {
          type: "WITHDRAWAL_PAID",
          withdrawalId: String(existing._id),
          netPayoutAmount: net,
          netPayoutAmountPaise: netPaise,
          utr,
        },
        category: "finance",
      });
      const io = getIo();
      const techRoom = SOCKET_ROOMS.TECHNICIAN(String(existing.technicianId));
      io?.to(techRoom).emit(
        SOCKET_EVENTS.AUTO_PAYOUT_PAID,
        {
          withdrawalId: String(existing._id),
          netPayoutAmount: net,
          netPayoutAmountPaise: netPaise,
          amountPaise: netPaise,
          amount: net,
          utr,
          payoutMode: paymentMode,
          timestamp: new Date().toISOString(),
        }
      );
      io?.to(techRoom).emit(SOCKET_EVENTS.WALLET_UPDATED, {
        action: "withdrawal_paid",
        withdrawalId: String(existing._id),
        netPayoutAmountPaise: netPaise,
      });
      io?.to(techRoom).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
        type: "WITHDRAWAL_PAID",
        title: "Payout transferred",
        body: `₹${net.toFixed(2)} has been transferred to your verified bank/UPI account. UTR: ${utr}.`,
        withdrawalId: String(existing._id),
        createdAt: new Date().toISOString(),
      });
      await sendPushNotification(
        existing.technicianId,
        {
          title: "Payout transferred",
          body: `₹${net.toFixed(2)} has been transferred to your account. UTR: ${utr}.`,
          data: { type: "WITHDRAWAL_PAID", withdrawalId: String(existing._id), utr },
        },
        { recipientType: "technician" }
      );
    } catch (notifyErr) {
      console.warn("[markWithdrawalPaid] technician notify failed:", notifyErr.message);
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.WITHDRAWAL_STATE, {
      action: "paid",
      withdrawalId: String(existing._id),
      technicianId: String(existing.technicianId),
      status: "paid",
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal marked paid.",
      result: paidResultOf(paid),
    });
  } catch (error) {
    console.error("markWithdrawalPaid Error:", error);
    // 11000 here means a concurrent mark-paid won the race (UTR index or
    // idempotency keys) — surface as conflict, never as server error.
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Concurrent payment record detected. Refresh the withdrawal and retry.",
      });
    }
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

/**
 * Re-pay a failed/reverted withdrawal: requires a second Owner/Finance_Approver
 * distinct from `revertedBy`. Re-reserves `grossPaise` from availableBalancePaise
 * into inTransitPaise and creates a replacement WithdrawalRequest in `approved` state.
 */
export const rePayFailedWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);
    const { note } = req.body || {};
    const existing = await WithdrawalRequest.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }
    if (existing.status !== "failed") {
      return res.status(409).json({
        success: false,
        message: `Only failed/reverted withdrawals can be re-paid (current: '${existing.status}')`,
      });
    }

    if (!ownerMayActAlone(req)) {
      assertDistinctActors(
        [["Re-pay Approver", req.user.userId, "Reverter", existing.revertedBy]],
        "Second approval required: the actor who reverted the payment cannot approve re-pay"
      );
    }

    const grossPaise = toPaise(
      existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
    );
    const netPaise = toPaise(existing.netPayoutAmountPaise ?? grossPaise);

    let replacement = null;
    await session.withTransaction(async () => {
      const moved = await TechnicianProfile.findOneAndUpdate(
        { _id: existing.technicianId, availableBalancePaise: { $gte: grossPaise } },
        [
          {
            $set: {
              availableBalancePaise: { $subtract: ["$availableBalancePaise", grossPaise] },
              inTransitPaise: { $add: [{ $ifNull: ["$inTransitPaise", 0] }, grossPaise] },
              walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
            },
          },
        ],
        { updatePipeline: true, session, returnDocument: "after" }
      );
      if (!moved) {
        const err = new Error("Insufficient available balance to re-reserve payout");
        err.statusCode = 409;
        throw err;
      }

      const [created] = await WithdrawalRequest.create(
        [
          {
            technicianId: existing.technicianId,
            amount: paiseToRupees(grossPaise),
            amountPaise: grossPaise,
            requestedAmountPaise: grossPaise,
            commissionDeductionPaise: existing.commissionDeductionPaise || 0,
            penaltyDeductionPaise: existing.penaltyDeductionPaise || 0,
            penaltyCaseId: existing.penaltyCaseId || null,
            penaltyReason: existing.penaltyReason || null,
            penaltyRecoveryMode: existing.penaltyRecoveryMode || "wallet_debit",
            otherDeductionsPaise: existing.otherDeductionsPaise || 0,
            otherDeductionsReason: existing.otherDeductionsReason || null,
            netPayoutAmountPaise: netPaise,
            origin: "admin_direct",
            status: "approved",
            approvedAt: new Date(),
            approvedBy: req.user.userId,
            replacesWithdrawalId: existing._id,
            initiatedBy: { actorType: "admin", actorId: existing.revertedBy || req.user.userId },
            adminNote: note || `Re-pay replacement for reverted withdrawal #${existing._id}`,
          },
        ],
        { session }
      );
      replacement = created;

      await WalletTransaction.create(
        [
          {
            technicianId: existing.technicianId,
            amountPaise: grossPaise,
            amount: paiseToRupees(grossPaise),
            type: "debit",
            source: "withdraw",
            withdrawalId: created._id,
            idempotencyKey: `withdrawal:${created._id}`,
            note: `Re-reserved for replacement payout #${created._id} (replacing #${existing._id})`,
          },
        ],
        { session }
      );
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_REPAY_APPROVED",
      targetType: "WithdrawalRequest",
      targetId: replacement._id,
      after: { replacesWithdrawalId: existing._id, grossPaise, status: "approved" },
      reason: note || null,
    });

    return res.status(201).json({
      success: true,
      message: "Replacement withdrawal approved and reserved. Transfer offline and mark paid with UTR.",
      result: { withdrawal: replacement },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

/**
 * Release a failed/reverted withdrawal to available balance cleanly with a second approval.
 * Moves any residual inTransitPaise back if still held, or finalizes the release audit state.
 */
export const releaseFailedWithdrawalToAvailable = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);
    const { note } = req.body || {};
    const existing = await WithdrawalRequest.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }
    if (existing.status !== "failed") {
      return res.status(409).json({
        success: false,
        message: `Only failed/reverted withdrawals can be finalized as released (current: '${existing.status}')`,
      });
    }
    if (existing.releasedAt) {
      return res.status(200).json({
        success: true,
        message: "Withdrawal already released to available balance.",
        result: { withdrawalId: existing._id, releasedAt: existing.releasedAt },
      });
    }

    if (!ownerMayActAlone(req)) {
      assertDistinctActors(
        [["Release Approver", req.user.userId, "Reverter", existing.revertedBy]],
        "Second approval required: the actor who reverted the payment cannot approve release-to-available"
      );
    }

    const updated = await WithdrawalRequest.findOneAndUpdate(
      { _id: existing._id, status: "failed", releasedAt: null },
      {
        $set: {
          releasedAt: new Date(),
          releasedBy: req.user.userId,
          releaseApprovedBy: req.user.userId,
          decisionNote: note || "Confirmed released to technician available balance",
        },
      },
      { returnDocument: "after" }
    );

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_RELEASED_TO_AVAILABLE",
      targetType: "WithdrawalRequest",
      targetId: existing._id,
      after: { releasedAt: updated.releasedAt },
      reason: note || null,
    });

    return res.status(200).json({
      success: true,
      message: "Failed withdrawal finalized as released to available balance.",
      result: { withdrawal: updated },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

/**
 * @desc  Revert a wrongly-recorded manual payment (bounced transfer or data
 *        entry error). paid -> failed (with REVERTED markers; no new status).
 *        Append-only: existing ledger/wallet rows are NEVER edited or deleted.
 *        Owner role only. Idempotent.
 */
export const revertPaidWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);
    if (req.user?.role !== "Owner") {
      return res.status(403).json({
        success: false,
        message: "Only Owner can revert a recorded payment.",
      });
    }

    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A revert reason of at least 5 characters is required.",
      });
    }
    const bankReturnUtr =
      req.body?.bankReturnUtr != null ? normalizeUtr(req.body.bankReturnUtr) : null;

    const existing = await WithdrawalRequest.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    // Idempotency: already reverted → return existing, write nothing.
    if (existing.status === "failed" && existing.revertedBy) {
      return res.status(200).json({
        success: true,
        message: "Withdrawal already reverted (idempotent).",
        result: {
          withdrawalId: existing._id,
          status: existing.status,
          failureReason: existing.failureReason || null,
          revertedAt: existing.revertedAt || null,
        },
      });
    }
    if (existing.status !== "paid") {
      return res.status(400).json({
        success: false,
        message: `Only paid withdrawals can be reverted (current: "${existing.status}").`,
      });
    }

    const grossPaise = toPaise(
      existing.requestedAmountPaise ?? existing.amountPaise ?? rupeesToPaise(existing.amount)
    );
    const netPaise = toPaise(existing.netPayoutAmountPaise ?? grossPaise);
    const commissionPaise = toPaise(existing.commissionDeductionPaise || 0);
    const penaltyPaise = toPaise(existing.penaltyDeductionPaise || 0);
    const penaltyRecoveryMode = existing.penaltyRecoveryMode || "wallet_debit";

    const ip = req.ip || null;
    let reverted = null;
    let revertCreditedWallet = true;

    await session.withTransaction(async () => {
      reverted = await WithdrawalRequest.findOneAndUpdate(
        { _id: existing._id, status: "paid" },
        {
          $set: {
            status: "failed",
            failedAt: new Date(),
            revertedAt: new Date(),
            revertedBy: req.user.userId,
            failureReason: `REVERTED: ${reason}`,
            decisionNote: `Payment record reverted by Owner: ${reason}`,
          },
        },
        { session, returnDocument: "after" }
      );
      if (!reverted) {
        const err = new Error("Withdrawal is no longer paid (concurrent change). Refresh and retry.");
        err.statusCode = 409;
        throw err;
      }

      // Admin "record payment" entries: was the amount actually taken from
      // the wallet? (Older entries have no flag: read their ledger row.)
      const isManualRecord = existing.payoutProvider === "manual_record";
      let manualWalletDeducted = true;
      let manualLegacy = false;
      if (isManualRecord) {
        if (typeof existing.walletDeducted === "boolean") {
          manualWalletDeducted = existing.walletDeducted;
        } else {
          manualLegacy = true;
          const recordRow = await WalletTransaction.findOne({ idempotencyKey: `manual-record:${existing._id}` })
            .select("netAmountPaise")
            .session(session)
            .lean();
          manualWalletDeducted = Boolean(recordRow && Number(recordRow.netAmountPaise) < 0);
        }
      }

      revertCreditedWallet = manualWalletDeducted;
      if (manualWalletDeducted) {
        // Restore spendable balance (full gross) and unwind lifetime (net),
        // guarded so lifetime never goes negative; bump walletVersion.
        // Older manual records never added to lifetime-withdrawn, so for them
        // lifetime is reduced only as far as zero instead of being required.
        const wallet = await TechnicianProfile.findOneAndUpdate(
          manualLegacy
            ? { _id: existing.technicianId }
            : { _id: existing.technicianId, lifetimeWithdrawnPaise: { $gte: netPaise } },
          [
            {
              $set: {
                availableBalancePaise: { $add: ["$availableBalancePaise", grossPaise] },
                lifetimeWithdrawnPaise: manualLegacy
                  ? { $max: [0, { $subtract: [{ $ifNull: ["$lifetimeWithdrawnPaise", 0] }, netPaise] }] }
                  : { $subtract: ["$lifetimeWithdrawnPaise", netPaise] },
                walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
              },
            },
          ],
          { updatePipeline: true, session, returnDocument: "after" }
        );
        if (!wallet) {
          const err = new Error(
            "Lifetime-withdrawn mismatch: cannot unwind this payout cleanly. Escalate to engineering — do not retry blindly."
          );
          err.statusCode = 409;
          throw err;
        }

        // The credit back to the wallet gets its own history row, so the
        // technician's balance change is always explained.
        try {
          await WalletTransaction.create(
            [
              {
                technicianId: existing.technicianId,
                amountPaise: grossPaise,
                amount: paiseToRupees(grossPaise),
                type: "credit",
                source: "withdraw",
                entryType: "PAYOUT_REVERSAL",
                direction: "CREDIT",
                grossAmountPaise: grossPaise,
                commissionAmountPaise: 0,
                gstAmountPaise: 0,
                netAmountPaise: grossPaise,
                balanceAfterPaise:
                  (Math.round(wallet.availableBalancePaise) || 0) -
                  (Math.round(wallet.outstandingDuesPaise) || 0),
                referenceId: existing.utr || existing.payoutReference || existing.payoutCode || null,
                withdrawalId: existing._id,
                idempotencyKey: `withdrawal-payout-reversal:${existing._id}`,
                note: `Payout reverted: ${reason}`,
                reasonNote: `Payout #${existing.payoutCode || existing._id} reverted, amount returned to wallet (${reason})`,
                createdBy: {
                  actorType: "ADMIN",
                  actorId: req.user.userId,
                  label: req.user.role || "Owner",
                },
              },
            ],
            { session }
          );
        } catch (creditErr) {
          if (creditErr?.code !== 11000) throw creditErr;
        }
      }

      // Reverse the deduction debits with NEW credit rows (originals kept).
      if (commissionPaise > 0) {
        try {
          await WalletTransaction.create(
            [
              {
                technicianId: existing.technicianId,
                amountPaise: commissionPaise,
                amount: paiseToRupees(commissionPaise),
                type: "credit",
                source: "adjustment",
                withdrawalId: existing._id,
                idempotencyKey: `withdrawal-commission-reversal:${existing._id}`,
                note: `Commission reversal for reverted withdrawal #${existing._id}: ${reason}`,
              },
            ],
            { session }
          );
        } catch (creditErr) {
          if (creditErr?.code !== 11000) throw creditErr;
        }
      }
      if (penaltyPaise > 0 && penaltyRecoveryMode === "dues_recovery") {
        if (!existing.penaltyCaseId) {
          const err = new Error(
            "Penalty recovery withdrawal is missing its penalty case. Escalate to engineering."
          );
          err.statusCode = 409;
          throw err;
        }

        const restoredCase = await Report.findOneAndUpdate(
          {
            _id: existing.penaltyCaseId,
            penaltyStatus: "applied",
            payoutRecoveryWithdrawalId: existing._id,
            payoutRecoveredPaise: { $gte: penaltyPaise },
          },
          {
            $inc: {
              penaltyDuesPaise: penaltyPaise,
              payoutRecoveredPaise: -penaltyPaise,
            },
            $set: {
              payoutRecoveryWithdrawalId: null,
              payoutRecoveredAt: null,
            },
          },
          { session, returnDocument: "after" }
        );
        if (!restoredCase) {
          const err = new Error(
            "Penalty case recovery link is no longer valid. Reconcile this reversal manually."
          );
          err.statusCode = 409;
          throw err;
        }

        const duesRestored = await TechnicianProfile.findOneAndUpdate(
          { _id: existing.technicianId },
          {
            $inc: { outstandingDuesPaise: penaltyPaise, walletVersion: 1 },
          },
          { session, returnDocument: "after" }
        );
        if (!duesRestored) {
          const err = new Error(
            "Technician profile not found while restoring penalty dues."
          );
          err.statusCode = 404;
          throw err;
        }
      } else if (penaltyPaise > 0) {
        try {
          await WalletTransaction.create(
            [
              {
                technicianId: existing.technicianId,
                amountPaise: penaltyPaise,
                amount: paiseToRupees(penaltyPaise),
                type: "credit",
                source: "penalty",
                withdrawalId: existing._id,
                idempotencyKey: `withdrawal-penalty-reversal:${existing._id}`,
                note: `Penalty reversal for reverted withdrawal #${existing._id}: ${reason}`,
              },
            ],
            { session }
          );
        } catch (creditErr) {
          if (creditErr?.code !== 11000) throw creditErr;
        }
      }

      // NEW compensating ledger entry; the original technician_payout row is kept.
      const reversal = await postLedgerEntry({
        type: "technician_payout_reversal",
        direction: "credit",
        amountPaise: netPaise,
        idempotencyKey: `payout:${existing._id}:technician-payout-reversal`,
        refs: { withdrawalId: existing._id, technicianId: existing.technicianId },
        providerReference: bankReturnUtr || existing.utr || null,
        description: "Reversal of wrongly-recorded manual payout (funds returned to wallet)",
        session,
      });
      if (!reversal.created) {
        const err = new Error("Reversal ledger entry already exists for this withdrawal.");
        err.statusCode = 409;
        throw err;
      }
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "PAYOUT_REVERTED",
      targetType: "WithdrawalRequest",
      targetId: reverted._id,
      before: { status: "paid", utr: existing.utr || null },
      after: {
        status: "failed",
        reason,
        bankReturnUtr,
        penaltyRecoveryMode,
        penaltyRestoredPaise:
          penaltyRecoveryMode === "dues_recovery" ? penaltyPaise : 0,
      },
      reason,
      metadata: { ip },
    });

    try {
      const revertTitle = "Payout record corrected";
      const revertBody = revertCreditedWallet
        ? `Your payout record of ₹${paiseToRupees(netPaise).toFixed(2)} was corrected by Admin and the amount has been returned to your wallet. Reason: ${reason}.`
        : `Your payout record of ₹${paiseToRupees(netPaise).toFixed(2)} was corrected by Admin. It was not taken from your wallet, so your balance is unchanged. Reason: ${reason}.`;
      const revertData = { type: "PAYOUT_REVERTED", withdrawalId: String(existing._id) };
      await Notification.create({
        recipientId: existing.technicianId,
        recipientType: "technician",
        eventType: "WITHDRAWAL_FAILED",
        title: revertTitle,
        body: revertBody,
        data: revertData,
        category: "finance",
      });
      await sendPushNotification(
        String(existing.technicianId),
        {
          title: revertTitle,
          body: revertBody,
          data: revertData,
        },
        { recipientType: "technician" }
      ).catch(() => {});
    } catch (notifyErr) {
      console.warn("[revertPaidWithdrawal] technician notify failed:", notifyErr.message);
    }

    return res.status(200).json({
      success: true,
      message: revertCreditedWallet
        ? "Payment record reverted; amount returned to wallet."
        : "Payment record reverted. It was never deducted from the wallet, so the balance is unchanged.",
      result: {
        withdrawalId: reverted._id,
        status: reverted.status,
        refundedToWalletPaise: grossPaise,
        refundedToWallet: paiseToRupees(grossPaise),
      },
    });
  } catch (error) {
    console.error("revertPaidWithdrawal Error:", error);
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Concurrent revert detected. Refresh the withdrawal and retry.",
      });
    }
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};




/**
 * @desc  Auto-payout monitoring summary — counts + amounts for the admin
 *        dashboard (all-time / today / in-flight).
 */
export const getAutoPayoutSummary = async (req, res) => {
  try {
    ensureAdmin(req);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const inFlightStatuses = ["pending", "requested", "approved", "processing"];

    const [totalAutoPayouts, todayAutoPayouts, pendingAutoPayouts, paidAgg, todayPaidAgg, totalAutoAmountAgg] =
      await Promise.all([
        WithdrawalRequest.countDocuments({ origin: "auto" }),
        WithdrawalRequest.countDocuments({ origin: "auto", createdAt: { $gte: today } }),
        WithdrawalRequest.countDocuments({ origin: "auto", status: { $in: inFlightStatuses } }),
        WithdrawalRequest.aggregate([
          { $match: { origin: "auto", status: "paid" } },
          {
            $group: {
              _id: null,
              totalPaise: { $sum: { $ifNull: ["$amountPaise", { $multiply: ["$amount", 100] }] } },
            },
          },
        ]),
        WithdrawalRequest.aggregate([
          { $match: { origin: "auto", status: "paid", createdAt: { $gte: today } } },
          {
            $group: {
              _id: null,
              totalPaise: { $sum: { $ifNull: ["$amountPaise", { $multiply: ["$amount", 100] }] } },
            },
          },
        ]),
        WithdrawalRequest.aggregate([
          { $match: { origin: "auto", status: { $in: ["paid", ...inFlightStatuses] } } },
          {
            $group: {
              _id: null,
              totalPaise: { $sum: { $ifNull: ["$amountPaise", { $multiply: ["$amount", 100] }] } },
            },
          },
        ]),
      ]);

    const totalAmountPaidPaise = paidAgg[0]?.totalPaise || 0;
    const todayAmountPaidPaise = todayPaidAgg[0]?.totalPaise || 0;
    const totalAutoAmountPaise = totalAutoAmountAgg[0]?.totalPaise || 0;

    const config = await getAutoPayoutConfig();

    res.json({
      success: true,
      result: {
        // Statistics cover legacy `origin: "auto"` records only; execution is
        // permanently disabled in manual-NEFT mode.
        manualOnly: true,
        deprecated: true,
        deprecationMessage:
          "Automatic payouts are permanently disabled. Statistics only cover legacy origin=\"auto\" records; use the manual payout queue for new payouts.",
        autoPayoutExecutionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
        totalAutoPayouts,
        todayAutoPayouts,
        pendingAutoPayouts,
        totalAmountPaid: paiseToRupees(totalAmountPaidPaise),
        totalAmountPaidPaise,
        todayAmountPaid: paiseToRupees(todayAmountPaidPaise),
        todayAmountPaidPaise,
        totalAutoAmount: paiseToRupees(totalAutoAmountPaise),
        totalAutoAmountPaise,
        config: {
          autoPayoutEnabled: config.autoPayoutEnabled,
          autoPayoutThreshold: paiseToRupees(config.autoPayoutThresholdPaise),
          autoPayoutThresholdPaise: config.autoPayoutThresholdPaise,
          minimumMaintenance: paiseToRupees(config.minimumMaintenancePaise),
          minimumMaintenancePaise: config.minimumMaintenancePaise,
          autoPayoutCronExpression: config.autoPayoutCronExpression,
        },
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc  Read global auto-payout configuration (GlobalSetting + env fallbacks).
 */
export const getAutoPayoutSettings = async (req, res) => {
  try {
    ensureAdmin(req);

    const config = await getAutoPayoutConfig();

    res.json({
      success: true,
      result: {
        autoPayoutExecutionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
        autoPayoutEnabled: config.autoPayoutEnabled,
        autoPayoutThreshold: paiseToRupees(config.autoPayoutThresholdPaise),
        autoPayoutThresholdPaise: config.autoPayoutThresholdPaise,
        minimumMaintenance: paiseToRupees(config.minimumMaintenancePaise),
        minimumMaintenancePaise: config.minimumMaintenancePaise,
        autoPayoutCronExpression: config.autoPayoutCronExpression,
        minWithdrawalAmount: paiseToRupees(config.minWithdrawalAmountPaise),
        minWithdrawalAmountPaise: config.minWithdrawalAmountPaise,
        maxWithdrawalAmount: paiseToRupees(config.maxWithdrawalAmountPaise),
        maxWithdrawalAmountPaise: config.maxWithdrawalAmountPaise,
        withdrawalCooldownDays: config.withdrawalCooldownDays,
        dualApprovalThreshold: paiseToRupees(config.dualApprovalThresholdPaise),
        dualApprovalThresholdPaise: config.dualApprovalThresholdPaise,
        deprecatedAutoPayoutFields: [
          "autoPayoutEnabled",
          "autoPayoutThreshold",
          "autoPayoutThresholdPaise",
          "autoPayoutCronExpression",
        ],
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc  Update global auto-payout configuration.
 *        Body: { enabled?, threshold?, minimumMaintenance?, autoPayoutCronExpression?, minWithdrawalAmount?, maxWithdrawalAmount?, withdrawalCooldownDays?, dualApprovalThreshold? }
 *        Values persist in GlobalSetting and take effect live.
 */
export const updateAutoPayoutSettings = async (req, res) => {
  try {
    ensureAdmin(req);

    const {
      enabled,
      threshold,
      minimumMaintenance,
      autoPayoutCronExpression,
      minWithdrawalAmount,
      maxWithdrawalAmount,
      withdrawalCooldownDays,
      dualApprovalThreshold,
    } = req.body || {};

    const updates = {};
    if (enabled !== undefined) {
      if (typeof enabled !== "boolean") {
        return res.status(400).json({ success: false, message: "enabled must be a boolean" });
      }
      updates.autoPayoutEnabled = enabled;
    }
    if (threshold !== undefined) {
      const thresholdPaise = toPaise(threshold * 100);
      if (!Number.isFinite(thresholdPaise) || thresholdPaise < 10000) {
        return res.status(400).json({ success: false, message: "threshold must be at least ₹100" });
      }
      updates.autoPayoutThresholdPaise = thresholdPaise;
    }
    if (minimumMaintenance !== undefined) {
      const maintenancePaise = toPaise(minimumMaintenance * 100);
      if (!Number.isFinite(maintenancePaise) || maintenancePaise < 0) {
        return res.status(400).json({ success: false, message: "minimumMaintenance must be >= 0" });
      }
      updates.minimumMaintenancePaise = maintenancePaise;
    }
    if (autoPayoutCronExpression !== undefined && String(autoPayoutCronExpression).trim()) {
      updates.autoPayoutCronExpression = String(autoPayoutCronExpression).trim();
    }
    if (minWithdrawalAmount !== undefined) {
      const minPaise = toPaise(minWithdrawalAmount * 100);
      if (!Number.isFinite(minPaise) || minPaise < 0) {
        return res.status(400).json({ success: false, message: "minWithdrawalAmount must be >= 0" });
      }
      const maxPaise = toPaise(
        (updates.maxWithdrawalAmountPaise ?? (await getAutoPayoutConfig()).maxWithdrawalAmountPaise)
      );
      if (maxPaise != null && minPaise > maxPaise) {
        return res.status(400).json({ success: false, message: "minWithdrawalAmount must be <= maxWithdrawalAmount" });
      }
      updates.minWithdrawalAmountPaise = minPaise;
    }
    if (maxWithdrawalAmount !== undefined) {
      const maxPaise = toPaise(maxWithdrawalAmount * 100);
      if (!Number.isFinite(maxPaise) || maxPaise < 10000) {
        return res.status(400).json({ success: false, message: "maxWithdrawalAmount must be at least ₹100" });
      }
      const minPaise = toPaise(
        (updates.minWithdrawalAmountPaise ?? (await getAutoPayoutConfig()).minWithdrawalAmountPaise)
      );
      if (minPaise != null && maxPaise < minPaise) {
        return res.status(400).json({ success: false, message: "maxWithdrawalAmount must be >= minWithdrawalAmount" });
      }
      updates.maxWithdrawalAmountPaise = maxPaise;
    }
    if (withdrawalCooldownDays !== undefined) {
      const days = Number(withdrawalCooldownDays);
      if (!Number.isFinite(days) || days < 0) {
        return res.status(400).json({ success: false, message: "withdrawalCooldownDays must be >= 0" });
      }
      updates.withdrawalCooldownDays = days;
    }
    if (dualApprovalThreshold !== undefined) {
      const dualPaise = toPaise(dualApprovalThreshold * 100);
      if (!Number.isFinite(dualPaise) || dualPaise < 0) {
        return res.status(400).json({ success: false, message: "dualApprovalThreshold must be >= 0" });
      }
      updates.dualApprovalThresholdPaise = dualPaise;
    }

    const config = await setAutoPayoutConfig(updates, req.user);

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "AUTO_PAYOUT_SETTINGS_UPDATED",
      targetType: "GlobalSetting",
      targetId: null,
      after: updates,
      reason: req.body.reason || null,
    });

    res.json({
      success: true,
      message: "Payout settings updated successfully",
      result: {
        autoPayoutExecutionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
        autoPayoutEnabled: config.autoPayoutEnabled,
        autoPayoutThreshold: paiseToRupees(config.autoPayoutThresholdPaise),
        autoPayoutThresholdPaise: config.autoPayoutThresholdPaise,
        minimumMaintenance: paiseToRupees(config.minimumMaintenancePaise),
        minimumMaintenancePaise: config.minimumMaintenancePaise,
        autoPayoutCronExpression: config.autoPayoutCronExpression,
        minWithdrawalAmount: paiseToRupees(config.minWithdrawalAmountPaise),
        minWithdrawalAmountPaise: config.minWithdrawalAmountPaise,
        maxWithdrawalAmount: paiseToRupees(config.maxWithdrawalAmountPaise),
        maxWithdrawalAmountPaise: config.maxWithdrawalAmountPaise,
        withdrawalCooldownDays: config.withdrawalCooldownDays,
        dualApprovalThreshold: paiseToRupees(config.dualApprovalThresholdPaise),
        dualApprovalThresholdPaise: config.dualApprovalThresholdPaise,
        deprecatedAutoPayoutFields: [
          "autoPayoutEnabled",
          "autoPayoutThreshold",
          "autoPayoutThresholdPaise",
          "autoPayoutCronExpression",
        ],
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * 🔧 Admin manual "Send Money" — configurable dual-approval threshold.
 * Below the threshold the payout is released immediately via the shared
 * engine (no second admin needed). At/above the threshold it is parked in
 * status `requested` with `requiresApproval:true` and must be confirmed by a
 * second admin via `approveAdminManualPayout`.
 *
 * The threshold lives in GlobalSetting under the same canonical key written
 * by the admin settings endpoint (`payout.dualApprovalThresholdPaise`), so
 * the configured value actually controls manual payouts. The pre-unification
 * key (`payout.adminManualDualApprovalPaise`) is still read as a fallback for
 * deployments that set it directly.
 * Default: ₹10,000 (1,000,000 paise).
 */
const getAdminManualDualApprovalPaise = async () => {
  const [canonical, legacy] = await Promise.all([
    GlobalSetting.findOne({ key: "payout.dualApprovalThresholdPaise" }).lean(),
    GlobalSetting.findOne({ key: "payout.adminManualDualApprovalPaise" }).lean(),
  ]);
  const v = canonical?.value ?? legacy?.value;
  if (v == null) return DEFAULT_DUAL_APPROVAL_THRESHOLD_PAISE;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? toPaise(n) : DEFAULT_DUAL_APPROVAL_THRESHOLD_PAISE;
};

export const adminManualPayoutToTechnician = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);
    const {
      technicianId: bodyTechnicianId,
      amount,
      amountPaise,
      reason,
      clientIdempotencyKey,
    } = req.body || {};
    const technicianId = req.params.technicianId || bodyTechnicianId;

    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required" });
    }
    const amountPaiseNum = toPaise(amountPaise ?? rupeesToPaise(amount));
    if (amountPaiseNum == null || amountPaiseNum <= 0) {
      return res.status(400).json({ success: false, message: "Invalid amount" });
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json({ success: false, message: "A reason/note is required for manual payouts" });
    }

    const tech = await TechnicianProfile.findById(technicianId);
    if (!tech) {
      return res.status(404).json({ success: false, message: "Technician not found" });
    }

    // Admin-direct payouts follow the same global payout policy as
    // technician-requested withdrawals. The per-technician maintenance
    // override is legacy and must not override the global floor.
    const autoConfig = await getAutoPayoutConfig();
    const minWithdrawalPaise = Math.max(
      0,
      toPaise(autoConfig.minWithdrawalAmountPaise ?? 0)
    );
    if (amountPaiseNum < minWithdrawalPaise) {
      return res.status(400).json({
        success: false,
        message: `Amount is below the minimum withdrawal of ₹${paiseToRupees(minWithdrawalPaise).toFixed(2)}.`,
      });
    }
    const maxWithdrawalPaise = toPaise(autoConfig.maxWithdrawalAmountPaise);
    if (amountPaiseNum > maxWithdrawalPaise) {
      return res.status(400).json({
        success: false,
        message: `Amount exceeds the maximum withdrawal limit of ₹${paiseToRupees(maxWithdrawalPaise).toFixed(2)} per request.`,
      });
    }
    const maintenanceFloorPaise = Math.max(
      0,
      toPaise(autoConfig.minimumMaintenancePaise ?? 0)
    );
    const { availablePaise, lienPaise, withdrawablePaise: maxWithdrawablePaise } = getTechnicianWithdrawableSummary(tech, maintenanceFloorPaise);
    if (amountPaiseNum > maxWithdrawablePaise) {
      return res.status(400).json({
        success: false,
        message:
          lienPaise > 0
            ? `Amount exceeds the withdrawable balance of ₹${paiseToRupees(maxWithdrawablePaise).toFixed(2)} (₹${paiseToRupees(lienPaise).toFixed(2)} held as dispute lien).`
            : maintenanceFloorPaise > 0
            ? `Amount exceeds the withdrawable balance of ₹${paiseToRupees(maxWithdrawablePaise).toFixed(2)} (maintenance floor ₹${paiseToRupees(maintenanceFloorPaise).toFixed(2)} must remain).`
            : `Amount exceeds the available balance of ₹${paiseToRupees(maxWithdrawablePaise).toFixed(2)}.`,
      });
    }

    // Same eligibility gates as mark-paid: complaint block, outstanding
    // dues, verified + fingerprinted bank details.
    try {
      await assertManualPayable(technicianId);
    } catch (gateErr) {
      return res.status(gateErr.statusCode || 422).json({ success: false, message: gateErr.message });
    }

    if ((tech.availableBalancePaise ?? 0) < amountPaiseNum) {
      return res.status(400).json({ success: false, message: "Insufficient technician balance" });
    }

    // No other active payout (unique partial index backs this up too).
    const inProgress = await WithdrawalRequest.findOne({
      technicianId,
      status: {
        $in: ["pending", "requested", "approved", "processing", "manual_review"],
      },
    })
      .select("_id status")
      .lean();
    if (inProgress) {
      return res.status(409).json({
        success: false,
        message: "Technician already has a payout in progress or under review.",
        result: { withdrawalId: inProgress._id, status: inProgress.status },
      });
    }

    const dualThreshold = await getAdminManualDualApprovalPaise();
    const needsDual = amountPaiseNum >= dualThreshold;

    // Reserve + request + debit atomically in ONE transaction (Stage 1 fix:
    // previously these passed {session} without withTransaction, so a crash
    // between reserve and create left the balance frozen).
    let withdrawal;
    try {
      await session.withTransaction(async () => {
        const reserved = await TechnicianProfile.findOneAndUpdate(
          { _id: technicianId, availableBalancePaise: { $gte: amountPaiseNum } },
          [
            {
              $set: {
                availableBalancePaise: { $subtract: ["$availableBalancePaise", amountPaiseNum] },
                inTransitPaise: { $add: ["$inTransitPaise", amountPaiseNum] },
                walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
              },
            },
          ],
          { updatePipeline: true, returnDocument: "after", session }
        );
        if (!reserved) {
          const err = new Error("Insufficient technician balance");
          err.statusCode = 400;
          throw err;
        }

        const payoutCode = generatePayoutCode();

        [withdrawal] = await WithdrawalRequest.create(
          [
            {
              technicianId,
              payoutCode,
              amount: paiseToRupees(amountPaiseNum),
              amountPaise: amountPaiseNum,
              requestedAmountPaise: amountPaiseNum,
              netPayoutAmountPaise: amountPaiseNum,
              status: needsDual ? "requested" : "approved",
              origin: "admin_direct",
              requiresApproval: needsDual,
              approvedBy: needsDual ? null : req.user.userId,
              approvedAt: needsDual ? null : new Date(),
              decidedAt: needsDual ? null : new Date(),
              decidedBy: needsDual ? null : req.user.userId,
              initiatedBy: { actorType: "admin", actorId: req.user.userId },
              // Omitted (undefined) when no key was sent — see the schema
              // note: explicit null collides across keyless requests.
              clientIdempotencyKey: clientIdempotencyKey || undefined,
              adminNote: reason,
            },
          ],
          { session }
        );

        const postHoldNetBalance =
          (Math.round(reserved.availableBalancePaise) || 0) -
          (Math.round(reserved.outstandingDuesPaise) || 0);
        const manualHoldNote = `Admin manual payout reserve #${withdrawal._id}`;

        await WalletTransaction.create(
          [
            {
              technicianId,
              amountPaise: amountPaiseNum,
              amount: paiseToRupees(amountPaiseNum),
              type: "debit",
              source: "withdraw",
              entryType: "PAYOUT_HOLD",
              direction: "DEBIT",
              grossAmountPaise: amountPaiseNum,
              commissionAmountPaise: 0,
              gstAmountPaise: 0,
              netAmountPaise: -amountPaiseNum,
              balanceAfterPaise: postHoldNetBalance,
              referenceId: payoutCode,
              withdrawalId: withdrawal._id,
              idempotencyKey: `withdrawal:${withdrawal._id}`,
              note: manualHoldNote,
              reasonNote: `${manualHoldNote} (${reason})`,
              createdBy: {
                actorType: "ADMIN",
                actorId: req.user.userId,
                label: req.user.role || "Owner",
              },
            },
          ],
          { session }
        );
      });
    } catch (createErr) {
      // Transaction aborted atomically — no manual rollback needed. A
      // concurrent active payout trips the unique partial index.
      if (createErr?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "Technician already has a payout in progress or under review.",
        });
      }
      throw createErr;
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ADMIN_MANUAL_PAYOUT_REQUESTED",
      targetType: "WithdrawalRequest",
      targetId: withdrawal._id,
      after: {
        amountPaise: amountPaiseNum,
        origin: "admin_direct",
        needsDualApproval: needsDual,
        reason,
      },
    });

    // High-value → wait for a second admin's approval.
    if (needsDual) {
      return res.status(200).json({
        success: true,
        message: "High-value manual payout requires a second admin approval.",
        result: {
          withdrawalId: withdrawal._id,
          status: "requested",
          needsSecondApproval: true,
        },
      });
    }

    // Stage 1 manual flow: below-threshold payouts are pre-approved here; the
    // admin transfers the money offline, then records it via mark-paid.
    // NO automated provider call.
    return res.status(201).json({
      success: true,
      message: "Manual payout recorded as approved. Transfer the amount offline, then mark it paid with the bank UTR.",
      result: {
        withdrawalId: withdrawal._id,
        status: "approved",
        amount: paiseToRupees(amountPaiseNum),
        amountPaise: amountPaiseNum,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

/**
 * Record an offline / manual payment entry made by the Owner directly in the
 * dashboard without requiring a technician withdrawal request. Strictly
 * bookkeeping — no gateway or automated money transfer happens here.
 */
export const recordOfflineTechnicianPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    ensureAdmin(req);
    const {
      technicianId: bodyTechnicianId,
      amount,
      amountPaise,
      paymentMethod = "UPI",
      paymentDate,
      referenceNumber,
      status = "paid",
      notes,
      deductFromWallet = true,
      clientIdempotencyKey,
    } = req.body || {};

    const technicianId = req.params.technicianId || bodyTechnicianId;
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required" });
    }

    const amountPaiseNum = toPaise(amountPaise ?? rupeesToPaise(amount));
    if (amountPaiseNum == null || amountPaiseNum <= 0) {
      return res.status(400).json({ success: false, message: "Enter a valid payment amount greater than 0" });
    }

    const normalizedMethod = String(paymentMethod || "UPI").trim().toUpperCase();
    const allowedMethods = new Set(["UPI", "NEFT", "IMPS", "RTGS", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"]);
    const payoutMode = allowedMethods.has(normalizedMethod) ? normalizedMethod : "OTHER";

    const normalizedStatus = String(status || "paid").trim().toLowerCase();
    if (!["paid", "pending"].includes(normalizedStatus)) {
      return res.status(400).json({ success: false, message: "status must be 'paid' or 'pending'" });
    }
    const targetStatus = normalizedStatus === "paid" ? "paid" : "approved";

    const parsedDate = paymentDate ? new Date(paymentDate) : new Date();
    const effectiveDate = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();
    const cleanRef = String(referenceNumber || "").trim() || null;
    const cleanNote = String(notes || "").trim() || `Manual payment entry (${payoutMode})`;

    const tech = await TechnicianProfile.findById(technicianId);
    if (!tech) {
      return res.status(404).json({ success: false, message: "Technician not found" });
    }

    // Same form submitted twice (double click / network retry): answer with
    // the entry already recorded instead of failing on the unique key.
    if (clientIdempotencyKey) {
      const replay = await WithdrawalRequest.findOne({ clientIdempotencyKey: String(clientIdempotencyKey) })
        .select("_id payoutCode status amountPaise payoutMode payoutReference paidAt createdAt walletDeducted technicianId")
        .lean();
      if (replay) {
        if (String(replay.technicianId) !== String(technicianId)) {
          return res.status(409).json({ success: false, message: "This payment form was already used for another technician. Reopen the form and try again." });
        }
        return res.status(200).json({
          success: true,
          message: "Manual payment entry already recorded",
          result: {
            withdrawalId: replay._id,
            payoutCode: replay.payoutCode,
            status: replay.status,
            amount: paiseToRupees(replay.amountPaise),
            amountPaise: replay.amountPaise,
            paymentMethod: replay.payoutMode,
            paymentDate: replay.paidAt || replay.createdAt,
            referenceNumber: replay.payoutReference,
            walletDeducted: replay.walletDeducted !== false,
            replayed: true,
          },
        });
      }
    }

    const wantsDeduct = Boolean(deductFromWallet);
    // A pending entry is completed later with "mark paid", which settles the
    // amount from the technician's held (in-transit) balance. Without a hold
    // that step can never succeed, so pending always holds the money.
    if (targetStatus === "approved" && !wantsDeduct) {
      return res.status(400).json({
        success: false,
        message: "A pending payout must hold the amount from the wallet. Turn on \"Deduct from wallet\", or record it as paid without deduction.",
      });
    }
    if (targetStatus === "approved") {
      const inProgress = await WithdrawalRequest.findOne({
        technicianId,
        status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
      }).select("_id status payoutCode").lean();
      if (inProgress) {
        return res.status(409).json({
          success: false,
          message: `Technician already has a payout in progress (${inProgress.payoutCode || inProgress._id}, ${inProgress.status}). Complete or cancel it first, or record this one as paid.`,
          result: { withdrawalId: inProgress._id, status: inProgress.status },
        });
      }
    }

    let withdrawal = null;
    let walletDeducted = false;
    let balanceAfterPaise = Math.max(0, Number(tech?.availableBalancePaise) || 0);

    await session.withTransaction(async () => {
      const latestTech = await TechnicianProfile.findById(technicianId).session(session);
      const avail = Math.max(0, Number(latestTech?.availableBalancePaise) || 0);

      let updatedTech = latestTech;
      walletDeducted = false;
      if (wantsDeduct) {
        // Every rupee is tracked: if the wallet can't cover it, say so instead
        // of silently recording the payment without touching the wallet.
        if (avail < amountPaiseNum) {
          const err = new Error(
            `Wallet balance ₹${paiseToRupees(avail).toFixed(2)} is less than ₹${paiseToRupees(amountPaiseNum).toFixed(2)}. Lower the amount, or turn off "Deduct from wallet" to record it without a wallet deduction.`
          );
          err.statusCode = 400;
          throw err;
        }
        updatedTech = await TechnicianProfile.findOneAndUpdate(
          { _id: technicianId, availableBalancePaise: { $gte: amountPaiseNum } },
          [
            {
              $set:
                targetStatus === "paid"
                  ? {
                      // Paid now: money leaves the wallet and counts as withdrawn.
                      availableBalancePaise: { $subtract: ["$availableBalancePaise", amountPaiseNum] },
                      lifetimeWithdrawnPaise: { $add: [{ $ifNull: ["$lifetimeWithdrawnPaise", 0] }, amountPaiseNum] },
                      walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
                    }
                  : {
                      // Pending: hold it in transit until "mark paid".
                      availableBalancePaise: { $subtract: ["$availableBalancePaise", amountPaiseNum] },
                      inTransitPaise: { $add: [{ $ifNull: ["$inTransitPaise", 0] }, amountPaiseNum] },
                      walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
                    },
            },
          ],
          { updatePipeline: true, returnDocument: "after", session }
        );
        if (!updatedTech) {
          const err = new Error("Wallet balance changed while recording. Refresh and try again.");
          err.statusCode = 409;
          throw err;
        }
        walletDeducted = true;
      }

      const payoutCode = generatePayoutCode();
      const postBalance =
        (Math.round(updatedTech?.availableBalancePaise) || 0) -
        (Math.round(updatedTech?.outstandingDuesPaise) || 0);
      balanceAfterPaise = Math.max(0, Math.round(updatedTech?.availableBalancePaise) || 0);

      [withdrawal] = await WithdrawalRequest.create(
        [
          {
            technicianId,
            payoutCode,
            amount: paiseToRupees(amountPaiseNum),
            amountPaise: amountPaiseNum,
            requestedAmountPaise: amountPaiseNum,
            netPayoutAmountPaise: amountPaiseNum,
            status: targetStatus,
            origin: "admin_direct",
            requiresApproval: false,
            requestedAt: effectiveDate,
            approvedAt: effectiveDate,
            approvedBy: req.user.userId,
            decidedAt: effectiveDate,
            decidedBy: req.user.userId,
            paidAt: targetStatus === "paid" ? effectiveDate : null,
            processedAt: targetStatus === "paid" ? effectiveDate : null,
            paidBy: targetStatus === "paid" ? req.user.userId : null,
            payoutProvider: "manual_record",
            walletDeducted,
            payoutMode,
            payoutReference: cleanRef || payoutCode,
            adminNote: cleanNote,
            clientIdempotencyKey: clientIdempotencyKey || undefined,
            initiatedBy: { actorType: "admin", actorId: req.user.userId },
          },
        ],
        { session }
      );

      await WalletTransaction.create(
        [
          {
            technicianId,
            amountPaise: amountPaiseNum,
            amount: paiseToRupees(amountPaiseNum),
            type: "debit",
            source: "withdraw",
            entryType: targetStatus === "paid" ? "PAYOUT_SETTLED" : "PAYOUT_HOLD",
            direction: "DEBIT",
            grossAmountPaise: amountPaiseNum,
            commissionAmountPaise: 0,
            gstAmountPaise: 0,
            netAmountPaise: walletDeducted ? -amountPaiseNum : 0,
            balanceAfterPaise: postBalance,
            referenceId: cleanRef || payoutCode,
            withdrawalId: withdrawal._id,
            // Pending holds use the same key as every other payout hold.
            idempotencyKey: targetStatus === "paid" ? `manual-record:${withdrawal._id}` : `withdrawal:${withdrawal._id}`,
            note: cleanNote,
            reasonNote: targetStatus !== "paid"
              ? `Manual payout held, pending transfer (${payoutMode}${cleanRef ? `, Ref: ${cleanRef}` : ""})`
              : walletDeducted
              ? `Manual payout recorded (${payoutMode}${cleanRef ? `, Ref: ${cleanRef}` : ""})`
              : `Manual payout entry recorded without wallet deduction (${payoutMode}${cleanRef ? `, Ref: ${cleanRef}` : ""})`,
            createdBy: {
              actorType: "ADMIN",
              actorId: req.user.userId,
              label: req.user.role || "Owner",
            },
          },
        ],
        { session }
      );

      // Paid now: the money has left the platform, so it goes in the
      // platform ledger like every other completed payout (mark-paid does the
      // same for payouts completed later).
      if (targetStatus === "paid") {
        await postPayoutLedgerEntry({
          withdrawal: { _id: withdrawal._id, technicianId, amountPaise: amountPaiseNum },
          providerReference: cleanRef || withdrawal.payoutCode,
          session,
        });
      }
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ADMIN_MANUAL_PAYMENT_RECORDED",
      targetType: "WithdrawalRequest",
      targetId: withdrawal._id,
      after: {
        technicianId,
        amountPaise: amountPaiseNum,
        payoutMode,
        status: targetStatus,
        referenceNumber: cleanRef,
        walletDeducted,
      },
    }).catch(() => {});

    emitAdminDashboardEvent(SOCKET_EVENTS.WALLET_UPDATED, {
      action: "manual_payment_recorded",
      technicianId: String(technicianId),
      withdrawalId: String(withdrawal._id),
    });

    try {
      const notifDoc = await Notification.create({
        recipientType: "technician",
        recipientId: technicianId,
        title: targetStatus === "paid" ? "Payment recorded" : "Payout entry created",
        message:
          targetStatus === "paid"
            ? `₹${paiseToRupees(amountPaiseNum).toFixed(2)} payout (${payoutMode}) has been recorded${cleanRef ? ` (Ref: ${cleanRef})` : ""}.`
            : `₹${paiseToRupees(amountPaiseNum).toFixed(2)} payout entry (${payoutMode}) is pending settlement.`,
        eventType: targetStatus === "paid" ? "WITHDRAWAL_PAID" : "WITHDRAWAL_APPROVED",
        relatedEntityId: withdrawal._id,
        relatedEntityType: "WithdrawalRequest",
        metadata: {
          withdrawalId: String(withdrawal._id),
          amountPaise: amountPaiseNum,
          payoutMode,
          referenceNumber: cleanRef,
        },
      });
      const io = getIo();
      if (io) {
        io.to(SOCKET_ROOMS.TECHNICIAN(String(technicianId))).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
          notification: notifDoc.toObject ? notifDoc.toObject() : notifDoc,
        });
        io.to(SOCKET_ROOMS.TECHNICIAN(String(technicianId))).emit(SOCKET_EVENTS.WITHDRAWAL_STATE, {
          withdrawalId: String(withdrawal._id),
          status: targetStatus,
          amountPaise: amountPaiseNum,
        });
      }
      await sendPushNotification(
        String(technicianId),
        {
          title: notifDoc.title,
          body: notifDoc.message,
          data: {
            type: targetStatus === "paid" ? "WITHDRAWAL_PAID" : "WITHDRAWAL_APPROVED",
            withdrawalId: String(withdrawal._id),
          },
        },
        { recipientType: "technician" }
      ).catch(() => {});
    } catch {
      // Non-blocking notification delivery
    }

    return res.status(201).json({
      success: true,
      message: "Manual payment entry recorded successfully",
      result: {
        withdrawalId: withdrawal._id,
        payoutCode: withdrawal.payoutCode,
        status: targetStatus,
        amount: paiseToRupees(amountPaiseNum),
        amountPaise: amountPaiseNum,
        paymentMethod: payoutMode,
        paymentDate: effectiveDate,
        referenceNumber: withdrawal.payoutReference,
        walletDeducted,
        availableBalanceAfterPaise: balanceAfterPaise,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};



/**
 * 🛠️ Admin resolution of a legacy `manual_review` payout. Nothing runs
 * automatically and no provider is involved — the admin decides "complete"
 * (force paid, money confirmed via bank records) or "revert" (refund reserve).
 */
export const resolveManualReviewPayout = async (req, res) => {
  try {
    ensureAdmin(req);
    const { id } = req.params;
    const { decision } = req.body;
    if (!["complete", "revert"].includes(decision)) {
      return res.status(400).json({
        success: false,
        message: "decision must be 'complete' or 'revert'",
      });
    }
    const result = await adminResolveManualReview({
      withdrawalId: id,
      decision,
      admin: { userId: req.user.userId, role: req.user.role },
    });
    return res.status(200).json({
      success: true,
      message: `Manual review payout ${decision}ed`,
      result,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * ✅ Second-admin approval for a high-value (dual-approval) admin_direct payout parked in
 * `requested`. Stage 1 manual flow: flips requested->approved (compare-and-set);
 * the approving admin then transfers offline and records via mark-paid.
 * No automated provider call.
 */
export const approveAdminManualPayout = async (req, res) => {
  try {
    ensureAdmin(req);
    const { id } = req.params;

    const w = await WithdrawalRequest.findById(id)
      .select("origin requiresApproval status initiatedBy")
      .lean();
    if (!w) {
      return res.status(404).json({ success: false, message: "Withdrawal not found" });
    }
    if (w.origin !== "admin_direct" || !w.requiresApproval) {
      return res.status(400).json({ success: false, message: "This payout is not a dual-approval request" });
    }
    if (w.status !== "requested") {
      return res.status(409).json({
        success: false,
        message: `Cannot approve a payout in status '${w.status}'`,
        result: { withdrawalId: id, status: w.status },
      });
    }

    // Dual control: the approving admin must not be the one who initiated it,
    // unless they are an Owner.
    if (!ownerMayActAlone(req) && String(w.initiatedBy?.actorId) === String(req.user.userId)) {
      return res.status(403).json({
        success: false,
        message: "The admin who initiated this payout cannot also approve it.",
      });
    }

    const approved = await WithdrawalRequest.findOneAndUpdate(
      { _id: id, origin: "admin_direct", status: "requested" },
      {
        $set: {
          status: "approved",
          approvedAt: new Date(),
          approvedBy: req.user.userId,
          decidedAt: new Date(),
          decidedBy: req.user.userId,
        },
      },
      { returnDocument: "after" }
    );
    if (!approved) {
      return res.status(409).json({
        success: false,
        message: "Payout is no longer awaiting approval (concurrent decision). Refresh and retry.",
        result: { withdrawalId: id },
      });
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ADMIN_MANUAL_PAYOUT_APPROVED",
      targetType: "WithdrawalRequest",
      targetId: id,
      before: { status: "requested" },
      after: { status: "approved", approvedBy: req.user.userId },
    });

    return res.status(200).json({
      success: true,
      message: "Manual payout approved. Transfer the amount offline, then mark it paid with the bank UTR.",
      result: {
        withdrawalId: id,
        status: "approved",
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};


/**
 * 🔒 Admin Freeze / Unfreeze technician payouts (Legal / Risk hold).
 */
export const toggleTechnicianPayoutFreeze = async (req, res) => {
  try {
    ensureAdmin(req);
    const { technicianId } = req.params;
    const { freeze, reason } = req.body || {};

    if (typeof freeze !== "boolean") {
      return res.status(400).json({ success: false, message: "'freeze' must be a boolean (true or false)" });
    }

    if (freeze && (!reason || !reason.trim())) {
      return res.status(400).json({ success: false, message: "A reason is required to freeze technician payouts" });
    }

    const tech = await TechnicianProfile.findById(technicianId);
    if (!tech) {
      return res.status(404).json({ success: false, message: "Technician not found" });
    }

    tech.payoutBlocked = freeze;
    tech.payoutBlockedReason = freeze ? reason.trim() : null;
    await tech.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: freeze ? "TECHNICIAN_PAYOUT_FROZEN" : "TECHNICIAN_PAYOUT_UNFROZEN",
      targetType: "TechnicianProfile",
      targetId: technicianId,
      after: { payoutBlocked: freeze, reason: tech.payoutBlockedReason },
    });

    return res.status(200).json({
      success: true,
      message: freeze ? "Technician payouts have been frozen" : "Technician payouts have been unfrozen",
      result: {
        technicianId,
        payoutBlocked: tech.payoutBlocked,
        payoutBlockedReason: tech.payoutBlockedReason,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * 🔍 Detailed Payout Audit & Status View (Admin).
 * Stage 1 manual flow: includes DECRYPTED bank details for the transfer
 * (this endpoint only — never in list/export/logs), audit-logged per view.
 * Provider gateway/outbox sections removed (no automated provider).
 */
export const getWithdrawalDetails = async (req, res) => {
  try {
    ensureAdmin(req);
    const { id } = req.params;

    const withdrawal = await WithdrawalRequest.findById(id)
      .populate({
        path: "technicianId",
        select: "userId status payoutBlocked payoutBlockedReason",
        populate: { path: "userId", select: "fname lname mobileNumber email" },
      })
      .lean();

    if (!withdrawal) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    const walletTx = await WalletTransaction.findOne({ withdrawalId: id, source: "withdraw" }).lean();
    // Fixed: AuditLog.targetId is an ObjectId (Schemas/AuditLog.js:33-36);
    // the old String(id) query silently missed every log row.
    const auditLogs = await AuditLog.find({ targetId: withdrawal._id }).sort({ createdAt: -1 }).lean();

    // Decrypted bank details — admin-only, this endpoint only.
    const profileId = withdrawal.technicianId?._id || withdrawal.technicianId;
    let bankDetails = null;
    try {
      const kyc = await TechnicianKyc.findOne({ technicianId: profileId })
        .select("bankDetails encryptedDek bankVerified bankVerificationStatus")
        .lean();
      if (kyc) {
        const dek = await getDekForKycDoc(kyc);
        const plain = decryptBankDetails(kyc.bankDetails, dek) || {};
        bankDetails = {
          accountHolderName: plain.accountHolderName || null,
          accountNumber: plain.accountNumber || null,
          ifscCode: plain.ifscCode || null,
          upiId: plain.upiId || null,
          bankName: plain.bankName || kyc.bankDetails?.bankName || null,
          branchName: plain.branchName || kyc.bankDetails?.branchName || null,
          bankVerified: kyc.bankVerified || false,
          bankVerificationStatus: kyc.bankVerificationStatus || "pending",
        };
      }
    } catch (bankErr) {
      console.warn("[getWithdrawalDetails] bank decrypt failed:", bankErr.message);
      bankDetails = null;
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "BANK_DETAILS_VIEWED",
      targetType: "WithdrawalRequest",
      targetId: withdrawal._id,
      after: { bankDetailsServed: !!bankDetails },
      metadata: { adminId: req.user.userId, withdrawalId: String(withdrawal._id), ip: req.ip || null },
    });

    const techUser = withdrawal.technicianId?.userId || {};
    const requestedPaise = withdrawal.requestedAmountPaise ?? withdrawal.amountPaise ?? rupeesToPaise(withdrawal.amount);
    const netPayoutPaise = withdrawal.netPayoutAmountPaise ?? requestedPaise;
    const prePayoutContext = profileId
      ? await getTechnicianPrePayoutContext(profileId).catch(() => null)
      : null;

    return res.status(200).json({
      success: true,
      result: {
        withdrawalId: withdrawal._id,
        payoutCode: withdrawal.payoutCode || null,
        technician: {
          technicianId: withdrawal.technicianId?._id,
          name: `${techUser.fname || ""} ${techUser.lname || ""}`.trim() || "N/A",
          mobileNumber: techUser.mobileNumber || "N/A",
          email: techUser.email || "N/A",
          payoutBlocked: withdrawal.technicianId?.payoutBlocked || false,
          payoutBlockedReason: withdrawal.technicianId?.payoutBlockedReason || null,
        },
        financials: {
          requestedAmount: paiseToRupees(requestedPaise),
          requestedAmountPaise: requestedPaise,
          commissionDeduction: paiseToRupees(withdrawal.commissionDeductionPaise || 0),
          commissionDeductionPaise: withdrawal.commissionDeductionPaise || 0,
          penaltyDeduction: paiseToRupees(withdrawal.penaltyDeductionPaise || 0),
          penaltyDeductionPaise: withdrawal.penaltyDeductionPaise || 0,
          penaltyCaseId: withdrawal.penaltyCaseId || null,
          penaltyReason: withdrawal.penaltyReason || null,
          penaltyRecoveryMode: withdrawal.penaltyRecoveryMode || "wallet_debit",
          otherDeductions: paiseToRupees(withdrawal.otherDeductionsPaise || 0),
          otherDeductionsPaise: withdrawal.otherDeductionsPaise || 0,
          tdsDeducted: paiseToRupees(withdrawal.tdsDeductedPaise || 0),
          tdsDeductedPaise: withdrawal.tdsDeductedPaise || 0,
          tdsRateBps: withdrawal.tdsRateBps || 0,
          tdsSection: withdrawal.tdsSection || null,
          netPayoutAmount: paiseToRupees(netPayoutPaise),
          netPayoutAmountPaise: netPayoutPaise,
        },
        // Flat mirrors keep older admin clients working even though the
        // canonical amounts live under `financials`.
        requestedAmount: paiseToRupees(requestedPaise),
        requestedAmountPaise: requestedPaise,
        netPayoutAmount: paiseToRupees(netPayoutPaise),
        netPayoutAmountPaise: netPayoutPaise,
        commissionDeductionPaise: withdrawal.commissionDeductionPaise || 0,
        penaltyDeductionPaise: withdrawal.penaltyDeductionPaise || 0,
        otherDeductionsPaise: withdrawal.otherDeductionsPaise || 0,
        tdsDeductedPaise: withdrawal.tdsDeductedPaise || 0,
        tdsRateBps: withdrawal.tdsRateBps || 0,
        tdsSection: withdrawal.tdsSection || null,
        hasLegacyDeductions:
          (withdrawal.commissionDeductionPaise || 0) +
            (withdrawal.penaltyDeductionPaise || 0) +
            (withdrawal.otherDeductionsPaise || 0) >
          0,
        origin: withdrawal.origin,
        status: withdrawal.status,
        payoutMode: withdrawal.payoutMode || "UPI/IMPS",
        payoutDestination: withdrawal.payoutDestination || "N/A",
        payoutReference: withdrawal.payoutReference || null,
        utr: withdrawal.utr || null,
        proofUrl: withdrawal.proofUrl || null,
        timestamps: {
          createdAt: withdrawal.createdAt,
          processingAt: withdrawal.processingAt || null,
          paidAt: withdrawal.paidAt || null,
          failedAt: withdrawal.failedAt || null,
          decidedAt: withdrawal.decidedAt || null,
        },
        identifiers: {
          walletTransactionId: walletTx?._id || null,
        },
        bankDetails,
        prePayoutContext,
        auditHistory: auditLogs,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc    Admin technician wallet overview — inspect any technician's wallet
 *          and payout history before selecting them for a direct payout.
 *          Read-only: balances, blocks/dues/KYC summary (no secrets),
 *          active withdrawal, recent withdrawals and wallet transactions.
 */
export const getTechnicianWalletOverview = async (req, res) => {
  try {
    ensureAdmin(req);
    const { technicianId } = req.params;
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required" });
    }

    const tech = await TechnicianProfile.findById(technicianId)
      .select("userId availableBalancePaise inTransitPaise reserveBalancePaise lienPaise outstandingDuesPaise lifetimeEarnedPaise lifetimeWithdrawnPaise walletVersion payoutBlocked payoutBlockedReason payoutSettings workStatus status")
      .populate({ path: "userId", select: "fname lname mobileNumber email status" })
      .lean();
    if (!tech) {
      return res.status(404).json({ success: false, message: "Technician not found" });
    }

    const OVERVIEW_HISTORY_LIMIT = 25;
    const [autoConfig, kyc, hasBlock, activeWithdrawal, recentWithdrawals, recentTransactions, prePayoutContext, withdrawalCount, transactionCount] = await Promise.all([
      getAutoPayoutConfig(),
      TechnicianKyc.findOne({ technicianId })
        .select("bankVerified bankVerificationStatus bankDetailsFingerprint")
        .lean(),
      hasActivePayoutBlock(technicianId),
      WithdrawalRequest.findOne({
        technicianId,
        status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
      })
        .select("_id payoutCode status origin amountPaise requestedAmountPaise netPayoutAmountPaise createdAt")
        .lean(),
      WithdrawalRequest.find({ technicianId })
        .select("_id payoutCode status origin amountPaise requestedAmountPaise netPayoutAmountPaise tdsDeductedPaise payoutMode utr payoutReference payoutProvider walletDeducted adminNote proofUrl createdAt paidAt revertedAt failureReason")
        .sort({ createdAt: -1 })
        .limit(OVERVIEW_HISTORY_LIMIT)
        .lean(),
      WalletTransaction.find({ technicianId })
        .select("_id type source entryType direction amountPaise grossAmountPaise commissionAmountPaise gstAmountPaise netAmountPaise balanceAfterPaise referenceId reasonNote note createdBy withdrawalId idempotencyKey createdAt")
        .sort({ createdAt: -1 })
        .limit(OVERVIEW_HISTORY_LIMIT)
        .lean(),
      getTechnicianPrePayoutContext(technicianId).catch(() => null),
      // Totals so the dashboard can say "showing 25 of N" and link to the rest.
      WithdrawalRequest.countDocuments({ technicianId }),
      WalletTransaction.countDocuments({ technicianId }),
    ]);

    const settings = resolveTechPayoutSettings(tech, autoConfig);
    const maintenanceFloorPaise = Math.max(
      0,
      toPaise(autoConfig.minimumMaintenancePaise ?? 0)
    );
    const minimumWithdrawalAmountPaise = Math.max(
      0,
      toPaise(autoConfig.minWithdrawalAmountPaise ?? 0)
    );
    const maximumWithdrawalAmountPaise = toPaise(autoConfig.maxWithdrawalAmountPaise);
    const { availablePaise, lienPaise, withdrawablePaise: maxWithdrawablePaise } = getTechnicianWithdrawableSummary(tech, maintenanceFloorPaise);

    const txPayoutInfo = await loadPayoutInfo(recentTransactions);
    const enrichedTransactions = recentTransactions.map((tx) => ({
      ...tx,
      payout: tx.withdrawalId ? txPayoutInfo.get(String(tx.withdrawalId)) || null : null,
    }));

    return res.json({
      success: true,
      result: {
        technician: {
          _id: tech._id,
          user: tech.userId || null,
          workStatus: tech.workStatus || null,
          status: tech.status || null,
        },
        wallet: {
          availableBalancePaise: availablePaise,
          inTransitPaise: toPaise(tech.inTransitPaise ?? 0),
          reserveBalancePaise: toPaise(tech.reserveBalancePaise ?? 0),
          lienPaise,
          withdrawablePaise: maxWithdrawablePaise,
          outstandingDuesPaise: toPaise(tech.outstandingDuesPaise ?? 0),
          netBalancePaise: availablePaise - (toPaise(tech.outstandingDuesPaise ?? 0) || 0),
          lifetimeEarnedPaise: toPaise(tech.lifetimeEarnedPaise ?? 0),
          lifetimeWithdrawnPaise: toPaise(tech.lifetimeWithdrawnPaise ?? 0),
          walletVersion: tech.walletVersion ?? 0,
        },
        eligibility: {
          payoutBlocked: Boolean(tech.payoutBlocked),
          payoutBlockedReason: tech.payoutBlockedReason || null,
          hasActivePayoutBlock: Boolean(hasBlock),
          outstandingDuesPaise: toPaise(tech.outstandingDuesPaise ?? 0),
          bankVerified: kyc ? (kyc.bankVerified === true || kyc.bankVerificationStatus === "approved") : false,
          bankVerificationStatus: kyc?.bankVerificationStatus || "pending",
          hasBankFingerprint: Boolean(kyc?.bankDetailsFingerprint),
          hasActiveWithdrawal: Boolean(activeWithdrawal),
        },
        payoutSettings: settings,
        maintenanceFloorPaise,
        minimumWithdrawalAmountPaise,
        minimumWithdrawalAmount: paiseToRupees(minimumWithdrawalAmountPaise),
        maximumWithdrawalAmountPaise,
        maximumWithdrawalAmount: paiseToRupees(maximumWithdrawalAmountPaise),
        maxWithdrawablePaise,
        adminDirectMaxWithdrawablePaise: maxWithdrawablePaise,
        activeWithdrawal: activeWithdrawal || null,
        recentWithdrawals,
        recentTransactions: enrichedTransactions,
        historyCounts: { withdrawals: withdrawalCount, transactions: transactionCount },
        prePayoutContext,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/** Payout state for withdrawal-linked ledger rows, keyed by withdrawal id. */
const loadPayoutInfo = async (rows) => {
  const ids = [...new Set(rows.map((row) => row.withdrawalId).filter(Boolean).map(String))];
  if (ids.length === 0) return new Map();
  const withdrawals = await WithdrawalRequest.find({ _id: { $in: ids } })
    .select("status origin utr payoutCode payoutReference payoutProvider payoutMode requestedAt paidAt paidBy approvedBy")
    .populate("paidBy approvedBy", "fname lname role")
    .lean();
  const nameOf = (u) => (u ? `${u.fname || ""} ${u.lname || ""}`.trim() || u.role || null : null);
  return new Map(
    withdrawals.map((w) => [
      String(w._id),
      {
        status: w.status,
        origin: w.origin || null,
        utr: w.utr || null,
        payoutCode: w.payoutCode || null,
        payoutReference: w.payoutReference || null,
        payoutProvider: w.payoutProvider || null,
        payoutMode: w.payoutMode || null,
        paymentDate: w.paidAt || w.requestedAt || null,
        paidAt: w.paidAt || null,
        paidBy: nameOf(w.paidBy),
        approvedBy: nameOf(w.approvedBy),
      },
    ])
  );
};

/**
 * @desc    Read-only admin wallet transaction records (ledger).
 *          Server-side filters + pagination; no bank details are exposed.
 */
export const getWalletTransactions = async (req, res) => {
  try {
    ensureAdmin(req);

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const skip = (page - 1) * limit;

    const query = {};
    if (req.query.technicianId && isValidObjectId(req.query.technicianId)) {
      query.technicianId = new mongoose.Types.ObjectId(req.query.technicianId);
    }
    if (req.query.type && ["credit", "debit"].includes(String(req.query.type).toLowerCase())) {
      query.type = String(req.query.type).toLowerCase();
    }
    if (req.query.source) {
      query.source = String(req.query.source).toLowerCase();
    }
    if (req.query.withdrawalId && isValidObjectId(req.query.withdrawalId)) {
      query.withdrawalId = new mongoose.Types.ObjectId(req.query.withdrawalId);
    }
    if (req.query.bookingId && isValidObjectId(req.query.bookingId)) {
      query.bookingId = new mongoose.Types.ObjectId(req.query.bookingId);
    }

    const minAmount = Number(req.query.minAmount);
    const maxAmount = Number(req.query.maxAmount);
    if (Number.isFinite(minAmount) && Number.isFinite(maxAmount) && minAmount > maxAmount) {
      return res.status(400).json({ success: false, message: "minAmount cannot be greater than maxAmount" });
    }
    if (Number.isFinite(minAmount) && minAmount > 0) {
      query.amountPaise = { ...(query.amountPaise || {}), $gte: Math.round(minAmount * 100) };
    }
    if (Number.isFinite(maxAmount) && maxAmount > 0) {
      query.amountPaise = { ...(query.amountPaise || {}), $lte: Math.round(maxAmount * 100) };
    }

    const range = buildRangeFromQuery(req.query);
    if (range) {
      query.createdAt = { $gte: range.start, $lte: range.end };
    }

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      query.$or = [
        { idempotencyKey: regex },
        { referenceId: regex },
        { reasonNote: regex },
        { note: regex },
        { reason: regex },
      ];
      if (isValidObjectId(search)) {
        const oid = new mongoose.Types.ObjectId(search);
        query.$or.push({ _id: oid }, { withdrawalId: oid }, { bookingId: oid });
      }
    }

    const [rows, total, aggregate] = await Promise.all([
      WalletTransaction.find(query)
        .populate({
          path: "technicianId",
          select: "userId",
          populate: { path: "userId", select: "fname lname mobileNumber" },
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      WalletTransaction.countDocuments(query),
      WalletTransaction.aggregate([
        { $match: query },
        {
          $group: {
            _id: "$type",
            totalPaise: { $sum: "$amountPaise" },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const totals = { creditPaise: 0, debitPaise: 0, creditCount: 0, debitCount: 0 };
    for (const row of aggregate) {
      if (row._id === "credit") {
        totals.creditPaise = row.totalPaise || 0;
        totals.creditCount = row.count || 0;
      } else if (row._id === "debit") {
        totals.debitPaise = row.totalPaise || 0;
        totals.debitCount = row.count || 0;
      }
    }

    const payoutInfo = await loadPayoutInfo(rows);
    const result = rows.map((row) => {
      const techUser = row.technicianId?.userId || {};
      const isCredit = row.type === "credit";
      const netAmountPaise =
        row.netAmountPaise != null
          ? row.netAmountPaise
          : isCredit
            ? row.amountPaise
            : -row.amountPaise;
      return {
        _id: row._id,
        technicianId: row.technicianId?._id || row.technicianId || null,
        technicianName: `${techUser.fname || ""} ${techUser.lname || ""}`.trim() || "Technician",
        technicianPhone: techUser.mobileNumber || null,
        bookingId: row.bookingId || null,
        paymentId: row.paymentId || null,
        withdrawalId: row.withdrawalId || null,
        penaltyDeductionId: row.penaltyDeductionId || null,
        referenceId: row.referenceId || null,
        entryType: row.entryType || null,
        direction: row.direction || (isCredit ? "CREDIT" : "DEBIT"),
        grossAmountPaise: row.grossAmountPaise || row.amountPaise,
        commissionAmountPaise: row.commissionAmountPaise || 0,
        gstAmountPaise: row.gstAmountPaise || 0,
        netAmountPaise,
        balanceAfterPaise: row.balanceAfterPaise ?? null,
        amountPaise: row.amountPaise,
        amount: paiseToRupees(row.amountPaise),
        type: row.type,
        source: row.source,
        idempotencyKey: row.idempotencyKey || null,
        note: row.note || null,
        reason: row.reason || null,
        reasonNote: row.reasonNote || row.reason || row.note || null,
        createdBy: row.createdBy || null,
        payout: payoutInfo.get(String(row.withdrawalId)) || null,
        createdAt: row.createdAt,
      };
    });

    // TODO(api-contract): remove top-level totals mirror once legacy tests/clients migrate to meta.totals.
    return okLegacy(res, 200, "Wallet transactions fetched", result, {
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
      limit,
      totals,
      meta: { totals },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * @desc    CSV export of admin wallet transaction records. Sanitized cells,
 *          read-only, and audited.
 */
export const exportWalletTransactions = async (req, res) => {
  try {
    ensureAdmin(req);

    const query = {};
    if (req.query.technicianId && isValidObjectId(req.query.technicianId)) {
      query.technicianId = req.query.technicianId;
    }
    if (req.query.type && ["credit", "debit"].includes(String(req.query.type).toLowerCase())) {
      query.type = String(req.query.type).toLowerCase();
    }
    if (req.query.source) {
      query.source = String(req.query.source).toLowerCase();
    }
    if (req.query.withdrawalId && isValidObjectId(req.query.withdrawalId)) {
      query.withdrawalId = req.query.withdrawalId;
    }

    const range = buildRangeFromQuery(req.query);
    if (range) {
      query.createdAt = { $gte: range.start, $lte: range.end };
    }

    const rows = await WalletTransaction.find(query)
      .populate({
        path: "technicianId",
        select: "userId",
        populate: { path: "userId", select: "fname lname mobileNumber" },
      })
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    const sanitizeCsvCell = (val) => {
      if (val == null) return "N/A";
      let str = String(val).trim();
      if (!str) return "N/A";
      if (/^[=+@\-\t\r|]/.test(str)) str = "'" + str;
      return '"' + str.replace(/"/g, '""') + '"';
    };

    const headers = [
      "Transaction ID",
      "Ref ID",
      "Date",
      "Technician",
      "Phone",
      "Type",
      "Entry Type",
      "Source",
      "Gross (INR)",
      "Commission (INR)",
      "GST (INR)",
      "Net (INR)",
      "Balance After (INR)",
      "Withdrawal ID",
      "Booking ID",
      "Created By",
      "Note",
      "Payout Status",
      "Approved By",
      "Paid By",
      "UTR",
      "Paid At",
    ];

    const payoutInfo = await loadPayoutInfo(rows);
    const lines = rows.map((row) => {
      const payout = payoutInfo.get(String(row.withdrawalId)) || {};
      const user = row.technicianId?.userId || {};
      const netPaise =
        row.netAmountPaise != null
          ? row.netAmountPaise
          : row.type === "credit"
            ? row.amountPaise
            : -row.amountPaise;
      return [
        sanitizeCsvCell(row._id),
        sanitizeCsvCell(row.referenceId),
        row.createdAt ? new Date(row.createdAt).toISOString() : "N/A",
        sanitizeCsvCell(`${user.fname || ""} ${user.lname || ""}`.trim()),
        sanitizeCsvCell(user.mobileNumber),
        sanitizeCsvCell(row.type),
        sanitizeCsvCell(row.entryType),
        sanitizeCsvCell(row.source),
        paiseToRupees(row.grossAmountPaise || row.amountPaise).toFixed(2),
        paiseToRupees(row.commissionAmountPaise || 0).toFixed(2),
        paiseToRupees(row.gstAmountPaise || 0).toFixed(2),
        paiseToRupees(netPaise).toFixed(2),
        row.balanceAfterPaise != null ? paiseToRupees(row.balanceAfterPaise).toFixed(2) : "N/A",
        sanitizeCsvCell(row.withdrawalId),
        sanitizeCsvCell(row.bookingId),
        sanitizeCsvCell(row.createdBy?.label || "SYSTEM"),
        sanitizeCsvCell(row.reasonNote || row.note || row.reason),
        sanitizeCsvCell(payout.status),
        sanitizeCsvCell(payout.approvedBy),
        sanitizeCsvCell(payout.paidBy),
        sanitizeCsvCell(payout.utr),
        payout.paidAt ? new Date(payout.paidAt).toISOString() : "N/A",
      ].join(",");
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WALLET_TRANSACTIONS_EXPORTED",
      targetType: "WalletTransaction",
      targetId: null,
      after: { count: rows.length, filters: query },
    });

    const csvContent = [headers.join(","), ...lines].join("\n");
    const filename = `RightTouch_WalletTransactions_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/admin/wallet/technician/:technicianId/penalties
 * Create a structured penalty / kit / advance deduction with optional 18% GST.
 */
export const createTechnicianPenaltyHandler = async (req, res) => {
  try {
    ensureAdmin(req);
    const { technicianId } = req.params;
    const body = req.body || {};
    const baseAmountPaise =
      body.baseAmountPaise != null && body.baseAmountPaise !== ""
        ? toPaise(body.baseAmountPaise)
        : body.amountPaise != null && body.amountPaise !== ""
          ? toPaise(body.amountPaise)
          : rupeesToPaise(body.amount ?? body.baseAmount);

    const outcome = await createStructuredPenalty({
      technicianId,
      bookingId: body.bookingId || null,
      category: body.category,
      baseAmountPaise,
      gstApplicable: body.gstApplicable === true || body.gstApplicable === "true",
      description: body.description || body.reason,
      adminUser: req.user,
    });

    emitAdminDashboardEvent(SOCKET_EVENTS.WALLET_UPDATED, {
      action: "penalty_created",
      technicianId: String(technicianId),
    });

    return res.status(201).json({
      success: true,
      message: "Penalty/deduction recorded in technician ledger",
      result: outcome,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to record penalty deduction",
      code: error.code,
    });
  }
};

/**
 * GET /api/admin/wallet/technician/:technicianId/penalties
 */
export const getTechnicianPenaltiesHandler = async (req, res) => {
  try {
    ensureAdmin(req);
    const { technicianId } = req.params;
    const data = await listTechnicianPenalties({
      technicianId,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({
      success: true,
      message: "Technician penalty deductions fetched",
      result: data.rows,
      total: data.total,
      page: data.page,
      totalPages: data.totalPages,
      limit: data.limit,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to fetch penalty deductions",
    });
  }
};

/**
 * POST /api/admin/wallet/withdrawal/upload-receipt
 * Uploads a manual transfer receipt screenshot to Bunny CDN (`payouts/receipts`).
 */
export const uploadWithdrawalReceiptHandler = async (req, res) => {
  try {
    ensureAdmin(req);
    if (!req.file?.path) {
      return res.status(400).json({
        success: false,
        message: "Receipt image file is required (field: receipt).",
      });
    }
    return res.status(201).json({
      success: true,
      message: "Payout receipt uploaded",
      result: {
        url: req.file.path,
        filename: req.file.filename,
        size: req.file.size,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to upload receipt",
    });
  }
};

/**
 * @desc  Bank / UPI details of one technician for the admin wallet panel.
 *        By default the account number is masked (last 4 digits). With
 *        ?reveal=true the Owner gets the full number so it can be copied
 *        into a bank app; every reveal is written to the audit log.
 * @route GET /api/admin/wallet/technician/:technicianId/bank-details
 */
export const getTechnicianBankDetailsForAdmin = async (req, res) => {
  try {
    ensureAdmin(req);
    const { technicianId } = req.params;
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required" });
    }
    const wantsReveal = String(req.query.reveal || "").toLowerCase() === "true";
    const isOwner = String(req.user?.role || "") === "Owner";
    if (wantsReveal && !isOwner) {
      return res.status(403).json({ success: false, message: "Only the Owner can view the full account number" });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId })
      .select("bankDetails encryptedDek bankVerified bankVerificationStatus")
      .lean();
    if (!kyc?.bankDetails) {
      return res.status(200).json({ success: true, message: "No bank details", result: { hasBankDetails: false } });
    }

    const dek = await getDekForKycDoc(kyc);
    const plain = decryptBankDetails(kyc.bankDetails, dek) || {};
    const acc = String(plain.accountNumber || "").replace(/\s/g, "");

    if (wantsReveal) {
      await writeAuditLog({
        actor: req.user.userId,
        actorRole: req.user.role,
        action: "TECHNICIAN_BANK_ACCOUNT_REVEALED",
        targetType: "TechnicianKyc",
        targetId: kyc._id,
        after: { technicianId: String(technicianId), accountLast4: acc ? acc.slice(-4) : null },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Bank details",
      result: {
        hasBankDetails: Boolean(acc || plain.upiId),
        accountHolderName: plain.accountHolderName || "",
        bankName: plain.bankName || "",
        branchName: plain.branchName || "",
        ifscCode: plain.ifscCode || "",
        upiId: plain.upiId || "",
        accountNumberLast4: acc ? acc.slice(-4) : "",
        accountNumber: wantsReveal ? acc : acc ? `XXXX${acc.slice(-4)}` : "",
        isFullAccountNumber: wantsReveal && Boolean(acc),
        bankVerified: kyc.bankVerified === true || kyc.bankVerificationStatus === "approved",
      },
    });
  } catch (error) {
    const status = error?.statusCode || error?.status || 500;
    return res.status(status).json({ success: false, message: error?.message || "Failed to load bank details" });
  }
};
