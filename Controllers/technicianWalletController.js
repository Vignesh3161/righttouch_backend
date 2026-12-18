import crypto from "node:crypto";
import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import { writeAuditLog } from "../Utils/audit.js";
import { toPaise, rupeesToPaise, paiseToRupees } from "../Utils/money.js";
import {
  AUTO_PAYOUT_EXECUTION_ENABLED,
  DEFAULT_MAX_WITHDRAWAL_AMOUNT_PAISE,
  getAutoPayoutConfig,
  resolveTechPayoutSettings,
  computeAutoPayoutForTech,
} from "../Utils/autoPayout.js";
import { hasActivePayoutBlock, getTechnicianWithdrawableSummary } from "../Utils/complaintFreeze.js";
import { getDekForKycDoc, decryptBankDetails } from "../Utils/kycFieldCrypto.js";
import { fingerprintBankDetails, maskAccount } from "../Utils/kycPrivacy.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { atomicWalletDebit } from "../Utils/walletDebit.js";
import { getIo } from "../Utils/ioAccess.js";
import { fail, okLegacy } from "../Utils/apiResponse.js";
import { getTechnicianEarningsSummary } from "../Utils/technicianEarnings.js";
import { notifyAdmins } from "../Services/notificationService.js";

const isValidObjectId = mongoose.Types.ObjectId.isValid;

const toMoney = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Derive the withdrawal limits from the SAME resolved global config used by
 * admin payouts (GlobalSetting -> env -> defaults). This keeps technician
 * requests and admin direct payouts on one set of min/max/cooldown rules.
 */
const buildWithdrawalConfig = (autoConfig = {}) => {
  const minWithdrawalPaise = toPaise(autoConfig.minWithdrawalAmountPaise ?? 10000);
  const maxWithdrawalPaise = toPaise(
    autoConfig.maxWithdrawalAmountPaise ?? DEFAULT_MAX_WITHDRAWAL_AMOUNT_PAISE
  );
  const cooldownDays = Number(autoConfig.withdrawalCooldownDays ?? 0);
  return {
    minWithdrawal: paiseToRupees(minWithdrawalPaise),
    minWithdrawalPaise,
    maxWithdrawal: paiseToRupees(maxWithdrawalPaise),
    maxWithdrawalPaise,
    cooldownMs: Math.max(0, Number.isFinite(cooldownDays) ? cooldownDays : 0) * 24 * 60 * 60 * 1000,
  };
};


// Add Wallet Transaction (Owner only)
export const createWalletTransaction = async (req, res) => {
  try {
    const { technicianId, bookingId: rawBookingId, amount, amountPaise, type, source } = req.body;

    // Normalize empty bookingId (admin UI sends "") to null — a raw "" fails
    // ObjectId casting inside the ledger and produces a 500.
    const bookingId = rawBookingId ? rawBookingId : null;

    if (req.user?.role !== "Owner") {
      return res.status(403).json({
        success: false,
        message: "Owner access only",
        result: {},
      });
    }

    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({
        success: false,
        message: "Valid technicianId is required",
        result: {},
      });
    }

    if (bookingId && !isValidObjectId(bookingId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid bookingId",
        result: {},
      });
    }

    // Integer paise is the primary input; rupees accepted as legacy alias.
    const amountPaiseNum = toPaise(amountPaise ?? rupeesToPaise(amount));
    if (amountPaiseNum == null || amountPaiseNum <= 0) {
      return res.status(400).json({
        success: false,
        message: "Amount must be positive (amountPaise or amount in rupees)",
        result: {},
      });
    }

    if (!["credit", "debit"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transaction type",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(technicianId);
    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician not found",
        result: {},
      });
    }

    if (bookingId) {
      const booking = await ServiceBooking.findOne({ _id: bookingId, technicianId });
      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found for technician",
          result: {},
        });
      }
    }

    // Manual money movement: adjustment / bonus / penalty ONLY.
    // Job earnings are credited exclusively through the settlement pipeline —
    // manual adjustments must never double-credit jobs.
    if (!["adjustment", "bonus", "penalty"].includes(source)) {
      return res.status(400).json({
        success: false,
        message: "Manual transactions allow only adjustment/bonus/penalty sources",
        result: {},
      });
    }

    const session = await mongoose.startSession();
    let transaction;
    try {
      await session.withTransaction(async () => {
        if (type === "debit" && source === "penalty") {
          const debitRes = await atomicWalletDebit({
            technicianId,
            amountPaise: amountPaiseNum,
            reason: req.body.reason || `Manual penalty by ${req.user.role} ${req.user.userId}`,
            idempotencyKey: `manual:${technicianId}:${source}:${bookingId || "none"}:${amountPaiseNum}:${type}`,
            source: "penalty",
            bookingId,
            session,
            allowDues: true,
            entryType: "PENALTY",
            reasonNote: req.body.reason || `Manual penalty by ${req.user.role}`,
            createdBy: {
              actorType: "ADMIN",
              actorId: req.user.userId,
              label: req.user.role || "Owner",
            },
          });

          const txRows = await WalletTransaction.find({
            _id: { $in: debitRes.transactionIds || [] },
          }).session(session);
          transaction = txRows[0] || (await WalletTransaction.findOne({
            technicianId,
            idempotencyKey: { $regex: `^manual:${technicianId}:${source}:${bookingId || "none"}:${amountPaiseNum}:${type}` },
          }).session(session));
        } else {
          let updatedProfile = null;
          if (type === "debit") {
            updatedProfile = await TechnicianProfile.findOneAndUpdate(
              { _id: technicianId, availableBalancePaise: { $gte: amountPaiseNum } },
              { $inc: { availableBalancePaise: -amountPaiseNum, walletVersion: 1 } },
              { returnDocument: "after", session }
            );
            if (!updatedProfile) {
              const err = new Error("Insufficient balance for manual debit");
              err.statusCode = 400;
              throw err;
            }
          } else {
            updatedProfile = await TechnicianProfile.findOneAndUpdate(
              { _id: technicianId },
              { $inc: { availableBalancePaise: amountPaiseNum, lifetimeEarnedPaise: amountPaiseNum, walletVersion: 1 } },
              { returnDocument: "after", session }
            );
          }

          const signedNetBalance =
            (Math.round(updatedProfile?.availableBalancePaise) || 0) -
            (Math.round(updatedProfile?.outstandingDuesPaise) || 0);
          const entryType =
            source === "bonus"
              ? "BONUS"
              : source === "penalty"
                ? "PENALTY"
                : "ADMIN_ADJUSTMENT";
          const noteText = req.body.reason || `Manual ${type} by ${req.user.role} ${req.user.userId}`;

          try {
            [transaction] = await WalletTransaction.create(
              [
                {
                  technicianId,
                  bookingId,
                  amountPaise: amountPaiseNum,
                  amount: paiseToRupees(amountPaiseNum),
                  type,
                  source,
                  entryType,
                  direction: type === "credit" ? "CREDIT" : "DEBIT",
                  grossAmountPaise: amountPaiseNum,
                  commissionAmountPaise: 0,
                  gstAmountPaise: 0,
                  netAmountPaise: type === "credit" ? amountPaiseNum : -amountPaiseNum,
                  balanceAfterPaise: signedNetBalance,
                  referenceId: bookingId ? String(bookingId) : null,
                  idempotencyKey: `manual:${technicianId}:${source}:${bookingId || "none"}:${amountPaiseNum}:${type}`,
                  note: noteText,
                  reason: req.body.reason || undefined,
                  reasonNote: noteText,
                  createdBy: {
                    actorType: "ADMIN",
                    actorId: req.user.userId,
                    label: req.user.role || "Owner",
                  },
                },
              ],
              { session }
            );
          } catch (dupErr) {
            if (dupErr?.code === 11000) {
              [transaction] = await WalletTransaction.find({
                technicianId,
                idempotencyKey: `manual:${technicianId}:${source}:${bookingId || "none"}:${amountPaiseNum}:${type}`,
              }).session(session);
            } else {
              throw dupErr;
            }
          }
        }
      });
    } finally {
      session.endSession();
    }

    // Manual money movement is audited
    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: `WALLET_MANUAL_${type.toUpperCase()}`,
      targetType: "WalletTransaction",
      targetId: transaction._id,
      after: { technicianId, bookingId, amountPaise: amountPaiseNum, source },
      reason: req.body.reason || null,
    });

    res.status(201).json({
      success: true,
      message: "Wallet transaction recorded",
      result: transaction,
    });
  } catch (error) {
    // Respect typed statusCode (e.g. 400 insufficient balance) instead of
    // always returning 500
    res.status(error.statusCode || 500).json({ success: false, message: error.message, result: { error: error.message } });
  }
};

