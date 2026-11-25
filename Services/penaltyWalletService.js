import mongoose from "mongoose";
import Report from "../Schemas/Report.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import {
  POST_COMPLETION_CANCELLATION_POLICY,
} from "./penaltyPolicyService.js";
import { notify } from "./notificationService.js";
import { writeAuditLog } from "../Utils/audit.js";
import { paiseToRupees } from "../Utils/money.js";

const fail = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  throw err;
};

const findPenaltyReport = async (reportId) => {
  const report = await Report.findById(reportId).lean();
  if (!report) fail("Complaint not found", 404);
  return report;
};

const notifyPenaltyOutcome = async ({ report, eventType, data, keySuffix }) => {
  if (!report.technicianId) return;
  await notify({
    eventType,
    recipientId: report.technicianId,
    recipientType: "technician",
    data,
    source: { type: "report", id: String(report._id) },
    correlationId: String(report._id),
    idempotencyKey: `penalty:${report._id}:${keySuffix}:technician:${report.technicianId}`,
  });
};

const writePenaltyAudit = async ({ action, report, adminUser, before, after, reason }) => {
  await writeAuditLog({
    action,
    targetType: "Report",
    targetId: report._id,
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Admin",
    before,
    after,
    reason,
  });
};

export const recommendPostCompletionPenalty = async ({ reportId, note, adminUser }) => {
  const now = new Date();
  const report = await Report.findOneAndUpdate(
    {
      _id: reportId,
      penaltyPolicy: POST_COMPLETION_CANCELLATION_POLICY,
      penaltyStatus: "pending_investigation",
    },
    [
      {
        $set: {
          penaltyStatus: "pending_owner_approval",
          recommendedPenaltyPaise: { $ifNull: ["$policyAmountPaise", 0] },
          penaltyRecommendedBy: adminUser?.userId || null,
          penaltyRecommendedAt: now,
          penaltyRecommendationNote: note || null,
        },
      },
    ],
    { new: true }
  ).lean();

  if (!report) {
    const existing = await findPenaltyReport(reportId);
    if (existing.penaltyPolicy !== POST_COMPLETION_CANCELLATION_POLICY) {
      fail("This complaint is not a post-completion cancellation penalty case");
    }
    if (existing.penaltyStatus === "pending_owner_approval") {
      return { report: existing, noChange: true };
    }
    if (existing.penaltyStatus === "applied") {
      return { report: existing, noChange: true };
    }
    if (existing.penaltyStatus === "applying") {
      fail("Penalty is already being applied", 409);
    }
    fail(`Penalty case cannot be recommended from status ${existing.penaltyStatus}`, 409);
  }

  await writePenaltyAudit({
    action: "PENALTY_RECOMMENDED",
    report,
    adminUser,
    before: { penaltyStatus: "pending_investigation" },
    after: {
      penaltyStatus: "pending_owner_approval",
      policyAmountPaise: report.policyAmountPaise,
      recommendedPenaltyPaise: report.recommendedPenaltyPaise,
      note: note || null,
    },
    reason: note || null,
  });

  return { report, noChange: false };
};

