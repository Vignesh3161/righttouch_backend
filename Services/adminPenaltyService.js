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
import {
  clampLimit,
  clampPage,
  escapeRegExp,
  parseDateBound,
  parseObjectIdParam,
} from "../Utils/safeQuery.js";
import {
  assertTechnicianInAdminDistrict,
  buildTechnicianDistrictFilter,
} from "../Utils/districtScope.js";
import { loadTechnicianCancelPolicy } from "./technicianCancelPenaltyPolicy.js";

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

const mapLedgerPenaltyRow = (t) => {
  const imposedPaise =
    (t.grossAmountPaise && t.grossAmountPaise > 0 ? t.grossAmountPaise : null) ||
    (t.bookingId?.technicianPenaltyPaise && t.bookingId.technicianPenaltyPaise > 0
      ? t.bookingId.technicianPenaltyPaise
      : null) ||
    t.amountPaise ||
    0;
  return {
    _id: t._id,
    referenceCode: t.referenceId || t.idempotencyKey || String(t._id),
    technicianId: t.technicianId,
    bookingId: t.bookingId || null,
    category: "CANCELLATION",
    baseAmountPaise: imposedPaise,
    gstApplicable: false,
    gstRateBps: 0,
    gstAmountPaise: 0,
    totalAmountPaise: imposedPaise,
    description: t.note || t.reason || "Automatic penalty",
    status: "applied",
    disputeStatus: "none",
    origin: "ledger",
    createdAt: t.createdAt,
  };
};

/**
 * List structured penalty/deduction rows for a technician (newest first).
 */
