import mongoose from "mongoose";
import Report from "../Schemas/Report.js";
import User from "../Schemas/User.js";
import Refund from "../Schemas/Refund.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import { POST_COMPLETION_CANCELLATION_POLICY } from "./penaltyPolicyService.js";
import { notify } from "./notificationService.js";
import { writeAuditLog } from "../Utils/audit.js";
import { paiseToRupees } from "../Utils/money.js";
import { atomicWalletDebit } from "../Utils/walletDebit.js";
import { releaseOnResolution } from "../Utils/complaintFreeze.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";
import { issueStrike } from "./strikeService.js";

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

const isPenaltyCaseReport = (report) =>
  Boolean(report?.penaltyPolicy) ||
  (Number(report?.policyAmountPaise || 0) > 0 && report?.penaltyStatus && report.penaltyStatus !== "none");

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

export const recommendPostCompletionPenalty = async ({ reportId, amountPaise = null, compensationPaise = null, note, adminUser }) => {
  const now = new Date();
  const existingPre = await findPenaltyReport(reportId);

  if (!isPenaltyCaseReport(existingPre) && amountPaise == null) {
    fail("This complaint does not have a configured penalty policy");
  }

  const resolvedAmountPaise =
    amountPaise != null
      ? Math.round(Number(amountPaise))
      : Math.round(Number(existingPre.policyAmountPaise) || 0);

  if (!Number.isFinite(resolvedAmountPaise) || resolvedAmountPaise <= 0) {
    fail("Penalty amount must be greater than zero");
  }

  const resolvedCompPaise =
    compensationPaise != null
      ? Math.max(0, Math.round(Number(compensationPaise)))
      : Math.max(0, Math.round(Number(existingPre.compensationPaise) || 0));

  const report = await Report.findOneAndUpdate(
    {
      _id: reportId,
      penaltyStatus: { $in: ["none", "pending_investigation"] },
    },
    {
      $set: {
        penaltyPolicy: existingPre.penaltyPolicy || existingPre.category || POST_COMPLETION_CANCELLATION_POLICY,
        penaltyStatus: "pending_owner_approval",
        policyAmountPaise: existingPre.policyAmountPaise > 0 ? existingPre.policyAmountPaise : resolvedAmountPaise,
        recommendedPenaltyPaise: resolvedAmountPaise,
        compensationPaise: resolvedCompPaise,
        penaltyRecommendedBy: adminUser?.userId || null,
        penaltyRecommendedAt: now,
        penaltyRecommendationNote: note || null,
      },
    },
    { returnDocument: "after" }
  ).lean();

  if (!report) {
    const existing = await findPenaltyReport(reportId);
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
    before: { penaltyStatus: existingPre.penaltyStatus },
    after: {
      penaltyStatus: "pending_owner_approval",
      policyAmountPaise: report.policyAmountPaise,
      recommendedPenaltyPaise: report.recommendedPenaltyPaise,
      compensationPaise: report.compensationPaise,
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
      const preCheck = await Report.findById(reportId).session(session).lean();
      if (!preCheck) fail("Complaint not found", 404);

      if (preCheck.penaltyStatus === "pending_owner_approval" && preCheck.penaltyRecommendedBy && adminUser?.userId) {
        assertDistinctActors(
          [["Approver", adminUser.userId, "Recommender", preCheck.penaltyRecommendedBy]],
          "Penalty approver cannot be the same user who recommended it"
        );
      }

      const report = await Report.findOneAndUpdate(
        {
          _id: reportId,
          penaltyStatus: { $in: ["pending_owner_approval", "pending_investigation"] },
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
        { returnDocument: "after", session }
      ).lean();

      if (!report) {
        const existing = await Report.findById(reportId).session(session).lean();
        if (!existing) fail("Complaint not found", 404);
        if (!isPenaltyCaseReport(existing)) {
          fail("This complaint is not a penalty case");
        }
        if (existing.penaltyStatus === "applied") {
          return { report: existing, noChange: true };
        }
        if (existing.penaltyStatus === "none") {
          fail("Admin recommendation is required before applying the penalty", 409);
        }
        if (existing.penaltyStatus === "applying") {
          fail("Penalty is already being applied", 409);
        }
        fail(`Penalty case cannot be approved from status ${existing.penaltyStatus}`, 409);
      }

      const amountPaise = Math.round(Number(report.recommendedPenaltyPaise || report.policyAmountPaise) || 0);
      if (amountPaise <= 0) fail("Penalty amount is not configured for this case", 409);

      const targetParty =
        report.faultParty === "customer" || report.againstType === "customer"
          ? "customer"
          : "technician";

      let reserveDebitedPaise = 0;
      let availableDebitedPaise = 0;
      let duesAddedPaise = 0;
      let customerDuesAddedPaise = 0;
      let penaltyTransactionId = null;

      if (targetParty === "customer") {
        // Customer penalty: deduct from draft/verified refund on the booking first,
        // otherwise add shortfall to User.customerDuesPaise (hard booking block).
        let remaining = amountPaise;
        const openRefund = await Refund.findOne({
          bookingId: report.bookingId,
          status: { $in: ["draft", "verified"] },
        }).session(session);

        if (openRefund && (openRefund.netRefundPaise || 0) > 0) {
          const deductedFromRefund = Math.min(openRefund.netRefundPaise, remaining);
          openRefund.materialCostPaise = (openRefund.materialCostPaise || 0) + deductedFromRefund;
          openRefund.netRefundPaise = Math.max(0, openRefund.netRefundPaise - deductedFromRefund);
          await openRefund.save({ session });
          remaining -= deductedFromRefund;
        }

        if (remaining > 0 && report.customerId) {
          await User.updateOne(
            { _id: report.customerId },
            { $inc: { customerDuesPaise: remaining } },
            { session }
          );
          customerDuesAddedPaise = remaining;
        }

        // Technician compensation credit happens ONLY after the penalty case is approved.
        const compPaise = Math.max(0, Math.round(Number(report.compensationPaise) || 0));
        if (compPaise > 0 && report.technicianId) {
          const compTech = await TechnicianProfile.findById(report.technicianId)
            .select("availableBalancePaise")
            .session(session)
            .lean();
          if (compTech) {
            const newAvail = (compTech.availableBalancePaise || 0) + compPaise;
            await TechnicianProfile.updateOne(
              { _id: report.technicianId },
              {
                $inc: { availableBalancePaise: compPaise, lifetimeEarnedPaise: compPaise, walletVersion: 1 },
                $set: { walletBalance: paiseToRupees(newAvail) },
              },
              { session }
            );
            try {
              const [compTxn] = await WalletTransaction.create(
                [
                  {
                    technicianId: report.technicianId,
                    bookingId: report.bookingId,
                    amountPaise: compPaise,
                    amount: paiseToRupees(compPaise),
                    type: "credit",
                    source: "bonus",
                    idempotencyKey: `penalty-compensation:${report._id}`,
                    note: `Approved compensation for complaint #${report._id}`,
                    reason: note || null,
                  },
                ],
                { session }
              );
              penaltyTransactionId = compTxn?._id || null;
            } catch (e) {
              if (e?.code !== 11000) throw e;
            }
          }
        }
      } else {
        if (!report.technicianId) fail("Penalty case has no technician", 409);

        const technician = await TechnicianProfile.findById(report.technicianId)
          .select("availableBalancePaise reserveBalancePaise walletBalance")
          .session(session)
          .lean();
        if (!technician) fail("Technician profile not found", 409);

        // Unified recovery order: reserveBalancePaise -> availableBalancePaise -> outstandingDuesPaise
        const debitResult = await atomicWalletDebit({
          technicianId: technician._id,
          amountPaise,
          reason: note || "Post-completion cancellation penalty",
          idempotencyKey: `penalty-case:${report._id}`,
          source: "penalty",
          bookingId: report.bookingId,
          session,
          allowDues: true,
        });

        reserveDebitedPaise = debitResult.reserve;
        availableDebitedPaise = debitResult.available;
        duesAddedPaise = debitResult.dues;
        penaltyTransactionId = debitResult.transactionIds?.[0] || null;

        // Keep legacy walletBalance rupee mirror synced
        const updatedTech = await TechnicianProfile.findById(technician._id)
          .select("availableBalancePaise")
          .session(session)
          .lean();
        if (updatedTech) {
          await TechnicianProfile.updateOne(
            { _id: technician._id },
            { $set: { walletBalance: paiseToRupees(updatedTech.availableBalancePaise || 0) } },
            { session }
          );
        }
      }

      // Issue strike for approved fault party (idempotent per report)
      const partyId = targetParty === "customer" ? report.customerId : report.technicianId;
      if (partyId) {
        await issueStrike({
          partyType: targetParty,
          partyId,
          reportId: report._id,
          bookingId: report.bookingId,
          reason: report.category || "penalty_applied",
          weight: 1,
          issuedBy: adminUser?.userId || null,
          session,
        });
      }

      const applied = await Report.findOneAndUpdate(
        { _id: report._id, penaltyStatus: "applying" },
        {
          $set: {
            penaltyStatus: "applied",
            penaltyAmount: paiseToRupees(amountPaise),
            penaltyAmountPaise: amountPaise,
            approvedPenaltyPaise: amountPaise,
            penaltyAppliedPaise: amountPaise,
            penaltyDuesPaise: targetParty === "customer" ? customerDuesAddedPaise : duesAddedPaise,
            customerDuesAddedPaise,
            compensationCredited: targetParty === "customer" && (report.compensationPaise || 0) > 0,
            penaltyTransactionId,
            penaltyApprovedBy: adminUser?.userId || null,
            penaltyApprovedAt: now,
            penaltyAppliedAt: now,
            faultParty: targetParty,
          },
        },
        { returnDocument: "after", session }
      ).lean();

      if (!applied) fail("Penalty case could not be finalised", 409);

      // Release hold & lien only if complaint status is ALSO terminal
      await releaseOnResolution({
        bookingId: applied.bookingId,
        reportId: applied._id,
        session,
      });

      return {
        report: applied,
        noChange: false,
        reserveDebitedPaise,
        availableDebitedPaise,
        duesAddedPaise,
        customerDuesAddedPaise,
      };
    });
  } finally {
    await session.endSession();
  }
};