const applyPenaltyTransaction = async ({ reportId, note, adminUser }) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const now = new Date();
      const report = await Report.findOneAndUpdate(
        {
          _id: reportId,
          penaltyPolicy: POST_COMPLETION_CANCELLATION_POLICY,
          penaltyStatus: "pending_owner_approval",
        },
        {
          $set: {
            penaltyStatus: "applying",
            penaltyDecision: "approve",
            penaltyDecidedBy: adminUser?.userId || null,
            penaltyDecidedAt: now,
            penaltyDecisionNote: note || null,
          },
        },
        { new: true, session }
      ).lean();

      if (!report) {
        const existing = await Report.findById(reportId).session(session).lean();
        if (!existing) fail("Complaint not found", 404);
        if (existing.penaltyPolicy !== POST_COMPLETION_CANCELLATION_POLICY) {
          fail("This complaint is not a post-completion cancellation penalty case");
        }
        if (existing.penaltyStatus === "applied") {
          return { report: existing, noChange: true };
        }
        if (existing.penaltyStatus === "pending_investigation") {
          fail("Admin recommendation is required before applying the penalty", 409);
        }
        if (existing.penaltyStatus === "applying") {
          fail("Penalty is already being applied", 409);
        }
        fail(`Penalty case cannot be approved from status ${existing.penaltyStatus}`, 409);
      }

      const amountPaise = Math.round(Number(report.policyAmountPaise) || 0);
      if (amountPaise <= 0) fail("Penalty amount is not configured for this case", 409);
      if (!report.technicianId) fail("Penalty case has no technician", 409);

      const technician = await TechnicianProfile.findById(report.technicianId)
        .select("availableBalancePaise walletBalance")
        .session(session)
        .lean();
      if (!technician) fail("Technician profile not found", 409);

      const availablePaise = Math.max(0, Math.round(Number(technician.availableBalancePaise) || 0));
      const availableDebitedPaise = Math.min(amountPaise, availablePaise);
      const duesAddedPaise = amountPaise - availableDebitedPaise;

      const increments = {
        outstandingDuesPaise: duesAddedPaise,
        walletVersion: 1,
      };
      if (availableDebitedPaise > 0) {
        increments.availableBalancePaise = -availableDebitedPaise;
      }

      await TechnicianProfile.updateOne(
        { _id: technician._id },
        {
          $inc: increments,
          $set: { walletBalance: paiseToRupees(availablePaise - availableDebitedPaise) },
        },
        { session }
      );

      let penaltyTransactionId = null;
      if (availableDebitedPaise > 0) {
        const [transaction] = await WalletTransaction.create(
          [
            {
              technicianId: technician._id,
              bookingId: report.bookingId,
              amountPaise: availableDebitedPaise,
              amount: paiseToRupees(availableDebitedPaise),
              type: "debit",
              source: "penalty",
              idempotencyKey: `penalty-case:${report._id}`,
              note: "Post-completion cancellation penalty",
              reason: note || null,
            },
          ],
          { session }
        );
        penaltyTransactionId = transaction._id;
      }

      const applied = await Report.findOneAndUpdate(
        { _id: report._id, penaltyStatus: "applying" },
        {
          $set: {
            penaltyStatus: "applied",
            penaltyAmount: paiseToRupees(amountPaise),
            approvedPenaltyPaise: amountPaise,
            penaltyAppliedPaise: amountPaise,
            penaltyDuesPaise: duesAddedPaise,
            penaltyTransactionId,
            penaltyApprovedBy: adminUser?.userId || null,
            penaltyApprovedAt: now,
            penaltyAppliedAt: now,
            faultParty: "technician",
          },
        },
        { new: true, session }
      ).lean();

      if (!applied) fail("Penalty case could not be finalised", 409);

      return {
        report: applied,
        noChange: false,
        availableDebitedPaise,
        duesAddedPaise,
      };
    });
  } finally {
    await session.endSession();
  }
};

export const approvePostCompletionPenalty = async ({ reportId, note, adminUser }) => {
  const result = await applyPenaltyTransaction({ reportId, note, adminUser });
  if (result.noChange) return result;

  const { report, availableDebitedPaise, duesAddedPaise } = result;

  try {
    await notifyPenaltyOutcome({
      report,
      eventType: "PENALTY_APPLIED",
      data: {
        reportId: String(report._id),
        bookingId: String(report.bookingId),
        amountRupees: paiseToRupees(report.penaltyAppliedPaise),
        deductedRupees: paiseToRupees(availableDebitedPaise),
        duesRupees: paiseToRupees(duesAddedPaise),
      },
      keySuffix: "applied",
    });
  } catch (err) {
    console.error("Penalty notification error:", err.message);
  }

  await writePenaltyAudit({
    action: "PENALTY_APPLIED",
    report,
    adminUser,
    before: { penaltyStatus: "pending_owner_approval" },
    after: {
      penaltyStatus: "applied",
      penaltyAppliedPaise: report.penaltyAppliedPaise,
      availableDebitedPaise,
      duesAddedPaise,
      penaltyTransactionId: report.penaltyTransactionId,
      note: note || null,
    },
    reason: note || null,
  });

  return result;
};