/* GET WALLET BALANCE */
export const getTechnicianWallet = async (req, res) => {
  try {
    // ensureTechnician(req); // Handled by middleware //sk

    const tech = req.technician;
    //sk
    const techId = new mongoose.Types.ObjectId(tech._id);

    // Total earnings = job/bonus/tip credits only (excludes refund adjustments
    // that restore previously-reserved money — those are not earnings).
    // P17 #12: sum paise (amount is null on new ledger rows).
    const earningsSummary = await getTechnicianEarningsSummary(techId);
    const totalEarnings = paiseToRupees(earningsSummary.totalEarningsPaise);
    const totalJobEarnings = paiseToRupees(earningsSummary.jobPaise);
    const totalTips = paiseToRupees(earningsSummary.tipsPaise);
    const totalBonuses = paiseToRupees(earningsSummary.bonusesPaise);

    // Calculate withdrawal stats
    //sk
    const withdrawalStats = await WithdrawalRequest.aggregate([
      {
        $match: {
          technicianId: techId
        }
      },
      {
        $group: {
          _id: null,
          approvedTotal: {
            $sum: {
              $cond: [{ $eq: ["$status", "approved"] }, "$amount", 0]
            }
          },
          approvedCount: {
            $sum: {
              $cond: [{ $eq: ["$status", "approved"] }, 1, 0]
            }
          },
          rejectedCount: {
            $sum: {
              $cond: [{ $eq: ["$status", "rejected"] }, 1, 0]
            }
          },
          pendingTotal: {
            $sum: {
              //sk
              $cond: [{ $in: ["$status", ["pending", "requested"]] }, "$amount", 0]
            }
          },
          pendingCount: {
            $sum: {
              //sk
              $cond: [{ $in: ["$status", ["pending", "requested"]] }, 1, 0]
            }
          }
        }
      }
    ]);

    const stats = withdrawalStats[0] || {
      approvedTotal: 0,
      approvedCount: 0,
      rejectedCount: 0,
      pendingTotal: 0,
      pendingCount: 0
    };

    // 💸 Auto-payout context — effective settings, in-flight auto payout and
    // the next-run estimate (or how much more must be earned to trigger).
    const [autoConfig, pendingAuto, kycForDisplay] = await Promise.all([
      getAutoPayoutConfig(),
      WithdrawalRequest.findOne({
        technicianId: tech._id,
        origin: "auto",
        status: { $in: ["pending", "requested", "approved", "processing"] },
      })
        .select("amountPaise status autoApprovedAt autoApprovedReason")
        .sort({ createdAt: -1 })
        .lean(),
      TechnicianKyc.findOne({ technicianId: tech._id })
        .select("bankDetails encryptedDek")
        .lean(),
    ]);
    const payoutSettings = resolveTechPayoutSettings(tech, autoConfig);
    const autoEstimate = computeAutoPayoutForTech(tech, autoConfig);

    const activeWithdrawal = await WithdrawalRequest.findOne({
      technicianId: tech._id,
      status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
    })
      .sort({ createdAt: -1 })
      .lean();

    const currentAvailablePaise = tech?.availableBalancePaise ?? toPaise(tech?.walletBalance ?? 0);
    const maintenanceFloorPaise = payoutSettings.minimumMaintenancePaise;
    const lienPaise = Math.max(0, toPaise(tech?.lienPaise ?? 0) || 0);
    const { withdrawablePaise: availableToWithdrawPaise } = getTechnicianWithdrawableSummary(tech, maintenanceFloorPaise);
    const config = buildWithdrawalConfig(autoConfig);

    // Show the SAME bank/UPI account that payout validation reads (KYC store),
    // not the legacy profile mirror, so the technician never sees a stale
    // destination different from the account the admin will pay.
    let payoutDestination = null;
    try {
      if (kycForDisplay) {
        const displayDek = await getDekForKycDoc(kycForDisplay);
        const displayBank = decryptBankDetails(kycForDisplay.bankDetails, displayDek) || {};
        if (displayBank.accountNumber) {
          const acc = String(displayBank.accountNumber);
          payoutDestination = `Bank Account (****${acc.slice(-4)})`;
        } else if (displayBank.upiId) {
          const upi = String(displayBank.upiId);
          const at = upi.lastIndexOf("@");
          payoutDestination = at > 0 ? `UPI (***${upi.slice(at)})` : `UPI (${maskAccount(upi)})`;
        }
      }
    } catch (displayErr) {
      console.warn("[getTechnicianWallet] bank display unavailable:", displayErr.message);
    }

    const wallet = {
      // Four explicit balances (paise) + legacy rupee mirrors
      availableBalancePaise: currentAvailablePaise,
      inTransitPaise: tech?.inTransitPaise ?? 0,
      lienPaise,
      outstandingDuesPaise: tech?.outstandingDuesPaise ?? 0,
      netBalancePaise: currentAvailablePaise - (tech?.outstandingDuesPaise ?? 0),
      lifetimeEarnedPaise: tech?.lifetimeEarnedPaise ?? 0,
      lifetimeWithdrawnPaise: tech?.lifetimeWithdrawnPaise ?? 0,
      maintenanceFloorPaise,
      maintenanceFloor: paiseToRupees(maintenanceFloorPaise),
      availableToWithdrawPaise,
      availableToWithdraw: paiseToRupees(availableToWithdrawPaise),
      balance: paiseToRupees(currentAvailablePaise),
      walletBalance: paiseToRupees(currentAvailablePaise),
      payoutDestination,
      activeWithdrawal: activeWithdrawal
        ? {
            withdrawalId: activeWithdrawal._id,
            status: activeWithdrawal.status,
            amount: activeWithdrawal.amount,
            amountPaise: activeWithdrawal.amountPaise,
            origin: activeWithdrawal.origin,
            createdAt: activeWithdrawal.createdAt,
          }
        : null,
      payoutLimits: {
        minWithdrawal: config.minWithdrawal,
        minWithdrawalPaise: config.minWithdrawalPaise,
        maxWithdrawal: config.maxWithdrawal,
        maxWithdrawalPaise: config.maxWithdrawalPaise,
        cooldownDays: Math.round(config.cooldownMs / (24 * 60 * 60 * 1000)),
        source: "GlobalSetting (payout.*) with env/default fallback",
      },
      autoPayoutExecutionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
      deprecatedAutoPayoutFields: [
        "payoutSettings.autoPayoutEnabled",
        "payoutSettings.autoPayoutThreshold",
        "payoutSettings.autoPayoutThresholdPaise",
        "pendingAutoPayout",
        "pendingAutoPayoutPaise",
        "nextAutoPayoutEstimate",
      ],
      totalEarnings,
      totalEarningsPaise: earningsSummary.totalEarningsPaise,
      jobsCompleted: earningsSummary.jobsCompleted,
      // Penalties charged so far, after reversals; shown on its own in the app.
      totalPenaltiesPaise: earningsSummary.netPenaltiesPaise,
      totalPenalties: paiseToRupees(earningsSummary.netPenaltiesPaise),
      totalJobEarnings,
      totalTips,
      totalBonuses,
      stats,
      payoutSettings: {
        autoPayoutEnabled: payoutSettings.autoPayoutEnabled,
        autoPayoutThreshold: paiseToRupees(payoutSettings.autoPayoutThresholdPaise),
        autoPayoutThresholdPaise: payoutSettings.autoPayoutThresholdPaise,
        minimumMaintenance: paiseToRupees(payoutSettings.minimumMaintenancePaise),
        minimumMaintenancePaise: payoutSettings.minimumMaintenancePaise,
        preferredPayoutMode: payoutSettings.preferredPayoutMode,
        global: {
          autoPayoutEnabled: autoConfig.autoPayoutEnabled,
          autoPayoutThresholdPaise: autoConfig.autoPayoutThresholdPaise,
          minimumMaintenancePaise: autoConfig.minimumMaintenancePaise,
        },
      },
      pendingAutoPayoutPaise: toPaise(pendingAuto?.amountPaise ?? 0),
      pendingAutoPayout: paiseToRupees(toPaise(pendingAuto?.amountPaise ?? 0)),
      pendingAutoPayoutStatus: pendingAuto?.status || null,
      nextAutoPayoutEstimate: autoEstimate.eligible
        ? {
            eligible: true,
            executionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
            amount: paiseToRupees(autoEstimate.amountPaise),
            amountPaise: autoEstimate.amountPaise,
            message: "You are eligible for auto-payout",
          }
        : {
            eligible: false,
            executionEnabled: AUTO_PAYOUT_EXECUTION_ENABLED,
            remainingToThreshold: paiseToRupees(autoEstimate.remainingToThresholdPaise),
            remainingToThresholdPaise: autoEstimate.remainingToThresholdPaise,
            message:
              autoEstimate.reason === "auto_payout_execution_disabled"
                ? "Auto-payout execution is disabled. Submit a withdrawal request and an admin will transfer it manually."
                : autoEstimate.reason === "auto_payout_disabled"
                  ? "Auto-payout is disabled for your account"
                  : `Earn ₹${paiseToRupees(autoEstimate.remainingToThresholdPaise).toFixed(2)} more to trigger auto-payout`,
          },
    };
    // TODO(api-contract): remove legacy top-level wallet mirrors after clients migrate.
    return okLegacy(res, 200, "Wallet fetched successfully", wallet);
  } catch (error) {
    console.error("Error in getTechnicianWallet:", error);
    return fail(res, 500, "Internal Server Error", { error: error.message });
  }
};