export const listTechnicianPenalties = async ({ technicianId, page = 1, limit = 20 }) => {
  if (!mongoose.Types.ObjectId.isValid(technicianId)) {
    throw httpError(400, "Valid technicianId is required", "INVALID_TECHNICIAN");
  }
  const safePage = clampPage(page);
  const safeLimit = clampLimit(limit, 20, 100);
  const skip = (safePage - 1) * safeLimit;

  const materializedIds = await TechnicianPenaltyDeduction.distinct("sourceLedgerTransactionId", {
    technicianId,
    sourceLedgerTransactionId: { $ne: null },
  });

  // AD1: automatic penalties (technician cancel, no-show, …) are written only
  // to the wallet ledger, not as structured deductions, so this list showed
  // nothing for them. Merge both sources, newest first (excluding materialized ones).
  const legacyFilter = {
    technicianId,
    source: "penalty",
    type: "debit",
    penaltyDeductionId: null,
    ...(materializedIds.length > 0 ? { _id: { $nin: materializedIds } } : {}),
  };
  const window = skip + safeLimit;
  const [structured, structuredTotal, legacy, legacyTotal] = await Promise.all([
    TechnicianPenaltyDeduction.find({ technicianId })
      .populate("bookingId", "status scheduledAt bookingType serviceId bookingCode technicianPenaltyPaise")
      .populate("createdBy", "fname lname role")
      .sort({ createdAt: -1 })
      .limit(window)
      .lean(),
    TechnicianPenaltyDeduction.countDocuments({ technicianId }),
    WalletTransaction.find(legacyFilter)
      .populate("bookingId", "status scheduledAt bookingType serviceId bookingCode technicianPenaltyPaise")
      .sort({ createdAt: -1 })
      .limit(window)
      .lean(),
    WalletTransaction.countDocuments(legacyFilter),
  ]);

  const legacyRows = legacy.map(mapLedgerPenaltyRow);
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

/**
 * Cross-technician Admin/Owner penalty ledger with district scoping & filters.
 */
export const listAdminPenalties = async ({
  actor = null,
  scopedDistrictIds = null,
  technicianId = null,
  category = null,
  status = null,
  disputeStatus = null,
  origin = null,
  from = null,
  to = null,
  search = null,
  page = 1,
  limit = 20,
}) => {
  const safePage = clampPage(page);
  const safeLimit = clampLimit(limit, 20, 100);
  const skip = (safePage - 1) * safeLimit;

  const techOid = parseObjectIdParam(technicianId, "technicianId");
  const fromDate = parseDateBound(from, { name: "from date" });
  const toDate = parseDateBound(to, { endOfDay: true, name: "to date" });

  let scopedTechIds = null;
  if (Array.isArray(scopedDistrictIds) && scopedDistrictIds.length > 0) {
    const districtFilter = await buildTechnicianDistrictFilter(scopedDistrictIds);
    const TechnicianModel = TechnicianProfile;
    const techs = districtFilter ? await TechnicianModel.find(districtFilter).select("_id").lean() : [];
    scopedTechIds = techs.map((t) => t._id);
    if (techOid && !scopedTechIds.some((id) => String(id) === String(techOid))) {
      throw httpError(403, "Access denied: technician is outside your assigned district(s).", "DISTRICT_ACCESS_DENIED");
    }
  }

  let searchTechIds = null;
  const searchTerm = typeof search === "string" ? search.trim() : "";
  if (searchTerm) {
    const rx = new RegExp(escapeRegExp(searchTerm), "i");
    const User = (await import("../Schemas/User.js")).default;
    const matchingUsers = await User.find({
      role: "Technician",
      $or: [{ fname: rx }, { lname: rx }, { mobileNumber: rx }],
    })
      .select("_id")
      .lean();
    if (matchingUsers.length > 0) {
      const matchingTechs = await TechnicianProfile.find({
        userId: { $in: matchingUsers.map((u) => u._id) },
      })
        .select("_id")
        .lean();
      searchTechIds = matchingTechs.map((t) => t._id);
    } else {
      searchTechIds = [];
    }
  }

  const structuredQuery = {};
  const ledgerQuery = { source: "penalty", type: "debit", penaltyDeductionId: null };

  if (techOid) {
    structuredQuery.technicianId = techOid;
    ledgerQuery.technicianId = techOid;
  } else if (scopedTechIds !== null) {
    structuredQuery.technicianId = { $in: scopedTechIds };
    ledgerQuery.technicianId = { $in: scopedTechIds };
  }

  if (fromDate || toDate) {
    const range = {};
    if (fromDate) range.$gte = fromDate;
    if (toDate) range.$lte = toDate;
    structuredQuery.createdAt = range;
    ledgerQuery.createdAt = range;
  }

  if (typeof category === "string" && category.trim()) {
    const normCat = category.trim().toUpperCase();
    structuredQuery.category = normCat;
    if (normCat !== "CANCELLATION" && normCat !== "AUTOMATIC") {
      ledgerQuery._id = { $in: [] }; // automatic ledger rows only map to CANCELLATION
    }
  }

  if (typeof status === "string" && status.trim()) {
    const normStatus = status.trim().toLowerCase();
    structuredQuery.status = normStatus;
    if (normStatus !== "applied") {
      ledgerQuery._id = { $in: [] };
    }
  }

  if (typeof disputeStatus === "string" && disputeStatus.trim()) {
    const normDispute = disputeStatus.trim().toLowerCase();
    structuredQuery.disputeStatus = normDispute;
    if (normDispute !== "none") {
      ledgerQuery._id = { $in: [] };
    }
  }

  if (searchTerm) {
    const rx = new RegExp(escapeRegExp(searchTerm), "i");
    structuredQuery.$or = [
      { referenceCode: rx },
      { description: rx },
      ...(searchTechIds?.length ? [{ technicianId: { $in: searchTechIds } }] : []),
    ];
    ledgerQuery.$or = [
      { referenceId: rx },
      { idempotencyKey: rx },
      { note: rx },
      { reason: rx },
      ...(searchTechIds?.length ? [{ technicianId: { $in: searchTechIds } }] : []),
    ];
  }

  const includeStructured = !origin || origin === "structured";
  const includeLedger = !origin || origin === "ledger";

  const materializedIds = includeLedger
    ? await TechnicianPenaltyDeduction.distinct("sourceLedgerTransactionId", {
        sourceLedgerTransactionId: { $ne: null },
      })
    : [];
  if (materializedIds.length > 0 && includeLedger && !ledgerQuery._id) {
    ledgerQuery._id = { $nin: materializedIds };
  }

  const window = skip + safeLimit;
  const [structured, structuredTotal, ledger, ledgerTotal] = await Promise.all([
    includeStructured
      ? TechnicianPenaltyDeduction.find(structuredQuery)
          .populate({
            path: "technicianId",
            select: "userId primaryCityId primaryDistrictId availableBalancePaise outstandingDuesPaise",
            populate: { path: "userId", select: "fname lname mobileNumber" },
          })
          .populate("bookingId", "status scheduledAt bookingType bookingCode technicianPenaltyPaise technicianPenaltyDebitedPaise technicianCancelPenaltyRule")
          .populate("createdBy", "fname lname role")
          .populate("reversedBy", "fname lname role")
          .sort({ createdAt: -1 })
          .limit(window)
          .lean()
      : [],
    includeStructured ? TechnicianPenaltyDeduction.countDocuments(structuredQuery) : 0,
    includeLedger
      ? WalletTransaction.find(ledgerQuery)
          .populate({
            path: "technicianId",
            select: "userId primaryCityId primaryDistrictId availableBalancePaise outstandingDuesPaise",
            populate: { path: "userId", select: "fname lname mobileNumber" },
          })
          .populate("bookingId", "status scheduledAt bookingType bookingCode technicianPenaltyPaise technicianPenaltyDebitedPaise technicianCancelPenaltyRule")
          .sort({ createdAt: -1 })
          .limit(window)
          .lean()
      : [],
    includeLedger ? WalletTransaction.countDocuments(ledgerQuery) : 0,
  ]);

  const enrichRecovery = (row) => {
    const dues = Math.max(0, Number(row?.technicianId?.outstandingDuesPaise) || 0);
    const statusVal = String(row?.status || "applied").toLowerCase();
    const recoveryStatus =
      statusVal === "reversed" || statusVal === "waived"
        ? statusVal
        : dues > 0
          ? "pending_dues_recovery"
          : "recovered";
    return {
      ...row,
      recoveryStatus,
      technicianOutstandingDuesPaise: dues,
    };
  };

  const rows = [
    ...structured.map((r) => enrichRecovery({ ...r, origin: "structured" })),
    ...ledger.map((r) => enrichRecovery(mapLedgerPenaltyRow(r))),
  ]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(skip, skip + safeLimit);

  const total = structuredTotal + ledgerTotal;

  return {
    rows,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit) || 1,
  };
};

