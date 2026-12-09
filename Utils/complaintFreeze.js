import mongoose from "mongoose";
import ReserveHold from "../Schemas/ReserveHold.js";
import BookingPayoutBlock from "../Schemas/BookingPayoutBlock.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import { toPaise } from "./money.js";
import { writeAuditLog } from "./audit.js";

export const ACTIVE_COMPLAINT_STATUSES = ["open", "under_review"];
export const TERMINAL_COMPLAINT_STATUSES = ["resolved_refunded", "resolved_no_refund", "withdrawn", "expired"];
export const ACTIVE_PENALTY_STATUSES = ["pending_investigation", "pending_owner_approval", "applying"];
export const TERMINAL_PENALTY_STATUSES = ["none", "applied", "rejected", "waived", "reversed", "partially_reversed"];

const resolveBookingTechAmountPaise = async (bookingId, explicitPaise = null, opts = {}) => {
  if (explicitPaise != null && Number.isFinite(Number(explicitPaise))) {
    return Math.max(0, Math.round(Number(explicitPaise)));
  }
  if (!bookingId) return 0;
  const booking = await ServiceBooking.findById(
    bookingId,
    { technicianAmount: 1, "financialSnapshot.technicianAmountPaise": 1, baseAmount: 1, totalAmount: 1 },
    opts
  ).lean();
  const fromSnap = toPaise(booking?.financialSnapshot?.technicianAmountPaise);
  if (fromSnap > 0) return fromSnap;
  if (booking?.technicianAmount > 0) return Math.round(Number(booking.technicianAmount) * 100);
  const Payment = (await import("../Schemas/Payment.js")).default;
  const payment = await Payment.findOne(
    { bookingId, status: "success" },
    { technicianAmountPaise: 1 },
    opts
  ).lean();
  return toPaise(payment?.technicianAmountPaise) || 0;
};

/**
 * Exposure lien & retention freeze on complaint filing:
 * 1. Freeze the booking's ReserveHold (if any; otherwise freeze existing reserve snapshot).
 * 2. Compute shortfall vs booking's technician earning -> add to TechnicianProfile.lienPaise.
 *    Withdrawable = availableBalancePaise - lienPaise.
 * 3. Create BookingPayoutBlock as an auditable record of the booking exposure.
 */
export const freezeForComplaint = async ({
  bookingId,
  technicianId,
  reportId,
  bookingTechnicianAmountPaise = null,
  session = null,
}) => {
  const opts = session ? { session } : {};
  let frozeReserve = false;
  let payoutBlocked = false;
  let lienPaise = 0;

  if (technicianId) {
    // Reuse the existing hold (including an already-frozen one) so repeated
    // complaint freezes/reopens never create duplicate ReserveHolds.
    let hold = await ReserveHold.findOneAndUpdate(
      { bookingId, technicianId, status: { $in: ["held", "released", "frozen"] } },
      { $set: { status: "frozen", frozenReason: "complaint", reportId, releasedAt: null } },
      { returnDocument: "after", sort: { createdAt: -1 }, ...opts }
    );
    if (!hold) {
      const tech = await TechnicianProfile.findById(technicianId).select("reserveBalancePaise").lean();
      hold = await ReserveHold.create(
        [
          {
            bookingId,
            technicianId,
            amountPaise: tech?.reserveBalancePaise || 0,
            status: "frozen",
            frozenReason: "complaint",
            reportId,
          },
        ],
        opts
      );
      hold = Array.isArray(hold) ? hold[0] : hold;
    }
    frozeReserve = true;

    const expectedTechPaise = await resolveBookingTechAmountPaise(bookingId, bookingTechnicianAmountPaise, opts);
    const heldPaise = Math.max(0, toPaise(hold?.amountPaise) || 0);
    lienPaise = Math.max(0, expectedTechPaise - heldPaise);

    // The per-report lien is authoritative for this exposure. Apply only the
    // delta to the technician aggregate so repeated/duplicate calls cannot
    // inflate TechnicianProfile.lienPaise. The Report CAS is the mutex.
    if (reportId) {
      const Report = (await import("../Schemas/Report.js")).default;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const report = await Report.findById(reportId, { lienPaise: 1 }, opts).lean();
        if (!report) break;
        const currentLien = Math.max(0, toPaise(report.lienPaise) || 0);
        const delta = lienPaise - currentLien;
        if (delta === 0) break;
        const claimed = await Report.findOneAndUpdate(
          { _id: reportId, lienPaise: currentLien },
          { $set: { lienPaise } },
          { returnDocument: "after", ...opts }
        ).lean();
        if (!claimed) continue;
        await TechnicianProfile.updateOne(
          { _id: technicianId },
          { $inc: { lienPaise: delta, walletVersion: 1 } },
          opts
        );
        break;
      }
    } else if (lienPaise > 0) {
      await TechnicianProfile.updateOne(
        { _id: technicianId },
        { $inc: { lienPaise, walletVersion: 1 } },
        opts
      );
    }
  }

  if (bookingId) {
    const existing = await BookingPayoutBlock.findOne({ bookingId }, null, opts).lean();
    if (!existing) {
      await BookingPayoutBlock.create(
        [{ bookingId, technicianId, reason: "complaint_open", reportId, lienPaise }],
        opts
      );
      payoutBlocked = true;
    } else {
      await BookingPayoutBlock.updateOne(
        { _id: existing._id },
        { $set: { releasedAt: null, reportId, reason: "complaint_open", lienPaise } },
        opts
      );
      payoutBlocked = true;
    }
  }

  return { frozeReserve, payoutBlocked, lienPaise };
};