export const applyPostCompletionPenaltyDirect = async ({
  reportId,
  amountPaise = null,
  compensationPaise = null,
  note,
  adminUser,
}) => {
  const now = new Date();
  const existing = await findPenaltyReport(reportId);

  if (existing.penaltyStatus === "applied") {
    return { report: existing, noChange: true };
  }
  if (existing.penaltyStatus === "pending_owner_approval") {
    fail(
      "This penalty is already awaiting Owner approval. Use the approval action instead.",
      409
    );
  }
  if (existing.penaltyStatus === "applying") {
    fail("Penalty is already being applied", 409);
  }
  if (!["none", "pending_investigation"].includes(existing.penaltyStatus)) {
    fail(
      `Penalty cannot be applied directly from status ${existing.penaltyStatus}`,
      409
    );
  }

  const resolvedAmountPaise =
    amountPaise != null
      ? Math.round(Number(amountPaise))
      : Math.round(
          Number(existing.recommendedPenaltyPaise || existing.policyAmountPaise) || 0
        );
  if (!Number.isFinite(resolvedAmountPaise) || resolvedAmountPaise <= 0) {
    fail("Penalty amount must be greater than zero");
  }

  const resolvedCompensationPaise =
    compensationPaise != null
      ? Math.max(0, Math.round(Number(compensationPaise)))
      : Math.max(0, Math.round(Number(existing.compensationPaise) || 0));

  const report = await Report.findOneAndUpdate(
    {
      _id: reportId,
      penaltyStatus: { $in: ["none", "pending_investigation"] },
    },
    {
      $set: {
        penaltyPolicy:
          existing.penaltyPolicy ||
          existing.category ||
          POST_COMPLETION_CANCELLATION_POLICY,
        penaltyStatus: "pending_investigation",
        policyAmountPaise: resolvedAmountPaise,
        recommendedPenaltyPaise: resolvedAmountPaise,
        compensationPaise: resolvedCompensationPaise,
        penaltyRecommendationNote: note || null,
      },
    },
    { returnDocument: "after" }
  ).lean();

  if (!report) {
    const latest = await findPenaltyReport(reportId);
    if (latest.penaltyStatus === "applied") {
      return { report: latest, noChange: true };
    }
    if (latest.penaltyStatus === "applying") {
      fail("Penalty is already being applied", 409);
    }
    fail(`Penalty cannot be applied directly from status ${latest.penaltyStatus}`, 409);
  }

  const result = await applyPenaltyTransaction({ reportId, note, adminUser });

  if (!result.noChange) {
    await writePenaltyAudit({
      action: "PENALTY_APPLIED_DIRECTLY",
      report: result.report,
      adminUser,
      before: {
        penaltyStatus: existing.penaltyStatus,
        recommendedPenaltyPaise: existing.recommendedPenaltyPaise || null,
      },
      after: {
        penaltyStatus: "applied",
        penaltyAmountPaise: result.report.penaltyAppliedPaise,
        note: note || null,
      },
      reason: note || null,
    });
  }

  return { ...result, appliedDirectly: true, directAppliedAt: now };
};