/**
 * Resolve a penalty by either TechnicianPenaltyDeduction._id or automatic WalletTransaction._id.
 */
const findPenaltyRecord = async (penaltyId, session = null) => {
  const oid = parseObjectIdParam(penaltyId, "penalty id");
  let deduction = await TechnicianPenaltyDeduction.findById(oid).session(session || null);
  if (deduction) return { kind: "structured", deduction, ledgerTxn: null };

  deduction = await TechnicianPenaltyDeduction.findOne({ sourceLedgerTransactionId: oid }).session(
    session || null
  );
  if (deduction) return { kind: "structured", deduction, ledgerTxn: null };

  const ledgerTxn = await WalletTransaction.findOne({
    _id: oid,
    source: "penalty",
    type: "debit",
    penaltyDeductionId: null,
  })
    .populate("bookingId", "technicianPenaltyPaise bookingCode bookingType scheduledAt status")
    .session(session || null);

  if (!ledgerTxn) {
    throw httpError(404, "Penalty record not found", "PENALTY_NOT_FOUND");
  }
  return { kind: "ledger", deduction: null, ledgerTxn };
};

export const getPenaltyDetail = async ({ req = null, penaltyId }) => {
  const found = await findPenaltyRecord(penaltyId);
  const techId = found.deduction?.technicianId || found.ledgerTxn?.technicianId;
  if (req) {
    const tech = await TechnicianProfile.findById(techId)
      .select("_id primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds")
      .lean();
    await assertTechnicianInAdminDistrict(req, tech);
  }
  if (found.deduction) {
    const populated = await TechnicianPenaltyDeduction.findById(found.deduction._id)
      .populate({
        path: "technicianId",
        select: "userId availableBalancePaise outstandingDuesPaise",
        populate: { path: "userId", select: "fname lname mobileNumber" },
      })
      .populate("bookingId", "status scheduledAt bookingType bookingCode technicianPenaltyPaise")
      .populate("createdBy", "fname lname role")
      .populate("reversedBy", "fname lname role")
      .populate("disputeReviewedBy", "fname lname role")
      .lean();
    return { ...populated, origin: "structured" };
  }
  return mapLedgerPenaltyRow(found.ledgerTxn.toObject ? found.ledgerTxn.toObject() : found.ledgerTxn);
};