const decidePenalty = async ({ reportId, note, adminUser, decision }) => {
  const isReject = decision === "reject";
  if (isReject && !note?.trim()) fail("A rejection reason is required");

  const now = new Date();
  const targetStatus = isReject ? "rejected" : "waived";
  const report = await Report.findOneAndUpdate(
    {
      _id: reportId,
      penaltyPolicy: POST_COMPLETION_CANCELLATION_POLICY,
      penaltyStatus: "pending_owner_approval",
    },
    {
      $set: {
        penaltyStatus: targetStatus,
        penaltyDecision: decision,
        penaltyDecidedBy: adminUser?.userId || null,
        penaltyDecidedAt: now,
        penaltyDecisionNote: note?.trim() || null,
      },
    },
    { new: true }
  ).lean();

  if (!report) {
    const existing = await findPenaltyReport(reportId);
    if (existing.penaltyPolicy !== POST_COMPLETION_CANCELLATION_POLICY) {
      fail("This complaint is not a post-completion cancellation penalty case");
    }
    if (existing.penaltyStatus === targetStatus) {
      return { report: existing, noChange: true };
    }
    if (existing.penaltyStatus === "applied") {
      fail("Penalty has already been applied", 409);
    }
    fail(`Penalty case cannot be ${targetStatus} from status ${existing.penaltyStatus}`, 409);
  }

  try {
    await notifyPenaltyOutcome({
      report,
      eventType: "PENALTY_CLEARED",
      data: {
        reportId: String(report._id),
        bookingId: String(report.bookingId),
        status: targetStatus,
        reason: note?.trim() || null,
      },
      keySuffix: targetStatus,
    });
  } catch (err) {
    console.error("Penalty notification error:", err.message);
  }

  await writePenaltyAudit({
    action: isReject ? "PENALTY_REJECTED" : "PENALTY_WAIVED",
    report,
    adminUser,
    before: { penaltyStatus: "pending_owner_approval" },
    after: { penaltyStatus: targetStatus, note: note?.trim() || null },
    reason: note?.trim() || null,
  });

  return { report, noChange: false };
};

export const rejectPostCompletionPenalty = async ({ reportId, note, adminUser }) =>
  decidePenalty({ reportId, note, adminUser, decision: "reject" });

export const waivePostCompletionPenalty = async ({ reportId, note, adminUser }) =>
  decidePenalty({ reportId, note, adminUser, decision: "waive" });

/**
 * Reversal Phase 1: Admin or Owner recommends reversing an applied penalty (full or partial).
 */
export const recommendPenaltyReversal = async ({ reportId, amountPaise, note, adminUser }) => {
  const report = await findPenaltyReport(reportId);
  if (!["applied", "partially_reversed"].includes(report.penaltyStatus)) {
    fail(`Cannot recommend reversal for complaint with penalty status "${report.penaltyStatus}"`, 400);
  }

  const alreadyReversed = report.reversedPenaltyPaise || 0;
  const remainingPenalty = (report.penaltyAppliedPaise || 0) - alreadyReversed;
  if (remainingPenalty <= 0) {
    fail("This penalty has already been fully reversed", 400);
  }

  const reversalPaise = amountPaise != null ? Math.round(Number(amountPaise)) : remainingPenalty;
  if (!Number.isFinite(reversalPaise) || reversalPaise <= 0) {
    fail("Reversal amount must be greater than zero", 400);
  }
  if (reversalPaise > remainingPenalty) {
    fail(`Reversal amount (₹${paiseToRupees(reversalPaise)}) cannot exceed remaining penalty (₹${paiseToRupees(remainingPenalty)})`, 400);
  }

  const now = new Date();
  const updated = await Report.findByIdAndUpdate(
    reportId,
    {
      $set: {
        penaltyStatus: "reversal_recommended",
        recommendedReversalPaise: reversalPaise,
        reversalRecommendedBy: adminUser?.userId || null,
        reversalRecommendedAt: now,
        reversalRecommendationNote: note || null,
      },
    },
    { new: true }
  ).lean();

  await writePenaltyAudit({
    action: "PENALTY_REVERSAL_RECOMMENDED",
    report: updated,
    adminUser,
    before: { penaltyStatus: report.penaltyStatus },
    after: {
      penaltyStatus: "reversal_recommended",
      recommendedReversalPaise: reversalPaise,
      note: note || null,
    },
    reason: note || null,
  });

  return { report: updated };
};

/**
 * Reversal Phase 2: Owner approves the penalty reversal with ledger credit.
 */