export const approvePostCompletionPenalty = async ({ reportId, note, adminUser }) => {
  const result = await applyPenaltyTransaction({ reportId, note, adminUser });
  if (result.noChange) return result;

  const { report, reserveDebitedPaise, availableDebitedPaise, duesAddedPaise } = result;

  try {
    await notifyPenaltyOutcome({
      report,
      eventType: "PENALTY_APPLIED",
      data: {
        reportId: String(report._id),
        bookingId: String(report.bookingId),
        amountRupees: paiseToRupees(report.penaltyAppliedPaise),
        deductedRupees: paiseToRupees(reserveDebitedPaise + availableDebitedPaise),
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
      reserveDebitedPaise,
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
      penaltyStatus: { $in: ["pending_owner_approval", "pending_investigation"] },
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
    { returnDocument: "after" }
  ).lean();

  if (!report) {
    const existing = await findPenaltyReport(reportId);
    if (!isPenaltyCaseReport(existing)) {
      fail("This complaint is not a penalty case");
    }
    if (existing.penaltyStatus === targetStatus) {
      return { report: existing, noChange: true };
    }
    if (existing.penaltyStatus === "applied") {
      fail("Penalty has already been applied", 409);
    }
    fail(`Penalty case cannot be ${targetStatus} from status ${existing.penaltyStatus}`, 409);
  }

  await releaseOnResolution({ bookingId: report.bookingId, reportId: report._id }).catch(() => {});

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
    { returnDocument: "after" }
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
 * Reversal reduces outstandingDuesPaise first, then credits availableBalancePaise,
 * capped by the remaining cumulative applied penalty amount.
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

      if (report.reversalRecommendedBy && adminUser?.userId) {
        assertDistinctActors(
          [["Approver", adminUser.userId, "Recommender", report.reversalRecommendedBy]],
          "Penalty reversal approver cannot be the same user who recommended it"
        );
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
        fail("Reversal amount cannot exceed remaining penalty", 400);
      }

      if (report.faultParty === "customer" && report.customerId) {
        const user = await User.findById(report.customerId).session(session);
        const currentCustDues = user?.customerDuesPaise || 0;
        const cleared = Math.min(currentCustDues, reversalPaise);
        if (cleared > 0) {
          await User.updateOne(
            { _id: report.customerId },
            { $inc: { customerDuesPaise: -cleared } },
            { session }
          );
        }

        const newTotalReversed = alreadyReversed + reversalPaise;
        const targetStatus = newTotalReversed >= (report.penaltyAppliedPaise || 0) ? "reversed" : "partially_reversed";
        report.penaltyStatus = targetStatus;
        report.reversedPenaltyPaise = newTotalReversed;
        report.reversalApprovedBy = adminUser?.userId || null;
        report.reversalApprovedAt = now;
        report.reversalNote = note || null;
        await report.save({ session });

        return {
          report: report.toObject(),
          reversalPaise,
          duesCleared: cleared,
          balanceCredited: 0,
          transactionId: null,
        };
      }

      const techProfile = await TechnicianProfile.findById(report.technicianId).session(session);
      if (!techProfile) fail("Technician profile not found", 404);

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

      const [txn] = await WalletTransaction.create(
        [
          {
            technicianId: techProfile._id,
            bookingId: report.bookingId,
            amountPaise: reversalPaise,
            amount: paiseToRupees(reversalPaise),
            type: "credit",
            source: "penalty_reversal",
            idempotencyKey: `penalty-reversal:${report._id}:${alreadyReversed}:${reversalPaise}`,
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
    { returnDocument: "after" }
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