/**
 * Materialize an automatic ledger penalty into a TechnicianPenaltyDeduction row inside a session
 * so reversals and disputes share one canonical audit record.
 */
const ensureCanonicalDeduction = async ({ found, actorId, session }) => {
  if (found.deduction) return found.deduction;
  const txn = found.ledgerTxn;
  const imposedPaise =
    (txn.grossAmountPaise && txn.grossAmountPaise > 0 ? txn.grossAmountPaise : null) ||
    (txn.bookingId?.technicianPenaltyPaise && txn.bookingId.technicianPenaltyPaise > 0
      ? txn.bookingId.technicianPenaltyPaise
      : null) ||
    txn.amountPaise ||
    0;

  if (imposedPaise <= 0) {
    throw httpError(400, "Zero-amount penalty cannot be reversed or disputed", "ZERO_PENALTY");
  }

  const [created] = await TechnicianPenaltyDeduction.create(
    [
      {
        referenceCode: generatePenaltyRef(),
        technicianId: txn.technicianId,
        bookingId: txn.bookingId?._id || txn.bookingId || null,
        category: "CANCELLATION",
        baseAmountPaise: imposedPaise,
        gstApplicable: false,
        gstRateBps: 0,
        gstAmountPaise: 0,
        totalAmountPaise: imposedPaise,
        description: txn.note || txn.reason || "Automatic cancellation penalty",
        ledgerTransactionIds: [txn._id],
        sourceLedgerTransactionId: txn._id,
        createdBy: actorId,
        status: "applied",
      },
    ],
    { session }
  );
  return created;
};

/**
 * Owner-only reversal/waiver of an applied technician penalty.
 * Reduces outstandingDuesPaise first, then credits availableBalancePaise.
 */