/**
 * Returns true if the technician has an explicit admin account payout freeze
 * (`payoutBlocked === true`).
 * Withdrawal endpoints use `getTechnicianWithdrawableSummary` (exposure lien =
 * availableBalancePaise - lienPaise) instead of blocking the whole wallet.
 */
export const hasActivePayoutBlock = async (technicianId, { session = null } = {}) => {
  const opts = session ? { session } : {};
  const profile = await TechnicianProfile.findById(technicianId, { payoutBlocked: 1 }, opts).lean();
  return profile?.payoutBlocked === true;
};

/**
 * Computes withdrawable balance under the exposure-lien model:
 * withdrawable = max(0, availableBalancePaise - lienPaise - maintenanceFloorPaise).
 */
export const getTechnicianWithdrawableSummary = (tech = {}, maintenanceFloorPaise = 0) => {
  const availablePaise = Math.max(0, toPaise(tech.availableBalancePaise ?? tech.walletBalance ?? 0) || 0);
  const lienPaise = Math.max(0, toPaise(tech.lienPaise ?? 0) || 0);
  const floorPaise = Math.max(0, toPaise(maintenanceFloorPaise) || 0);
  const netAvailableAfterLienPaise = Math.max(0, availablePaise - lienPaise);
  const withdrawablePaise = Math.max(0, netAvailableAfterLienPaise - floorPaise);
  return {
    availablePaise,
    lienPaise,
    netAvailableAfterLienPaise,
    withdrawablePaise,
  };
};

/**
 * Releases reserve hold, booking payout block, and technician exposure lien ONLY
 * when BOTH `report.status` and `report.penaltyStatus` are terminal (and no
 * other active complaint/penalty exists for the booking).
 */
