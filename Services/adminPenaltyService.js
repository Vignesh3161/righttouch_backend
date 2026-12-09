import crypto from "node:crypto";
import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianPenaltyDeduction, {
  PENALTY_CATEGORIES,
} from "../Schemas/TechnicianPenaltyDeduction.js";
import { atomicWalletDebit } from "../Utils/walletDebit.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import { writeAuditLog } from "../Utils/audit.js";
import { notify } from "./notificationService.js";
import { paiseToRupees, toPaise } from "../Utils/money.js";

const GST_RATE_BPS = 1800; // 18% GST on kits / physical goods

const httpError = (statusCode, message, code = null) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
};

const generatePenaltyRef = () => {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `PEN-${stamp}-${suffix}`;
};

/**
 * Create a structured Admin penalty/deduction (LATE_ARRIVAL, NO_SHOW,
 * DAMAGE_CLAIM, UNIFORM_KIT, ADVANCE_RECOVERY, OTHER), apply optional 18% GST,
 * atomically debit the technician wallet (cascading excess to outstandingDuesPaise),
 * write an append-only WalletTransaction, and notify the technician immediately.
 */
export const createStructuredPenalty = async ({
  technicianId,
  bookingId = null,
  category,
  baseAmountPaise,
  gstApplicable = false,
  description,
  adminUser,
}) => {
  if (!mongoose.Types.ObjectId.isValid(technicianId)) {
    throw httpError(400, "Valid technicianId is required", "INVALID_TECHNICIAN");
  }
  const normalizedCat = String(category || "").trim().toUpperCase();
  if (!PENALTY_CATEGORIES.includes(normalizedCat)) {
    throw httpError(
      400,
      `category must be one of ${PENALTY_CATEGORIES.join(", ")}`,
      "INVALID_CATEGORY"
    );
  }
  const basePaise = toPaise(baseAmountPaise);
  if (!Number.isInteger(basePaise) || basePaise <= 0) {
    throw httpError(400, "baseAmountPaise must be a positive integer", "INVALID_AMOUNT");
  }
  const cleanDescription = String(description || "").trim();
  if (cleanDescription.length < 5) {
    throw httpError(400, "A passbook description of at least 5 characters is required", "DESCRIPTION_REQUIRED");
  }

  let normalizedBookingId = null;
  if (bookingId != null && String(bookingId).trim() !== "") {
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      throw httpError(400, "Invalid bookingId", "INVALID_BOOKING");
    }
    const bookingExists = await ServiceBooking.exists({ _id: bookingId, technicianId });
    if (!bookingExists) {
      throw httpError(404, "Linked booking not found for this technician", "BOOKING_NOT_FOUND");
    }
    normalizedBookingId = bookingId;
  }

  const techExists = await TechnicianProfile.exists({ _id: technicianId });
  if (!techExists) {
    throw httpError(404, "Technician not found", "TECHNICIAN_NOT_FOUND");
  }

  const applyGst = Boolean(gstApplicable);
  const gstRateBps = applyGst ? GST_RATE_BPS : 0;
  const gstAmountPaise = applyGst ? Math.round((basePaise * gstRateBps) / 10000) : 0;
  const totalAmountPaise = basePaise + gstAmountPaise;
  const referenceCode = generatePenaltyRef();

  const session = await mongoose.startSession();
  let deductionDoc = null;
  let debitResult = null;

  try {
    await session.withTransaction(async () => {
      const [created] = await TechnicianPenaltyDeduction.create(
        [
          {
            referenceCode,
            technicianId,
            bookingId: normalizedBookingId,
            category: normalizedCat,
            baseAmountPaise: basePaise,
            gstApplicable: applyGst,
            gstRateBps,
            gstAmountPaise,
            totalAmountPaise,
            description: cleanDescription,
            createdBy: adminUser.userId,
            status: "applied",
          },
        ],
        { session }
      );

      debitResult = await atomicWalletDebit({
        technicianId,
        amountPaise: totalAmountPaise,
        reason: `${normalizedCat}: ${cleanDescription}`,
        idempotencyKey: `penalty-deduction:${created._id}`,
        source: "penalty",
        bookingId: normalizedBookingId,
        session,
        allowDues: true,
        entryType: "PENALTY",
        grossAmountPaise: basePaise,
        gstAmountPaise,
        referenceId: referenceCode,
        penaltyDeductionId: created._id,
        reasonNote: cleanDescription,
        createdBy: {
          actorType: "ADMIN",
          actorId: adminUser.userId,
          label: adminUser.role || "Admin",
        },
      });

      await TechnicianPenaltyDeduction.updateOne(
        { _id: created._id },
        { $set: { ledgerTransactionIds: debitResult.transactionIds } },
        { session }
      );

      deductionDoc = await TechnicianPenaltyDeduction.findById(created._id)
        .session(session)
        .lean();
    });
  } finally {
    session.endSession();
  }

  await writeAuditLog({
    actor: adminUser.userId,
    actorRole: adminUser.role || "Owner",
    action: "TECHNICIAN_PENALTY_DEDUCTION_CREATED",
    targetType: "TechnicianPenaltyDeduction",
    targetId: deductionDoc._id,
    after: {
      referenceCode,
      technicianId: String(technicianId),
      bookingId: normalizedBookingId ? String(normalizedBookingId) : null,
      category: normalizedCat,
      baseAmountPaise: basePaise,
      gstAmountPaise,
      totalAmountPaise,
      debitBreakdown: debitResult,
    },
    reason: cleanDescription,
  });

  const deductedPaise = (debitResult?.reserve || 0) + (debitResult?.available || 0);
  const duesAddedPaise = debitResult?.dues || 0;

  // Notify technician immediately via unified notification service (best-effort)
  await notify({
    eventType: "PENALTY_APPLIED",
    recipientId: technicianId,
    recipientType: "technician",
    data: {
      referenceCode,
      category: normalizedCat,
      amountPaise: totalAmountPaise,
      amountRupees: paiseToRupees(totalAmountPaise),
      deductedRupees: paiseToRupees(deductedPaise),
      duesRupees: paiseToRupees(duesAddedPaise),
      reason: cleanDescription,
      bookingId: normalizedBookingId ? String(normalizedBookingId) : null,
      netBalancePaise: debitResult?.netBalancePaise ?? null,
    },
    source: { type: "penalty_deduction", id: String(deductionDoc._id) },
    correlationId: referenceCode,
    idempotencyKey: `penalty-deduction:${deductionDoc._id}:tech:${technicianId}`,
  }).catch((err) => {
    console.warn("[adminPenaltyService] Failed to notify technician:", err.message);
  });

  return {
    deduction: deductionDoc,
    debit: debitResult,
  };
};