export const reverseTechnicianPenalty = async ({
  penaltyId,
  reason,
  adminUser,
  approveDispute = false,
  disputeReviewNote = null,
}) => {
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw httpError(400, "Reversal reason must be at least 5 characters", "REASON_REQUIRED");
  }

  const session = await mongoose.startSession();
  let updatedDoc = null;
  let reversalTxn = null;
  let duesReducedPaise = 0;
  let walletCreditPaise = 0;

  try {
    await session.withTransaction(async () => {
      const found = await findPenaltyRecord(penaltyId, session);
      const deduction = await ensureCanonicalDeduction({
        found,
        actorId: adminUser.userId,
        session,
      });

      if (deduction.status === "reversed") {
        throw httpError(409, "Penalty has already been reversed", "ALREADY_REVERSED");
      }

      const totalAmountPaise = deduction.totalAmountPaise;
      const tech = await TechnicianProfile.findById(deduction.technicianId)
        .select("availableBalancePaise outstandingDuesPaise")
        .session(session);
      if (!tech) {
        throw httpError(404, "Technician not found", "TECHNICIAN_NOT_FOUND");
      }

      const duesBefore = Math.max(0, Math.round(tech.outstandingDuesPaise || 0));
      const availBefore = Math.max(0, Math.round(tech.availableBalancePaise || 0));
      duesReducedPaise = Math.min(duesBefore, totalAmountPaise);
      walletCreditPaise = totalAmountPaise - duesReducedPaise;

      await TechnicianProfile.updateOne(
        { _id: deduction.technicianId },
        {
          $inc: {
            outstandingDuesPaise: -duesReducedPaise,
            availableBalancePaise: walletCreditPaise,
            walletVersion: 1,
          },
        },
        { session }
      );

      const balanceAfterPaise = availBefore + walletCreditPaise - (duesBefore - duesReducedPaise);
      const [createdTxn] = await WalletTransaction.create(
        [
          {
            technicianId: deduction.technicianId,
            bookingId: deduction.bookingId || null,
            amountPaise: totalAmountPaise,
            amount: totalAmountPaise / 100,
            grossAmountPaise: totalAmountPaise,
            type: "credit",
            source: "penalty_reversal",
            entryType: "PENALTY_REVERSAL",
            direction: "CREDIT",
            netAmountPaise: totalAmountPaise,
            balanceAfterPaise,
            referenceId: deduction.referenceCode,
            penaltyDeductionId: deduction._id,
            idempotencyKey: `penalty-reversal:${deduction._id}`,
            note: `Penalty reversed (${deduction.referenceCode}): ${cleanReason}`,
            reasonNote: cleanReason,
            createdBy: {
              actorType: "ADMIN",
              actorId: adminUser.userId,
              label: adminUser.role || "Owner",
            },
          },
        ],
        { session }
      );
      reversalTxn = createdTxn;

      const updateFields = {
        status: "reversed",
        reversedAt: new Date(),
        reversedBy: adminUser.userId,
        reversalReason: cleanReason,
        reversalTransactionId: createdTxn._id,
      };
      if (approveDispute || deduction.disputeStatus === "pending") {
        updateFields.disputeStatus = "approved";
        updateFields.disputeReviewedAt = new Date();
        updateFields.disputeReviewedBy = adminUser.userId;
        updateFields.disputeReviewNote = disputeReviewNote || cleanReason;
      }

      updatedDoc = await TechnicianPenaltyDeduction.findByIdAndUpdate(
        deduction._id,
        { $set: updateFields },
        { returnDocument: "after", session }
      ).lean();
    });
  } finally {
    session.endSession();
  }

  await writeAuditLog({
    actor: adminUser.userId,
    actorRole: adminUser.role || "Owner",
    action: "TECHNICIAN_PENALTY_REVERSED",
    targetType: "TechnicianPenaltyDeduction",
    targetId: updatedDoc._id,
    after: {
      referenceCode: updatedDoc.referenceCode,
      technicianId: String(updatedDoc.technicianId),
      totalAmountPaise: updatedDoc.totalAmountPaise,
      duesReducedPaise,
      walletCreditPaise,
      reversalReason: cleanReason,
    },
    reason: cleanReason,
  }).catch(() => {});

  await notify({
    eventType: "PENALTY_REVERSED",
    recipientId: updatedDoc.technicianId,
    recipientType: "technician",
    data: {
      referenceCode: updatedDoc.referenceCode,
      amountPaise: updatedDoc.totalAmountPaise,
      amountRupees: paiseToRupees(updatedDoc.totalAmountPaise),
      duesReducedRupees: paiseToRupees(duesReducedPaise),
      walletCreditRupees: paiseToRupees(walletCreditPaise),
      reason: cleanReason,
    },
    source: { type: "penalty_reversal", id: String(updatedDoc._id) },
    correlationId: updatedDoc.referenceCode,
    idempotencyKey: `penalty-reversal:${updatedDoc._id}:tech:${updatedDoc.technicianId}`,
  }).catch(() => {});

  return {
    deduction: updatedDoc,
    reversalTransactionId: reversalTxn?._id || null,
    duesReducedPaise,
    walletCreditPaise,
  };
};

/**
 * Technician submits a dispute against one of their applied penalties within disputeHours.
 */
