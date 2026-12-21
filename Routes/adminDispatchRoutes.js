import express from "express";
import mongoose from "mongoose";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import DispatchOutbox from "../Schemas/DispatchOutbox.js";
import BookingOutbox from "../Schemas/BookingOutbox.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import {
  adminAssignInstantBooking,
  adminAssignScheduledPoolBooking,
  adminReassignBooking,
  adminReleaseTechnicianBooking,
} from "../Services/scheduledPoolService.js";
import { adminForceCompleteBooking } from "../Controllers/serviceBookController.js";
import { matchAndBroadcastBooking } from "../Utils/technicianMatching.js";
import { startDispatchWorker, stopDispatchWorker } from "../Utils/dispatchQueue.js";
import { getBroadcastMetrics } from "../Utils/broadcastMetrics.js";
import { writeAuditLog } from "../Utils/audit.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const router = express.Router();
const adminOnly = authorizeRoles("Admin", "Owner");
const ownerOnly = authorizeRoles("Owner");
const canViewScheduling = requireScreenPermission("scheduling", "view");
const canDispatchScheduling = requireScreenPermission("scheduling", "assign_dispatch");
const canModifyScheduling = requireScreenPermission("scheduling", "modify_bookings");

const getScopedOutboxBookingFilter = async (req) => {
  if (!shouldEnforceDistrictScope(req)) return null;
  const scopedDistrictIds = resolveScopedDistrictIds(req);
  const bookingIds = await ServiceBooking.find({
    districtId: { $in: scopedDistrictIds },
  }).distinct("_id");
  return { bookingId: { $in: bookingIds } };
};

const assertDispatchBookingInScope = async (req, bookingId) => {
  if (!shouldEnforceDistrictScope(req)) return;
  const booking = await ServiceBooking.findById(bookingId).select("districtId").lean();
  if (!booking) {
    const err = new Error("Booking not found");
    err.statusCode = 404;
    err.code = "BOOKING_NOT_FOUND";
    throw err;
  }
  assertDistrictInScope(req, booking.districtId, "booking");
};

/* ================= DISPATCH QUEUE ADMIN ROUTES ================= */