/**
 * List structured penalty/deduction rows for a technician (newest first).
 */
export const listTechnicianPenalties = async ({ technicianId, page = 1, limit = 20 }) => {
  if (!mongoose.Types.ObjectId.isValid(technicianId)) {
    throw httpError(400, "Valid technicianId is required", "INVALID_TECHNICIAN");
  }
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;

  // AD1: automatic penalties (technician cancel, no-show, …) are written only
  // to the wallet ledger, not as structured deductions, so this list showed
  // nothing for them. Merge both sources, newest first.
  const legacyFilter = { technicianId, source: "penalty", type: "debit", penaltyDeductionId: null };
  const window = skip + safeLimit;
  const [structured, structuredTotal, legacy, legacyTotal] = await Promise.all([
    TechnicianPenaltyDeduction.find({ technicianId })
      .populate("bookingId", "status scheduledAt bookingType serviceId")
      .populate("createdBy", "fname lname role")
      .sort({ createdAt: -1 })
      .limit(window)
      .lean(),
    TechnicianPenaltyDeduction.countDocuments({ technicianId }),
    WalletTransaction.find(legacyFilter)
      .populate("bookingId", "status scheduledAt bookingType serviceId")
      .sort({ createdAt: -1 })
      .limit(window)
      .lean(),
    WalletTransaction.countDocuments(legacyFilter),
  ]);

  const legacyRows = legacy.map((t) => ({
    _id: t._id,
    referenceCode: t.idempotencyKey || String(t._id),
    technicianId: t.technicianId,
    bookingId: t.bookingId || null,
    category: "automatic",
    baseAmountPaise: t.amountPaise,
    gstAmountPaise: 0,
    totalAmountPaise: t.amountPaise,
    description: t.note || t.reason || "Automatic penalty",
    status: "applied",
    origin: "ledger",
    createdAt: t.createdAt,
  }));
  const rows = [...structured.map((r) => ({ ...r, origin: "structured" })), ...legacyRows]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(skip, skip + safeLimit);
  const total = structuredTotal + legacyTotal;

  return {
    rows,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 1,
  };
};