export const releaseOnResolution = async ({ bookingId, reportId, session = null }) => {
  const opts = session ? { session } : {};
  const Report = (await import("../Schemas/Report.js")).default;

  if (reportId) {
    const thisReport = await Report.findById(
      reportId,
      { status: 1, penaltyStatus: 1, lienPaise: 1, technicianId: 1 },
      opts
    ).lean();
    if (thisReport) {
      const complaintActive = ACTIVE_COMPLAINT_STATUSES.includes(thisReport.status);
      const penaltyActive = ACTIVE_PENALTY_STATUSES.includes(thisReport.penaltyStatus);
      if (complaintActive || penaltyActive) {
        return {
          released: false,
          reason: complaintActive ? "COMPLAINT_STILL_ACTIVE" : "PENALTY_STILL_ACTIVE",
        };
      }
    }
  }

  if (bookingId) {
    const otherActive = await Report.findOne(
      {
        bookingId,
        ...(reportId ? { _id: { $ne: reportId } } : {}),
        $or: [
          { status: { $in: ACTIVE_COMPLAINT_STATUSES } },
          { penaltyStatus: { $in: ACTIVE_PENALTY_STATUSES } },
        ],
      },
      { _id: 1 },
      opts
    ).lean();

    if (otherActive) {
      console.log(
        `[COMPLAINT_FREEZE] Other active complaint/penalty (${otherActive._id}) exists for booking ${bookingId} — keeping hold & lien.`
      );
      return { released: false, reason: "OTHER_ACTIVE_COMPLAINT_EXISTS" };
    }

    await BookingPayoutBlock.updateOne(
      { bookingId, releasedAt: null },
      { $set: { releasedAt: new Date() } },
      opts
    );
  }

  let releasedLienPaise = 0;
  if (reportId) {
    const claimedReport = await Report.findOneAndUpdate(
      { _id: reportId, lienPaise: { $gt: 0 } },
      { $set: { lienPaise: 0 } },
      { returnDocument: "before", ...opts }
    ).lean();
    if (claimedReport && claimedReport.lienPaise > 0 && claimedReport.technicianId) {
      releasedLienPaise = claimedReport.lienPaise;
      await TechnicianProfile.updateOne(
        { _id: claimedReport.technicianId },
        [
          {
            $set: {
              lienPaise: {
                $max: [{ $subtract: [{ $ifNull: ["$lienPaise", 0] }, releasedLienPaise] }, 0],
              },
              walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
            },
          },
        ],
        { ...opts, updatePipeline: true }
      );
    }
  }

  await ReserveHold.updateMany(
    { bookingId, status: "frozen", ...(reportId ? { reportId } : {}) },
    { $set: { status: "held", releaseAt: new Date(), frozenReason: null } },
    opts
  );

  if (reportId) {
    await Report.updateOne(
      { _id: reportId },
      {
        $set: {
          frozeReserve: false,
          payoutBlocked: false,
          holdRestoredAt: null,
          holdReleasedAt: new Date(),
        },
      },
      opts
    );
  }

  if (reportId || bookingId) {
    await writeAuditLog({
      action: "COMPLAINT_HOLDS_RELEASED",
      targetType: "Report",
      targetId: reportId || null,
      after: { bookingId: bookingId || null, releasedLienPaise },
      session,
    }).catch(() => {});
  }

  return { released: true, releasedLienPaise };
};

/**
 * Re-apply financial protection after a terminal complaint is reopened.
 * Idempotent per active complaint cycle via Report.holdRestoredAt.
 */
export const restoreFinancialProtectionForReopen = async ({
  bookingId,
  reportId,
  session = null,
}) => {
  const opts = session ? { session } : {};
  const Report = (await import("../Schemas/Report.js")).default;
  const report = await Report.findOne(
    { _id: reportId, status: { $in: ACTIVE_COMPLAINT_STATUSES } },
    { bookingId: 1, technicianId: 1, reporterType: 1, holdRestoredAt: 1 },
    opts
  ).lean();
  if (!report) return { restored: false, reason: "COMPLAINT_NOT_ACTIVE" };
  if (!report.technicianId || report.reporterType !== "customer") {
    return { restored: false, reason: "NO_TECHNICIAN_EXPOSURE" };
  }

  const now = new Date();
  const claimed = await Report.findOneAndUpdate(
    {
      _id: reportId,
      status: { $in: ACTIVE_COMPLAINT_STATUSES },
      $or: [{ holdRestoredAt: null }, { holdRestoredAt: { $exists: false } }],
    },
    { $set: { holdRestoredAt: now, holdReleasedAt: null } },
    { returnDocument: "before", ...opts }
  );
  if (!claimed) return { restored: false, reason: "ALREADY_RESTORED" };

  try {
    const freeze = await freezeForComplaint({
      bookingId: report.bookingId || bookingId,
      technicianId: report.technicianId,
      reportId,
      session,
    });
    await Report.updateOne(
      { _id: reportId },
      {
        $set: {
          frozeReserve: Boolean(freeze.frozeReserve),
          payoutBlocked: Boolean(freeze.payoutBlocked),
        },
      },
      opts
    );
    await writeAuditLog({
      action: "COMPLAINT_HOLDS_RESTORED",
      targetType: "Report",
      targetId: reportId,
      after: {
        bookingId: report.bookingId || bookingId || null,
        technicianId: report.technicianId,
        frozeReserve: freeze.frozeReserve,
        payoutBlocked: freeze.payoutBlocked,
        lienPaise: freeze.lienPaise,
      },
      session,
    }).catch(() => {});
    return { restored: true, ...freeze };
  } catch (e) {
    await Report.updateOne(
      { _id: reportId, holdRestoredAt: now },
      { $set: { holdRestoredAt: null } },
      opts
    ).catch(() => {});
    throw e;
  }
};