// GET /api/admin/dispatch/stats — Queue statistics
router.get("/stats", Auth, adminOnly, canViewScheduling, async (req, res) => {
  try {
    const scopeFilter = (await getScopedOutboxBookingFilter(req)) || {};
    const [
      pending,
      inflight,
      done,
      failed,
      total,
      bookingPending,
      bookingInflight,
      bookingFailed,
      oldestDispatch,
      oldestBooking,
      staleDispatchInflight,
      staleBookingInflight,
    ] = await Promise.all([
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "pending" }),
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "inflight" }),
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "done" }),
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "failed" }),
      DispatchOutbox.countDocuments({ ...scopeFilter }),
      BookingOutbox.countDocuments({ ...scopeFilter, status: "pending" }),
      BookingOutbox.countDocuments({ ...scopeFilter, status: "inflight" }),
      BookingOutbox.countDocuments({ ...scopeFilter, status: "failed" }),
      DispatchOutbox.findOne({ ...scopeFilter, status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean(),
      BookingOutbox.findOne({ ...scopeFilter, status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean(),
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "inflight", claimedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } }),
      BookingOutbox.countDocuments({ ...scopeFilter, status: "inflight", claimedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } }),
    ]);
    const ageSeconds = (doc) =>
      doc?.createdAt ? Math.round((Date.now() - new Date(doc.createdAt).getTime()) / 1000) : null;

    // Average processing time for completed
    const completed = await DispatchOutbox.aggregate([
      { $match: { ...scopeFilter, status: "done", completedAt: { $exists: true }, claimedAt: { $exists: true } } },
      { $project: { durationMs: { $subtract: ["$completedAt", "$claimedAt"] } } },
      { $group: { _id: null, avgMs: { $avg: "$durationMs" }, maxMs: { $max: "$durationMs" }, minMs: { $min: "$durationMs" } } },
    ]);

    // Retry distribution
    const retryDist = await DispatchOutbox.aggregate([
      { $match: { ...scopeFilter, status: { $in: ["pending", "inflight", "failed"] } } },
      { $group: { _id: "$attempts", count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);

    res.json({
      success: true,
      result: {
        total,
        pending,
        inflight,
        done,
        failed,
        completed: completed[0] || { avgMs: 0, maxMs: 0, minMs: 0 },
        retryDistribution: retryDist.map(r => ({ attempts: r._id, count: r.count })),
        oldestPendingAgeSeconds: ageSeconds(oldestDispatch),
        staleInflight: staleDispatchInflight,
        bookingOutbox: {
          pending: bookingPending,
          inflight: bookingInflight,
          failed: bookingFailed,
          oldestPendingAgeSeconds: ageSeconds(oldestBooking),
          staleInflight: staleBookingInflight,
        },
        deliveryMetrics: getBroadcastMetrics(),
      },
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// GET /api/admin/dispatch/failed — List failed dispatch items
router.get("/failed", Auth, adminOnly, canViewScheduling, async (req, res) => {
  try {
    const scopeFilter = (await getScopedOutboxBookingFilter(req)) || {};
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const skip = (page - 1) * limit;

    const [items, total, bookingItems, bookingTotal] = await Promise.all([
      DispatchOutbox.find({ ...scopeFilter, status: "failed" })
        .populate("bookingId", "status serviceId customerId bookingType scheduledAt districtId")
        .populate({
          path: "technicianId",
          select: "userId technicianName",
          populate: { path: "userId", select: "fname lname mobileNumber" },
        })
        .sort({ updatedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      DispatchOutbox.countDocuments({ ...scopeFilter, status: "failed" }),
      BookingOutbox.find({ ...scopeFilter, status: "failed" })
        .populate("bookingId", "status serviceId customerId bookingType scheduledAt districtId")
        .sort({ updatedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BookingOutbox.countDocuments({ ...scopeFilter, status: "failed" }),
    ]);

    const combinedItems = [
      ...items.map((row) => ({ ...row, outboxKind: "dispatch" })),
      ...bookingItems.map((row) => ({ ...row, outboxKind: "booking" })),
    ]
      .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
      .slice(0, limit);
    const combinedTotal = total + bookingTotal;
    const totalPages = Math.ceil(combinedTotal / limit) || 1;
    res.json({
      success: true,
      result: {
        items: combinedItems,
        pagination: { total: combinedTotal, page, totalPages, limit },
      },
      total: combinedTotal,
      page,
      totalPages,
      limit,
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// GET /api/admin/dispatch/pending — List pending/inflight items
router.get("/pending", Auth, adminOnly, canViewScheduling, async (req, res) => {
  try {
    const scopeFilter = (await getScopedOutboxBookingFilter(req)) || {};
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const skip = (page - 1) * limit;

    const status = req.query.status || "pending";
    const query = status === "all" 
      ? { ...scopeFilter, status: { $in: ["pending", "inflight"] } }
      : { ...scopeFilter, status };

    const [items, total, bookingItems, bookingTotal] = await Promise.all([
      DispatchOutbox.find(query)
        .populate("bookingId", "status serviceId customerId bookingType scheduledAt districtId")
        .populate({
          path: "technicianId",
          select: "userId technicianName",
          populate: { path: "userId", select: "fname lname mobileNumber" },
        })
        .sort({ nextAttemptAt: 1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      DispatchOutbox.countDocuments(query),
      BookingOutbox.find(query)
        .populate("bookingId", "status serviceId customerId bookingType scheduledAt districtId")
        .sort({ nextAttemptAt: 1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BookingOutbox.countDocuments(query),
    ]);

    const combinedItems = [
      ...items.map((row) => ({ ...row, outboxKind: "dispatch" })),
      ...bookingItems.map((row) => ({ ...row, outboxKind: "booking" })),
    ]
      .sort((a, b) => new Date(a.nextAttemptAt || a.createdAt) - new Date(b.nextAttemptAt || b.createdAt))
      .slice(0, limit);
    const combinedTotal = total + bookingTotal;
    const totalPages = Math.ceil(combinedTotal / limit) || 1;
    res.json({
      success: true,
      result: {
        items: combinedItems,
        pagination: { total: combinedTotal, page, totalPages, limit },
      },
      total: combinedTotal,
      page,
      totalPages,
      limit,
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// POST /api/admin/dispatch/:id/retry — Manually retry a failed/pending item
router.post("/:id/retry", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid dispatch item ID" });
    }
    let item = await DispatchOutbox.findById(req.params.id);
    if (!item) {
      item = await BookingOutbox.findById(req.params.id);
    }
    if (!item) {
      return res.status(404).json({ success: false, message: "Dispatch item not found" });
    }
    await assertDispatchBookingInScope(req, item.bookingId);

    if (!["failed", "pending", "inflight"].includes(item.status)) {
      return res.status(400).json({ 
        success: false, 
        message: `Cannot retry item with status: ${item.status}` 
      });
    }

    const liveDuplicate = await DispatchOutbox.exists({
      bookingId: item.bookingId,
      technicianId: item.technicianId,
      kind: item.kind,
      status: { $in: ["pending", "inflight"] },
      _id: { $ne: item._id },
    });
    if (liveDuplicate) {
      return res.status(409).json({
        success: false,
        message: "A live dispatch row already exists for this booking and technician",
        result: { existingId: liveDuplicate._id },
      });
    }

    item.status = "pending";
    item.nextAttemptAt = new Date();
    item.attempts = 0;
    item.lastError = null;
    item.claimedAt = null;
    item.completedAt = null;
    try {
      await item.save();
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "A live dispatch row already exists for this booking and technician",
        });
      }
      throw err;
    }

    // Trigger immediate processing
    const { wakeDispatchWorker } = await import("../Utils/dispatchQueue.js");
    wakeDispatchWorker();

    res.json({
      success: true,
      message: "Dispatch item queued for retry",
      result: { id: item._id, status: "pending", actionTaken: "outbox_row_requeued" },
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/requeue-outbox — Requeue failed/pending outbox rows for a booking
router.post("/booking/:bookingId/requeue-outbox", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    await assertDispatchBookingInScope(req, bookingId);
    const rows = await DispatchOutbox.find({
      bookingId,
      status: { $in: ["failed", "pending", "inflight"] },
    })
      .select("_id technicianId kind status")
      .lean();

    let requeuedCount = 0;
    let skippedCount = 0;
    const now = new Date();
    for (const row of rows) {
      if (row.status === "pending") {
        await DispatchOutbox.updateOne({ _id: row._id }, { $set: { nextAttemptAt: now } });
        requeuedCount += 1;
        continue;
      }
      const duplicate = await DispatchOutbox.exists({
        bookingId: new mongoose.Types.ObjectId(bookingId),
        technicianId: row.technicianId,
        kind: row.kind,
        status: "pending",
        _id: { $ne: row._id },
      });
      if (duplicate) {
        skippedCount += 1;
        continue;
      }
      try {
        await DispatchOutbox.updateOne(
          { _id: row._id },
          { $set: { status: "pending", nextAttemptAt: now, attempts: 0, lastError: null, claimedAt: null, completedAt: null } }
        );
        requeuedCount += 1;
      } catch (dupErr) {
        if (dupErr?.code === 11000) skippedCount += 1;
        else throw dupErr;
      }
    }

    const { wakeDispatchWorker } = await import("../Utils/dispatchQueue.js");
    wakeDispatchWorker();

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || "Admin",
      action: "ADMIN_DISPATCH_REQUEUE_BOOKING",
      targetType: "ServiceBooking",
      targetId: bookingId,
      after: { requeuedCount, skippedCount },
      reason: "Admin requeued dispatch outbox rows for booking",
    });

    return res.status(200).json({
      success: true,
      message: requeuedCount > 0 ? `Requeued ${requeuedCount} delivery item(s)` : "No queued or failed deliveries found for this booking",
      result: {
        actionTaken: "outbox_booking_requeued",
        bookingId,
        requeuedCount,
        skippedCount,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message, result: {} });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/rebroadcast — Trigger fresh dispatch broadcast for an unassigned active booking
router.post("/booking/:bookingId/rebroadcast", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    const booking = await ServiceBooking.findById(bookingId).lean();
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found", code: "BOOKING_NOT_FOUND", result: {} });
    }
    assertDistrictInScope(req, booking.districtId, "booking");
    if (booking.technicianId || !["pending", "broadcasted"].includes(booking.status)) {
      return res.status(409).json({
        success: false,
        message: "Booking is already assigned or closed and cannot be rebroadcasted",
        code: "BOOKING_NOT_AVAILABLE",
        result: {},
      });
    }

    const io = req.io || req.app?.get?.("io") || null;
    const matchResult = await matchAndBroadcastBooking(bookingId, io);

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || "Admin",
      action: "ADMIN_BOOKING_REBROADCAST",
      targetType: "ServiceBooking",
      targetId: bookingId,
      after: { matchResult },
      reason: req.body?.reason || "Admin manually triggered booking rebroadcast",
    });

    return res.status(200).json({
      success: true,
      message: "Booking rebroadcast triggered",
      result: {
        actionTaken: "booking_rebroadcasted",
        bookingId,
        matchResult,
      },
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to rebroadcast booking",
      code: err?.code,
      result: {},
    });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/assign — Admin manual assignment for an unassigned booking
// (QA BF5: scheduled bookings go through the scheduled-pool assign path).
router.post("/booking/:bookingId/assign", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { technicianProfileId, reason } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
      return res.status(400).json({ success: false, message: "Valid technicianProfileId is required", code: "INVALID_ID", result: {} });
    }
    await assertDispatchBookingInScope(req, bookingId);

    const io = req.io || req.app?.get?.("io") || null;
    const typeDoc = await ServiceBooking.findById(bookingId).select("bookingType").lean();
    const isScheduled = typeDoc?.bookingType === "schedule";
    const assign = isScheduled ? adminAssignScheduledPoolBooking : adminAssignInstantBooking;
    const booking = await assign({
      bookingId,
      technicianProfileId,
      reason,
      adminUser: req.user,
      io,
    });

    const bookingData = booking?.toObject ? booking.toObject() : booking;
    return res.status(200).json({
      success: true,
      message: isScheduled ? "Scheduled booking assigned to technician" : "Instant booking assigned to technician",
      result: {
        ...bookingData,
        actionTaken: isScheduled ? "scheduled_booking_assigned" : "instant_booking_assigned",
      },
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to assign instant booking",
      code: err?.code,
      result: {},
    });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/reassign — Unified Admin reassign for BOTH Instant & Scheduled
router.post("/booking/:bookingId/reassign", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const toTechnicianId = req.body?.toTechnicianId || req.body?.technicianProfileId;
    const reason = req.body?.reason || "Reassigned by admin";
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    if (!toTechnicianId || !mongoose.Types.ObjectId.isValid(toTechnicianId)) {
      return res.status(400).json({ success: false, message: "Valid toTechnicianId is required", code: "INVALID_ID", result: {} });
    }
    await assertDispatchBookingInScope(req, bookingId);

    const io = req.io || req.app?.get?.("io") || null;
    const booking = await adminReassignBooking({
      bookingId,
      toTechnicianId,
      reason,
      adminUser: req.user,
      io,
    });
    const bookingData = booking?.toObject ? booking.toObject() : booking;
    return res.status(200).json({
      success: true,
      message: "Booking reassigned to replacement technician",
      result: {
        ...bookingData,
        actionTaken: "booking_reassigned",
      },
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to reassign booking",
      code: err?.code,
      result: {},
    });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/release-technician — Unassign stalled tech & reopen/re-broadcast
router.post("/booking/:bookingId/release-technician", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { reason } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    await assertDispatchBookingInScope(req, bookingId);

    const io = req.io || req.app?.get?.("io") || null;
    const outcome = await adminReleaseTechnicianBooking({
      bookingId,
      reason,
      adminUser: req.user,
      io,
    });
    return res.status(200).json({
      success: true,
      message: "Technician unassigned and booking reopened for dispatch",
      result: {
        ...outcome,
        actionTaken: "technician_released",
      },
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to release technician",
      code: err?.code,
      result: {},
    });
  }
});

// POST /api/admin/dispatch/booking/:bookingId/force-complete — Resolve overtime/stalled active booking
router.post("/booking/:bookingId/force-complete", Auth, adminOnly, canModifyScheduling, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { reason } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID", code: "INVALID_ID", result: {} });
    }
    await assertDispatchBookingInScope(req, bookingId);

    const io = req.io || req.app?.get?.("io") || null;
    const updated = await adminForceCompleteBooking({
      bookingId,
      reason,
      adminUser: req.user,
      io,
    });
    return res.status(200).json({
      success: true,
      message: "Booking marked as completed",
      result: {
        booking: updated,
        actionTaken: "admin_force_completed",
      },
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to complete booking",
      code: err?.code,
      result: {},
    });
  }
});

// POST /api/admin/dispatch/retry-failed — Bulk retry all failed items
router.post("/retry-failed", Auth, adminOnly, canDispatchScheduling, async (req, res) => {
  try {
    const scopeFilter = (await getScopedOutboxBookingFilter(req)) || {};
    const failedItems = await DispatchOutbox.find({ ...scopeFilter, status: "failed" })
      .select("_id bookingId technicianId kind")
      .limit(1000)
      .lean();

    let queued = 0;
    let skipped = 0;
    for (const item of failedItems) {
      const liveDuplicate = await DispatchOutbox.exists({
        bookingId: item.bookingId,
        technicianId: item.technicianId,
        kind: item.kind,
        status: { $in: ["pending", "inflight"] },
        _id: { $ne: item._id },
      });
      if (liveDuplicate) {
        skipped += 1;
        continue;
      }
      try {
        const result = await DispatchOutbox.updateOne(
          { _id: item._id, status: "failed" },
          {
            $set: {
              status: "pending",
              nextAttemptAt: new Date(),
              attempts: 0,
              lastError: null,
              claimedAt: null,
              completedAt: null,
            },
          }
        );
        if (result.modifiedCount) queued += 1;
        else skipped += 1;
      } catch (err) {
        if (err?.code === 11000) skipped += 1;
        else throw err;
      }
    }

    // Trigger immediate processing
    const { wakeDispatchWorker } = await import("../Utils/dispatchQueue.js");
    wakeDispatchWorker();
    emitAdminDashboardEvent(SOCKET_EVENTS.DISPATCH_UPDATED, {
      action: "retry_failed",
      queued,
    });

    res.json({
      success: true,
      message: `${queued} failed items queued for retry`,
      result: { modifiedCount: queued, skipped },
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// POST /api/admin/dispatch/worker/restart — Restart dispatch worker (Owner-only)
router.post("/worker/restart", Auth, ownerOnly, async (req, res) => {
  try {
    const { io } = req.app;
    stopDispatchWorker();
    startDispatchWorker(io);
    res.json({ success: true, message: "Dispatch worker restarted" });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// POST /api/admin/dispatch/worker/stop — Stop dispatch worker (Owner-only)
router.post("/worker/stop", Auth, ownerOnly, async (req, res) => {
  try {
    stopDispatchWorker();
    res.json({ success: true, message: "Dispatch worker stopped" });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

// GET /api/admin/dispatch/health — Worker health check
router.get("/health", Auth, adminOnly, canViewScheduling, async (req, res) => {
  try {
    const { getRedisClient, isRedisAvailable } = await import("../Utils/redisDedupe.js");
    await getRedisClient();
    const redisAvailable = isRedisAvailable();
    
    res.json({
      success: true,
      result: {
        redisAvailable,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    res.status(err?.statusCode || 500).json({ success: false, code: err?.code, message: err.message });
  }
});

export default router;