export const approvePenaltyReversal = async ({ reportId, amountPaise, note, adminUser }) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const now = new Date();
      const report = await Report.findById(reportId).session(session);
      if (!report) fail("Complaint not found", 404);

      if (!["applied", "reversal_recommended", "partially_reversed"].includes(report.penaltyStatus)) {
        fail(`Cannot approve reversal for complaint with penalty status "${report.penaltyStatus}"`, 400);
      }

      const alreadyReversed = report.reversedPenaltyPaise || 0;
      const remainingPenalty = (report.penaltyAppliedPaise || 0) - alreadyReversed;
      if (remainingPenalty <= 0) {
        fail("This penalty has already been fully reversed", 400);
      }

      const reversalPaise = amountPaise != null
        ? Math.round(Number(amountPaise))
        : (report.recommendedReversalPaise || remainingPenalty);

      if (!Number.isFinite(reversalPaise) || reversalPaise <= 0) {
        fail("Reversal amount must be greater than zero", 400);
      }
      if (reversalPaise > remainingPenalty) {
        fail(`Reversal amount cannot exceed remaining penalty`, 400);
      }

      const techProfile = await TechnicianProfile.findById(report.technicianId).session(session);
      if (!techProfile) fail("Technician profile not found", 404);

      // Settle against outstanding dues first, rest to available balance
      const currentDues = techProfile.outstandingDuesPaise || 0;
      const duesCleared = Math.min(currentDues, reversalPaise);
      const balanceCredited = reversalPaise - duesCleared;

      const newAvailable = (techProfile.availableBalancePaise || 0) + balanceCredited;
      const newDues = Math.max(0, currentDues - duesCleared);

      await TechnicianProfile.updateOne(
        { _id: techProfile._id },
        {
          $set: {
            availableBalancePaise: newAvailable,
            outstandingDuesPaise: newDues,
            walletBalance: paiseToRupees(newAvailable),
          },
          $inc: { walletVersion: 1 },
        },
        { session }
      );

      // Create ledger WalletTransaction
      const [txn] = await WalletTransaction.create(
        [
          {
            technicianId: techProfile._id,
            bookingId: report.bookingId,
            amountPaise: reversalPaise,
            amount: paiseToRupees(reversalPaise),
            type: "credit",
            source: "penalty_reversal",
            idempotencyKey: `penalty-reversal:${report._id}:${Date.now()}`,
            note: `Penalty reversal approved by ${adminUser?.role || "Owner"}`,
            reason: note || report.reversalRecommendationNote || null,
          },
        ],
        { session }
      );

      const newTotalReversed = alreadyReversed + reversalPaise;
      const isFullReversal = newTotalReversed >= (report.penaltyAppliedPaise || 0);
      const targetStatus = isFullReversal ? "reversed" : "partially_reversed";

      report.penaltyStatus = targetStatus;
      report.reversedPenaltyPaise = newTotalReversed;
      report.reversalTransactionId = txn._id;
      report.reversalApprovedBy = adminUser?.userId || null;
      report.reversalApprovedAt = now;
      report.reversalNote = note || null;
      await report.save({ session });

      return {
        report: report.toObject(),
        reversalPaise,
        duesCleared,
        balanceCredited,
        transactionId: txn._id,
      };
    });
  } finally {
    await session.endSession();
  }
};

/**
 * Reversal Phase 3: Owner rejects the recommended reversal.
 */
export const rejectPenaltyReversal = async ({ reportId, note, adminUser }) => {
  const report = await findPenaltyReport(reportId);
  if (report.penaltyStatus !== "reversal_recommended") {
    fail(`Cannot reject reversal for complaint with status "${report.penaltyStatus}"`, 400);
  }

  const fallbackStatus = (report.reversedPenaltyPaise || 0) > 0 ? "partially_reversed" : "applied";
  const updated = await Report.findByIdAndUpdate(
    reportId,
    {
      $set: {
        penaltyStatus: fallbackStatus,
        reversalNote: note ? `Rejection reason: ${note}` : null,
      },
    },
    { new: true }
  ).lean();

  await writePenaltyAudit({
    action: "PENALTY_REVERSAL_REJECTED",
    report: updated,
    adminUser,
    before: { penaltyStatus: "reversal_recommended" },
    after: { penaltyStatus: fallbackStatus, note: note || null },
    reason: note || null,
  });

  return { report: updated };
};