/**
 * 💸 UPDATE MY PAYOUT SETTINGS — per-technician auto-payout overrides.
 * Body (all optional):
 *   { autoPayoutEnabled?: boolean,
 *     autoPayoutThreshold?: number (₹),      // >= ₹100
 *     minimumMaintenance?: number (₹),       // >= 0
 *     preferredPayoutMode?: "UPI"|"IMPS"|"NEFT" }
 */
export const updateMyPayoutSettings = async (req, res) => {
  try {
    const tech = req.technician;
    const { autoPayoutEnabled, autoPayoutThreshold, minimumMaintenance, preferredPayoutMode } =
      req.body || {};

    const updates = { ...(tech.payoutSettings || {}) };

    if (autoPayoutEnabled !== undefined) {
      if (typeof autoPayoutEnabled !== "boolean") {
        return res.status(400).json({ success: false, message: "autoPayoutEnabled must be a boolean" });
      }
      updates.autoPayoutEnabled = autoPayoutEnabled;
    }

    if (autoPayoutThreshold !== undefined) {
      const thresholdPaise = toPaise(rupeesToPaise(autoPayoutThreshold));
      if (thresholdPaise < 10000) {
        return res.status(400).json({ success: false, message: "autoPayoutThreshold must be at least ₹100" });
      }
      updates.autoPayoutThresholdPaise = thresholdPaise;
    }

    if (minimumMaintenance !== undefined) {
      const maintenancePaise = toPaise(rupeesToPaise(minimumMaintenance));
      if (maintenancePaise < 0) {
        return res.status(400).json({ success: false, message: "minimumMaintenance must be >= 0" });
      }
      updates.minimumMaintenancePaise = maintenancePaise;
    }

    // Maintenance floor can never exceed the threshold — otherwise the
    // payout would be below ₹0 and auto-payout would never fire.
    const thresholdPaise = updates.autoPayoutThresholdPaise ?? 500000;
    const maintenancePaise = updates.minimumMaintenancePaise ?? 10000;
    if (maintenancePaise >= thresholdPaise) {
      return res.status(400).json({
        success: false,
        message: "minimumMaintenance must be lower than autoPayoutThreshold",
      });
    }

    if (preferredPayoutMode !== undefined) {
      if (!["UPI", "IMPS", "NEFT"].includes(preferredPayoutMode)) {
        return res.status(400).json({ success: false, message: "preferredPayoutMode must be UPI, IMPS or NEFT" });
      }
      updates.preferredPayoutMode = preferredPayoutMode;
    }

    const before = { ...(tech.payoutSettings || {}) };
    tech.payoutSettings = updates;
    await tech.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "PAYOUT_SETTINGS_UPDATED",
      targetType: "TechnicianProfile",
      targetId: tech._id,
      before,
      after: updates,
      reason: req.body.reason || null,
    });

    res.json({
      success: true,
      message: "Payout settings updated",
      result: {
        autoPayoutEnabled: updates.autoPayoutEnabled,
        autoPayoutThreshold: paiseToRupees(updates.autoPayoutThresholdPaise),
        autoPayoutThresholdPaise: updates.autoPayoutThresholdPaise,
        minimumMaintenance: paiseToRupees(updates.minimumMaintenancePaise),
        minimumMaintenancePaise: updates.minimumMaintenancePaise,
        preferredPayoutMode: updates.preferredPayoutMode,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

const deriveEntryType = (tx) => {
  if (tx.entryType) return tx.entryType;
  if (tx.source === "job") return "JOB_EARNING";
  if (tx.source === "tip") return "TIP";
  if (tx.source === "bonus") return "BONUS";
  if (tx.source === "penalty") return "PENALTY";
  if (tx.source === "withdraw") return "PAYOUT_HOLD";
  if (tx.source === "refund") return "REFUND";
  if (tx.type === "credit" && tx.withdrawalId) return "PAYOUT_REVERSAL";
  return "ADMIN_ADJUSTMENT";
};

/* GET WALLET TRANSACTIONS */
export const getWalletTransactions = async (req, res) => {
  try {
    const query = { technicianId: req.technician._id };

    const filterKey = String(req.query.filter || "all").trim().toLowerCase();
    if (filterKey === "earnings") {
      query.$or = [
        { entryType: { $in: ["JOB_EARNING", "TIP", "BONUS"] } },
        { source: { $in: ["job", "tip", "bonus"] } },
      ];
    } else if (filterKey === "deductions") {
      query.$or = [
        { entryType: { $in: ["PENALTY", "DUE_RECOVERY", "REFUND"] } },
        { source: { $in: ["penalty", "refund"] } },
        { type: "debit", source: "adjustment" },
      ];
    } else if (filterKey === "payouts") {
      query.$or = [
        { entryType: { $in: ["PAYOUT_HOLD", "PAYOUT_REVERSAL"] } },
        { source: "withdraw" },
        { withdrawalId: { $ne: null } },
      ];
    }

    if (req.query.startDate || req.query.endDate) {
      query.createdAt = {};
      if (req.query.startDate) {
        query.createdAt.$gte = new Date(req.query.startDate);
      }
      if (req.query.endDate) {
        const end = new Date(req.query.endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    const txns = await WalletTransaction.find(query)
      .populate({
        path: "bookingId",
        select: "status scheduledAt bookingType serviceId",
        populate: { path: "serviceId", select: "serviceName" },
      })
      .populate({
        path: "withdrawalId",
        select: "payoutCode status utr payoutMode proofUrl tdsDeductedPaise paidAt requestedAmountPaise netPayoutAmountPaise",
      })
      .populate({
        path: "penaltyDeductionId",
        select: "referenceCode category gstApplicable gstAmountPaise baseAmountPaise totalAmountPaise description",
      })
      .sort({ createdAt: -1 })
      .lean();

    const enriched = txns.map((tx) => {
      const amountPaise = toPaise(tx.amountPaise ?? rupeesToPaise(tx.amount)) || 0;
      const isCredit = tx.type === "credit";
      const entryType = deriveEntryType(tx);
      const direction = tx.direction || (isCredit ? "CREDIT" : "DEBIT");
      const netAmountPaise =
        tx.netAmountPaise != null
          ? tx.netAmountPaise
          : isCredit
            ? amountPaise
            : -amountPaise;

      const withdrawalDoc =
        tx.withdrawalId && typeof tx.withdrawalId === "object" && tx.withdrawalId._id
          ? tx.withdrawalId
          : null;
      const bookingDoc =
        tx.bookingId && typeof tx.bookingId === "object" && tx.bookingId._id
          ? tx.bookingId
          : null;
      const penaltyDoc =
        tx.penaltyDeductionId &&
        typeof tx.penaltyDeductionId === "object" &&
        tx.penaltyDeductionId._id
          ? tx.penaltyDeductionId
          : null;

      return {
        ...tx,
        bookingId: bookingDoc?._id || tx.bookingId || null,
        withdrawalId: withdrawalDoc?._id || tx.withdrawalId || null,
        penaltyDeductionId: penaltyDoc?._id || tx.penaltyDeductionId || null,
        amountPaise,
        amount: tx.amount != null ? tx.amount : paiseToRupees(amountPaise),
        entryType,
        direction,
        grossAmountPaise: tx.grossAmountPaise || amountPaise,
        commissionAmountPaise: tx.commissionAmountPaise || 0,
        gstAmountPaise: tx.gstAmountPaise || penaltyDoc?.gstAmountPaise || 0,
        netAmountPaise,
        balanceAfterPaise: tx.balanceAfterPaise ?? null,
        referenceId:
          tx.referenceId ||
          penaltyDoc?.referenceCode ||
          withdrawalDoc?.payoutCode ||
          (bookingDoc?._id ? String(bookingDoc._id) : null),
        reasonNote: tx.reasonNote || tx.reason || tx.note || null,
        serviceName: bookingDoc?.serviceId?.serviceName || null,
        penaltyCategory: penaltyDoc?.category || null,
        withdrawalSummary: withdrawalDoc
          ? {
              withdrawalId: withdrawalDoc._id,
              payoutCode: withdrawalDoc.payoutCode || null,
              status: withdrawalDoc.status,
              utr: withdrawalDoc.utr || null,
              payoutMode: withdrawalDoc.payoutMode || null,
              proofUrl: withdrawalDoc.proofUrl || null,
              tdsDeductedPaise: withdrawalDoc.tdsDeductedPaise || 0,
              paidAt: withdrawalDoc.paidAt || null,
            }
          : null,
      };
    });

    res.json({ success: true, result: enriched });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};



//sk
/* REQUEST WITHDRAWAL — reserve-at-request model.
   The balance is deducted and a reserve debit ledger entry is created
   atomically with the request. On reject/cancel the reserve is refunded;
   on payout the withdrawal completes with no further balance change.
   (Legacy requests created before this model are handled at pay/reject
   time by checking for the reserve debit entry.) */
export const requestWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { amount, amountRupees: bodyAmountRupees, withdrawalAmount, amountPaise, clientIdempotencyKey } = req.body || {};
    const autoConfig = await getAutoPayoutConfig();
    const config = buildWithdrawalConfig(autoConfig);

    const rawRupees = bodyAmountRupees ?? amount ?? withdrawalAmount;
    let amountPaiseNum = null;

    if (amountPaise != null && amountPaise !== "" && Number.isFinite(Number(amountPaise))) {
      const p = Number(amountPaise);
      if (p > 0) amountPaiseNum = Math.round(p);
    } else if (rawRupees != null && rawRupees !== "" && Number.isFinite(Number(rawRupees))) {
      const r = Number(rawRupees);
      if (r > 0) amountPaiseNum = rupeesToPaise(r);
    }

    if (amountPaiseNum == null || amountPaiseNum <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount provided" });
    }
    const amountRupees = paiseToRupees(amountPaiseNum);
    if (amountRupees < config.minWithdrawal) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal amount is ₹${config.minWithdrawal}`
      });
    }

    if (amountRupees > config.maxWithdrawal) {
      return res.status(400).json({
        success: false,
        message: `Maximum withdrawal limit per request is ₹${config.maxWithdrawal}`
      });
    }

    const tech = req.technician;
    if (tech.status === "blocked" || tech.workStatus === "blocked" || tech.workStatus === "suspended") {
      return res.status(403).json({ success: false, message: "Technician account is blocked or suspended from performing withdrawals" });
    }

    // 🏦 Bank Verification Withdrawal Guard — prevent withdrawal if bank account is unverified or under review
    const kycDoc = await TechnicianKyc.findOne({ technicianId: tech._id })
      .select("bankVerified bankVerificationStatus bankDetails bankDetailsFingerprint encryptedDek")
      .lean();
    const isBankApproved = Boolean(
      kycDoc &&
      (kycDoc.bankVerified === true ||
       kycDoc.bankVerificationStatus === "approved" ||
       kycDoc.bankVerificationStatus === "VERIFIED")
    );
    if (!isBankApproved) {
      return res.status(403).json({
        success: false,
        message: "Withdrawal blocked: Your bank account details are unverified or under review. Please wait for Admin bank verification approval before requesting payouts.",
        result: {
          bankVerified: kycDoc?.bankVerified || false,
          bankVerificationStatus: kycDoc?.bankVerificationStatus || "pending"
        }
      });
    }

    // 🔒 Fingerprint guard at request time (Stage 1 manual flow): the
    // verified bank details must still match exactly what the admin approved.
    // Unlike the old automated engine, this check NEVER mutates KYC here —
    // it only rejects so an admin re-verification can resolve the drift.
    try {
      const reqDek = await getDekForKycDoc(kycDoc);
      const reqBank = decryptBankDetails(kycDoc?.bankDetails, reqDek) || {};
      const reqHasBank = Boolean(reqBank.accountNumber && reqBank.ifscCode);
      const reqHasUpi = Boolean(reqBank.upiId);
      if (!reqHasBank && !reqHasUpi) {
        return res.status(422).json({
          success: false,
          message: "Withdrawal blocked: no bank/UPI details on file. Please update your bank details and wait for verification.",
        });
      }
      const reqCurrent = fingerprintBankDetails(reqBank);
      const reqStored = kycDoc?.bankDetailsFingerprint;
      if (!reqStored || !reqCurrent || reqStored !== reqCurrent) {
        return res.status(422).json({
          success: false,
          message: "Withdrawal blocked: your bank details changed since verification. Please ask Admin to re-verify them before requesting payouts.",
        });
      }
    } catch (fpErr) {
      return res.status(422).json({
        success: false,
        message: "Withdrawal blocked: bank details could not be verified right now. Please try again later.",
      });
    }

    // Idempotency check: return existing request if key already used
    if (clientIdempotencyKey) {
      const existingKey = await WithdrawalRequest.findOne({ clientIdempotencyKey, technicianId: tech._id }).lean();
      if (existingKey) {
        return res.status(200).json({
          success: true,
          message: "Withdrawal request already submitted (idempotent)",
          result: {
            withdrawalId: existingKey._id,
            status: existingKey.status,
            amount: existingKey.amount,
            amountPaise: existingKey.amountPaise,
            payoutMode: existingKey.payoutMode,
          },
        });
      }
    }

    // Resolve the global maintenance floor. A configured floor of 0 is valid
    // and must not fall back to the legacy ₹100 default.
    const payoutSettings = resolveTechPayoutSettings(tech, autoConfig);
    const maintenanceFloorPaise = Math.max(
      0,
      toPaise(payoutSettings.minimumMaintenancePaise ?? 0)
    );
    const { availablePaise: availableBalancePaise, lienPaise, withdrawablePaise: maxPayoutPaise } = getTechnicianWithdrawableSummary(tech, maintenanceFloorPaise);

    if (amountPaiseNum > maxPayoutPaise) {
      const lienNote = lienPaise > 0 ? ` ₹${paiseToRupees(lienPaise).toFixed(2)} is held as dispute lien.` : "";
      return res.status(400).json({
        success: false,
        message:
          maintenanceFloorPaise > 0
            ? `Requested amount ₹${amountRupees.toFixed(2)} exceeds maximum withdrawable balance of ₹${paiseToRupees(maxPayoutPaise).toFixed(2)}.${lienNote} Maintenance floor of ₹${paiseToRupees(maintenanceFloorPaise).toFixed(2)} must remain in wallet.`
            : `Requested amount ₹${amountRupees.toFixed(2)} exceeds the withdrawable balance of ₹${paiseToRupees(maxPayoutPaise).toFixed(2)}.${lienNote}`,
      });
    }

    if ((tech.outstandingDuesPaise || 0) > 0) {
      return res.status(400).json({
        success: false,
        message: `Payout blocked: you have outstanding dues of ₹${paiseToRupees(tech.outstandingDuesPaise).toFixed(2)}. Dues are recovered automatically from future earnings before withdrawals.`
      });
    }

    if (await hasActivePayoutBlock(tech._id)) {
      return res.status(409).json({
        success: false,
        message: "Payout blocked: you have an active dispute or complaint on a booking. Please resolve open issues before requesting withdrawals."
      });
    }

    // Block any in-progress OR under-review payout.
    const inProgress = await WithdrawalRequest.findOne({
      technicianId: tech._id,
      status: {
        $in: ["pending", "requested", "approved", "processing", "manual_review"],
      },
    })
      .select("_id status")
      .lean();
    if (inProgress) {
      return res.status(409).json({
        success: false,
        message: "You already have a payout in progress or under review. Please wait for it to complete.",
        result: { withdrawalId: inProgress._id, status: inProgress.status },
      });
    }

    // Cooldown check (default 7 days)
    const lastPaid = await WithdrawalRequest.findOne({
      technicianId: tech._id,
      origin: "technician_request",
      status: { $in: ["paid", "approved"] },
    })
      .sort({ createdAt: -1 })
      .select("createdAt")
      .lean();
    if (lastPaid && config.cooldownMs > 0) {
      const elapsed = Date.now() - new Date(lastPaid.createdAt).getTime();
      if (elapsed < config.cooldownMs) {
        const daysLeft = Math.ceil((config.cooldownMs - elapsed) / (24 * 60 * 60 * 1000));
        return res.status(400).json({
          success: false,
          message: `Withdrawal cooldown active — retry in ${daysLeft} day(s)`,
        });
      }
    }

    let withdrawal;
    try {
      await session.withTransaction(async () => {
        // Re-check withdrawable balance inside the transaction (the
        // pre-transaction read of req.technician may be stale).
        const fresh = await TechnicianProfile.findById(tech._id).session(session);
        if (!fresh) {
          const err = new Error("Technician profile not found");
          err.statusCode = 404;
          throw err;
        }
        const { withdrawablePaise: freshMaxPayout, lienPaise: freshLien } = getTechnicianWithdrawableSummary(fresh, maintenanceFloorPaise);
        if (amountPaiseNum > freshMaxPayout) {
          const err = new Error(
            freshLien > 0
              ? "Insufficient withdrawable balance after dispute lien and maintenance floor"
              : "Insufficient withdrawable balance (maintenance floor required)"
          );
          err.statusCode = 400;
          throw err;
        }

        // Atomically move available → reserved. The
        // availableBalancePaise >= N filter makes the debit conditional so
        // concurrent requests can never overspend; walletVersion bumps for
        // optimistic-concurrency consumers. A null return means the balance
        // moved under us — abort instead of creating an unfunded request.
        const moved = await TechnicianProfile.findOneAndUpdate(
          { _id: tech._id, availableBalancePaise: { $gte: amountPaiseNum } },
          [
            {
              $set: {
                availableBalancePaise: { $subtract: ["$availableBalancePaise", amountPaiseNum] },
                inTransitPaise: { $add: ["$inTransitPaise", amountPaiseNum] },
                walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
              },
            },
          ],
          { updatePipeline: true, session, returnDocument: "after" }
        );
        if (!moved) {
          const err = new Error("Insufficient withdrawable balance (maintenance floor required)");
          err.statusCode = 400;
          throw err;
        }

        // Stage 1 manual flow: requests park in "requested" for admin
        // approval + offline bank transfer. Nothing is sent to any provider
        // here (the old automated engine call is intentionally gone).
        const payoutCode = `PAY-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
        withdrawal = await WithdrawalRequest.create(
          [
            {
              technicianId: tech._id,
              payoutCode,
              amount: amountRupees,
              amountPaise: amountPaiseNum,
              requestedAmountPaise: amountPaiseNum,
              netPayoutAmountPaise: amountPaiseNum,
              status: "requested",
              origin: "technician_request",
              requiresApproval: false,
              initiatedBy: { actorType: "technician", actorId: tech._id },
              clientIdempotencyKey: clientIdempotencyKey || undefined,
            },
          ],
          { session }
        );

        const postHoldNetBalance =
          (Math.round(moved.availableBalancePaise) || 0) -
          (Math.round(moved.outstandingDuesPaise) || 0);
        const holdNote = `Amount reserved for withdrawal request #${withdrawal[0]._id}`;

        await WalletTransaction.create(
          [
            {
              technicianId: tech._id,
              amountPaise: amountPaiseNum,
              amount: amountRupees,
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
              withdrawalId: withdrawal[0]._id,
              idempotencyKey: `withdrawal:${withdrawal[0]._id}`,
              note: holdNote,
              reasonNote: holdNote,
              createdBy: { actorType: "TECHNICIAN", actorId: tech._id, label: "Technician" },
            },
          ],
          { session }
        );
      });
    } catch (txnErr) {
      // Concurrent double-submit: the uniq_active_payout_per_technician
      // partial index (or the clientIdempotencyKey unique index) rejected the
      // second insert. Report the live active request instead of a raw 11000.
      if (txnErr?.code === 11000) {
        const live = await WithdrawalRequest.findOne({
          technicianId: tech._id,
          status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
        })
          .select("_id status amount amountPaise")
          .lean();
        if (live) {
          if (clientIdempotencyKey) {
            const sameKey = await WithdrawalRequest.findOne({
              clientIdempotencyKey,
              technicianId: tech._id,
            }).lean();
            if (sameKey && String(sameKey._id) === String(live._id)) {
              return res.status(200).json({
                success: true,
                message: "Withdrawal request already submitted (idempotent)",
                result: {
                  withdrawalId: sameKey._id,
                  status: sameKey.status,
                  amount: sameKey.amount,
                  amountPaise: sameKey.amountPaise,
                },
              });
            }
          }
          return res.status(409).json({
            success: false,
            message: "You already have a payout in progress or under review. Please wait for it to complete.",
            result: { withdrawalId: live._id, status: live.status },
          });
        }
      }
      throw txnErr;
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "WITHDRAWAL_REQUESTED",
      targetType: "WithdrawalRequest",
      targetId: withdrawal[0]._id,
      after: { amountPaise: amountPaiseNum, status: "requested", origin: "technician_request", reserved: true },
    });

    // Notify admins of the new request (best-effort: must never break the
    // committed money flow).
    try {
      const io = getIo();
      io?.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit(SOCKET_EVENTS.WITHDRAWAL_REQUESTED, {
        withdrawalId: String(withdrawal[0]._id),
        technicianId: String(tech._id),
        amount: amountRupees,
        amountPaise: amountPaiseNum,
        status: "requested",
        timestamp: new Date().toISOString(),
      });
      notifyAdmins({
        eventType: "WITHDRAWAL_REQUESTED",
        data: {
          withdrawalId: String(withdrawal[0]._id),
          technicianId: String(tech._id),
          technicianName: `${tech.fname || ""} ${tech.lname || ""}`.trim() || undefined,
          amountRupees,
          amountPaise: amountPaiseNum,
        },
        source: { type: "WithdrawalRequest", id: String(withdrawal[0]._id) },
        correlationId: String(withdrawal[0]._id),
        idempotencyKey: `withdrawal-req:${withdrawal[0]._id}`,
      }).catch(() => {});
    } catch (notifyErr) {
      console.warn("[requestWithdrawal] admin notify failed:", notifyErr.message);
    }

    return res.status(201).json({
      success: true,
      message: "Withdrawal request submitted. Admin will review and transfer the amount to your verified bank account.",
      result: {
        withdrawalId: withdrawal[0]._id,
        status: "requested",
        amount: amountRupees,
        amountPaise: amountPaiseNum,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

//sk
/* MY WITHDRAWAL REQUESTS */
export const getMyWithdrawalRequests = async (req, res) => {
  // ensureTechnician(req); // Handled by middleware //sk

  //sk
  const data = await WithdrawalRequest.find({
    technicianId: req.technician._id //sk
  }).sort({ createdAt: -1 }); //sk
  res.json({ success: true, result: data });
};

/* ================= CANCEL MY WITHDRAW ================= */
export const cancelMyWithdrawal = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    // Role check handled by verifyRoles or isTechnician if applied //sk
    if (req.user?.role !== "Technician" || !req.technician) { //sk
      return res.status(403).json({
        success: false,
        message: "Technician access only" //sk
      });
    }

    const { id } = req.params;

    let refundedToWalletPaise = 0;
    let cancelledId = null;

    await session.withTransaction(async () => {
      // Compare-and-set: only pending/requested can be cancelled. The status
      // filter makes concurrent double-clicks safe — exactly one wins.
      const updated = await WithdrawalRequest.findOneAndUpdate(
        {
          _id: id,
          technicianId: req.technician._id,
          status: { $in: ["pending", "requested"] },
        },
        {
          $set: {
            status: "cancelled",
            rejectedAt: new Date(),
            decidedAt: new Date(),
            adminNote: "Cancelled by technician",
          },
        },
        { session, returnDocument: "after" }
      );

      if (!updated) {
        const err = new Error("CANCEL_CAS_MISS");
        err.statusCode = 409;
        throw err;
      }
      cancelledId = updated._id;

      const amountPaiseNum = toPaise(updated.amountPaise ?? rupeesToPaise(updated.amount));

      // Refund the reserved amount (only if it was actually reserved —
      // legacy pre-reserve docs have no debit and must not double-credit).
      const reserveDebit = await WalletTransaction.findOne(
        { withdrawalId: updated._id, type: "debit", source: "withdraw" },
        null,
        { session }
      );

      if (reserveDebit && amountPaiseNum > 0) {
        // Move reserved → available, guarded so reserved never goes negative,
        // and bump walletVersion for optimistic-concurrency consumers.
        // H11: honor the guard — on a miss (insufficient reserved) no funds
        // moved, so no credit row is written and the shortfall is reported.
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
          try {
            await WalletTransaction.create(
              [
                {
                  technicianId: updated.technicianId,
                  amountPaise: amountPaiseNum,
                  amount: paiseToRupees(amountPaiseNum),
                  type: "credit",
                  source: "adjustment",
                  withdrawalId: updated._id,
                  idempotencyKey: `withdrawal-refund:${updated._id}`,
                  note: `Refund for cancelled withdrawal #${updated._id}`,
                },
              ],
              { session }
            );
          } catch (creditErr) {
            // Replay-safe: a retried cancel reuses the same idempotency key.
            if (creditErr?.code !== 11000) throw creditErr;
          }
          refundedToWalletPaise = amountPaiseNum;
        } else {
          refundedToWalletPaise = 0;
          await writeAuditLog({
            actor: req.user?.userId || null,
            actorRole: req.user?.role || null,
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
      action: "WITHDRAWAL_CANCELLED_BY_TECHNICIAN",
      targetType: "WithdrawalRequest",
      targetId: cancelledId,
      after: { status: "cancelled", refundedToWalletPaise },
    });

    return res.json({
      success: true,
      message: "Withdrawal request cancelled successfully",
      result: { refundedToWallet: paiseToRupees(refundedToWalletPaise), refundedToWalletPaise },
    });
  } catch (error) {
    if (error?.message === "CANCEL_CAS_MISS") {
      const current = await WithdrawalRequest.findOne({
        _id: req.params.id,
        technicianId: req.technician._id,
      })
        .select("status")
        .lean();
      if (!current) {
        return res.status(404).json({
          success: false,
          message: "Withdrawal request not found",
        });
      }
      return res.status(400).json({
        success: false,
        message:
          current.status === "processing" || current.status === "manual_review"
            ? "Withdrawal is currently being processed/verified and cannot be cancelled."
            : `Withdrawal request cannot be cancelled in status "${current.status}"`,
      });
    }
    res.status(500).json({
      success: false,
      message: error.message
    });
  } finally {
    session.endSession();
  }
};

/* GET WITHDRAWAL RECEIPT */
export const getWithdrawalReceipt = async (req, res) => {
  try {
    const { id } = req.params;
    const isTech = req.user?.role === "Technician";
    const isAdm = ["Admin", "SuperAdmin", "Owner"].includes(req.user?.role);

    if (!isTech && !isAdm) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    const query = { _id: id };
    if (isTech && req.technician) {
      query.technicianId = req.technician._id;
    }

    const withdrawal = await WithdrawalRequest.findOne(query)
      .populate({
        path: "technicianId",
        select: "userId",
        populate: { path: "userId", select: "fname lname mobileNumber email" },
      })
      .lean();

    if (!withdrawal) {
      return res.status(404).json({ success: false, message: "Receipt not found for specified payout" });
    }

    if (withdrawal.status !== "paid") {
      return res.status(422).json({
        success: false,
        message: "Official receipt is only available after payout is confirmed paid.",
      });
    }

    const techUser = withdrawal.technicianId?.userId || {};
    const requestedPaise = withdrawal.requestedAmountPaise ?? withdrawal.amountPaise ?? rupeesToPaise(withdrawal.amount);
    const netPayoutPaise = withdrawal.netPayoutAmountPaise ?? requestedPaise;

    const receipt = {
        receiptId: `RCP-${withdrawal._id.toString().slice(-8).toUpperCase()}`,
        payoutCode: withdrawal.payoutCode || null,
        issuer: "RightTouch Technologies Private Limited",
        withdrawalId: withdrawal._id,
        status: withdrawal.status,
        origin: withdrawal.origin,
        payoutMode: withdrawal.payoutMode || "UPI/IMPS",
        payoutDestination: withdrawal.payoutDestination || "Bank Account / UPI",
        payoutReference: withdrawal.payoutReference || null,
        utr: withdrawal.utr || null,
        proofUrl: withdrawal.proofUrl || null,
        financials: {
          requestedAmount: paiseToRupees(requestedPaise),
          requestedAmountPaise: requestedPaise,
          commissionDeduction: paiseToRupees(withdrawal.commissionDeductionPaise || 0),
          commissionDeductionPaise: withdrawal.commissionDeductionPaise || 0,
          penaltyDeduction: paiseToRupees(withdrawal.penaltyDeductionPaise || 0),
          penaltyDeductionPaise: withdrawal.penaltyDeductionPaise || 0,
          penaltyReason: withdrawal.penaltyReason || null,
          otherDeductions: paiseToRupees(withdrawal.otherDeductionsPaise || 0),
          otherDeductionsPaise: withdrawal.otherDeductionsPaise || 0,
          tdsDeducted: paiseToRupees(withdrawal.tdsDeductedPaise || 0),
          tdsDeductedPaise: withdrawal.tdsDeductedPaise || 0,
          tdsRateBps: withdrawal.tdsRateBps || 0,
          tdsSection: withdrawal.tdsSection || null,
          netPayoutAmount: paiseToRupees(netPayoutPaise),
          netPayoutAmountPaise: netPayoutPaise,
        },
        technician: {
          technicianId: withdrawal.technicianId?._id || withdrawal.technicianId,
          name: `${techUser.fname || ""} ${techUser.lname || ""}`.trim() || "Technician",
          mobileNumber: techUser.mobileNumber || null,
          email: techUser.email || null,
        },
        timestamps: {
          createdAt: withdrawal.createdAt,
          decidedAt: withdrawal.decidedAt,
          paidAt: withdrawal.paidAt,
          failedAt: withdrawal.failedAt,
        },
    };
    // TODO(api-contract): remove legacy top-level receipt mirror after clients migrate.
    return okLegacy(res, 200, "Payout receipt fetched successfully", { receipt });
  } catch (error) {
    return fail(res, error.statusCode || 500, error.message);
  }
};