export const submitTechnicianPenaltyDispute = async ({
  penaltyId,
  technicianProfileId,
  reason,
}) => {
  if (!mongoose.Types.ObjectId.isValid(technicianProfileId)) {
    throw httpError(403, "Technician profile required", "FORBIDDEN");
  }
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw httpError(400, "Dispute reason must be at least 5 characters", "REASON_REQUIRED");
  }

  const policy = await loadTechnicianCancelPolicy();
  const disputeWindowHours = policy.disputeHours || 48;

  const session = await mongoose.startSession();
  let updatedDoc = null;

  try {
    await session.withTransaction(async () => {
      const found = await findPenaltyRecord(penaltyId, session);
      const ownerTechId = found.deduction?.technicianId || found.ledgerTxn?.technicianId;
      if (String(ownerTechId) !== String(technicianProfileId)) {
        throw httpError(403, "Not authorized to dispute this penalty", "FORBIDDEN");
      }

      const createdAt = found.deduction?.createdAt || found.ledgerTxn?.createdAt;
      if (createdAt) {
        const elapsedHours = (Date.now() - new Date(createdAt).getTime()) / (3600 * 1000);
        if (elapsedHours > disputeWindowHours) {
          throw httpError(
            400,
            `Dispute window (${disputeWindowHours} hours) has expired`,
            "DISPUTE_WINDOW_EXPIRED"
          );
        }
      }

      const techProfile = await TechnicianProfile.findById(technicianProfileId)
        .select("userId")
        .session(session)
        .lean();

      const deduction = await ensureCanonicalDeduction({
        found,
        actorId: techProfile?.userId || technicianProfileId,
        session,
      });

      if (deduction.status === "reversed") {
        throw httpError(409, "Reversed penalties cannot be disputed", "ALREADY_REVERSED");
      }
      if (deduction.disputeStatus && deduction.disputeStatus !== "none") {
        throw httpError(
          409,
          `Dispute already ${deduction.disputeStatus}`,
          "DISPUTE_ALREADY_SUBMITTED"
        );
      }

      updatedDoc = await TechnicianPenaltyDeduction.findByIdAndUpdate(
        deduction._id,
        {
          $set: {
            disputeStatus: "pending",
            disputeReason: cleanReason,
            disputedAt: new Date(),
          },
        },
        { returnDocument: "after", session }
      ).lean();
    });
  } finally {
    session.endSession();
  }

  return updatedDoc;
};

/**
 * Owner reviews a technician's penalty dispute (approve => reverse penalty; reject => keep applied).
 */
export const reviewTechnicianPenaltyDispute = async ({
  penaltyId,
  decision,
  note,
  adminUser,
}) => {
  const normDecision = String(decision || "").trim().toLowerCase();
  if (!["approve", "reject"].includes(normDecision)) {
    throw httpError(400, "decision must be 'approve' or 'reject'", "INVALID_DECISION");
  }
  const cleanNote = String(note || "").trim();
  if (cleanNote.length < 5) {
    throw httpError(400, "Review note must be at least 5 characters", "REASON_REQUIRED");
  }

  if (normDecision === "approve") {
    return reverseTechnicianPenalty({
      penaltyId,
      reason: cleanNote,
      adminUser,
      approveDispute: true,
      disputeReviewNote: cleanNote,
    });
  }

  const found = await findPenaltyRecord(penaltyId);
  if (!found.deduction || found.deduction.disputeStatus !== "pending") {
    throw httpError(400, "No pending dispute found on this penalty", "NO_PENDING_DISPUTE");
  }

  const updated = await TechnicianPenaltyDeduction.findByIdAndUpdate(
    found.deduction._id,
    {
      $set: {
        disputeStatus: "rejected",
        disputeReviewedAt: new Date(),
        disputeReviewedBy: adminUser.userId,
        disputeReviewNote: cleanNote,
      },
    },
    { returnDocument: "after" }
  ).lean();

  await writeAuditLog({
    actor: adminUser.userId,
    actorRole: adminUser.role || "Owner",
    action: "TECHNICIAN_PENALTY_DISPUTE_REJECTED",
    targetType: "TechnicianPenaltyDeduction",
    targetId: updated._id,
    after: { referenceCode: updated.referenceCode, disputeReviewNote: cleanNote },
    reason: cleanNote,
  }).catch(() => {});

  return { deduction: updated };
};