export const releaseExpiredHolds = async (maxHours) => {
  const cutoff = new Date(Date.now() - maxHours * 36e5);
  const { default: Report } = await import("../Schemas/Report.js");
  const { raiseReconciliationException } = await import("./paymentTransitions.js");

  const candidateHolds = await ReserveHold.find({
    status: "frozen",
    createdAt: { $lte: cutoff },
  })
    .select("_id bookingId reportId")
    .lean();
  const candidateBlocks = await BookingPayoutBlock.find({
    releasedAt: null,
    createdAt: { $lte: cutoff },
  })
    .select("_id bookingId reportId")
    .lean();

  const bookingIds = Array.from(
    new Set(
      [...candidateHolds, ...candidateBlocks]
        .map((r) => (r.bookingId ? String(r.bookingId) : null))
        .filter(Boolean)
    )
  );

  let released = 0;
  const releaseOneBooking = async (bookingId, session) => {
    const opts = session ? { session } : {};
    const activeComplaint = await Report.findOne(
      {
        bookingId,
        $or: [
          { status: { $in: ACTIVE_COMPLAINT_STATUSES } },
          { penaltyStatus: { $in: ACTIVE_PENALTY_STATUSES } },
        ],
      },
      { _id: 1 },
      opts
    ).lean();
    if (activeComplaint) return { released: false, reason: "ACTIVE_COMPLAINT_OR_PENALTY" };

    const reports = await Report.find({ bookingId }, { _id: 1, technicianId: 1, lienPaise: 1 }, opts).lean();
    const holdsForBooking = candidateHolds.filter((h) => String(h.bookingId) === String(bookingId));
    if (holdsForBooking.length > 0 && reports.length === 0 && holdsForBooking.some((h) => h.reportId)) {
      await raiseReconciliationException({
        code: "HOLD_DANGLING_REPORT",
        severity: "critical",
        details: { bookingId, holdIds: holdsForBooking.map((h) => h._id) },
        session: session || undefined,
      });
      return { released: false, reason: "DANGLING_REFERENCE" };
    }

    for (const r of reports) {
      if ((r.lienPaise || 0) > 0 && r.technicianId) {
        const claimed = await Report.findOneAndUpdate(
          { _id: r._id, lienPaise: { $gt: 0 } },
          {
            $set: {
              lienPaise: 0,
              frozeReserve: false,
              payoutBlocked: false,
              holdRestoredAt: null,
              holdReleasedAt: new Date(),
            },
          },
          { returnDocument: "before", ...opts }
        ).lean();
        if (claimed?.lienPaise > 0) {
          await TechnicianProfile.updateOne(
            { _id: r.technicianId },
            [
              {
                $set: {
                  lienPaise: {
                    $max: [{ $subtract: [{ $ifNull: ["$lienPaise", 0] }, claimed.lienPaise] }, 0],
                  },
                },
              },
            ],
            { ...opts, updatePipeline: true }
          );
        }
      }
    }

    const holdRes = await ReserveHold.updateMany(
      { bookingId, status: "frozen", createdAt: { $lte: cutoff } },
      { $set: { status: "held", releaseAt: new Date(), frozenReason: null } },
      opts
    );
    const blockRes = await BookingPayoutBlock.updateMany(
      { bookingId, releasedAt: null, createdAt: { $lte: cutoff } },
      { $set: { releasedAt: new Date() } },
      opts
    );
    const transitioned = (holdRes.modifiedCount || 0) + (blockRes.modifiedCount || 0);
    return { released: transitioned > 0, holds: holdRes.modifiedCount || 0, blocks: blockRes.modifiedCount || 0 };
  };

  const orphans = [...candidateHolds, ...candidateBlocks].filter((r) => !r.bookingId);
  for (const o of orphans) {
    await raiseReconciliationException({
      code: "HOLD_MISSING_BOOKING",
      severity: "critical",
      details: { holdId: o._id },
    });
  }

  for (const bookingId of bookingIds) {
    let session = null;
    try {
      session = await mongoose.startSession();
      let outcome = null;
      await session.withTransaction(async () => {
        outcome = await releaseOneBooking(bookingId, session);
      });
      if (outcome?.released) released += 1;
    } catch (e) {
      if (/replica set|Transaction|mongos/.test(String(e?.message || ""))) {
        const outcome = await releaseOneBooking(bookingId, null);
        if (outcome?.released) released += 1;
      } else {
        console.error(`[HoldRelease] booking ${bookingId}: ${e?.message || e}`);
      }
    } finally {
      if (session) await session.endSession().catch(() => {});
    }
  }
  return released;
};
