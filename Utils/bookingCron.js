import cron from "node-cron";
import mongoose from "mongoose";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import { matchAndBroadcastBooking } from "./technicianMatching.js";
import User from "../Schemas/User.js";
import sendSms from "./sendSMS.js";
import { notifyTechnicianWithFallback, emitJobsChanged, emitJobExpired } from "./sendNotification.js";
import { toBookingCancelledDTO } from "./socketDTO.js";
import { sendScheduledReminder, notifyCustomerOfRebroadcast } from "./sendReminder.js";
import { runPaymentReminderSweep } from "./completedPaymentReminder.js";
import { expireRewards, recoverMissedRewards, expireRedemptionReservations } from "../Services/rewardService.js";
import {
  SCHEDULED_REDISPATCH_WINDOW_MINUTES,
  CUSTOMER_NO_SHOW_COMPENSATION_ENABLED,
  CUSTOMER_NO_SHOW_COMPENSATION_PERCENT,
  CUSTOMER_NO_SHOW_MIN_COMPENSATION_PAISE,
} from "./schedulingConfig.js";
import { hasActiveCompletionChallenge, closeActiveChallengesForBooking } from "./completionOtp.js";
import { expireUnassignedBooking, resolveExpiryCancelReason } from "./bookingExpiry.js";
import { settleCancellationPayment } from "./cancellationSettlement.js";
import { releaseScheduledSlot, expireStaleSlotHolds, reconcileSlotCapacity, cleanupZeroCapacityRows } from "../Services/slotCapacityService.js";
import { runLateCompletionWatchdog } from "../Services/lateCompletionService.js";
import { runScheduledPoolWatchdog } from "../Services/scheduledPoolService.js";
import { buildSlaMongoClauses, computeBookingSlaState } from "./bookingSla.js";

const LEASE_TTL_MS = 2 * 60 * 1000; // worker claim TTL (crash recovery)
const MAX_RELEASES_BEFORE_CANCEL = 2; // instant OTW-timeout policy

/** 🔌 Skip cron work while Mongo is disconnected (avoids 10s buffer timeouts). */
const dbReady = () => mongoose.connection.readyState === 1;

/**
 * 🔒 ATOMIC WORKER LEASE — multi-instance safe claim.
 * Only one cron instance may process a booking at a time; crashed workers
 * have their lease expire and get reclaimed.
 *
 * H15: lease-field contract (ServiceBooking.leaseUntil/leaseOwner):
 *  - owner is required (non-empty string) — anonymous claims are rejected;
 *  - legacy documents missing the fields are claimable: MongoDB matches
 *    `{ leaseUntil: null }` against missing fields, so first claim also
 *    backfills both fields;
 *  - a document carrying leaseOwner with a missing/expired leaseUntil is
 *    reclaimable (stale recovery);
 *  - renewal is owner-gated (renewLease) — see H16.
 */
export const claimLease = async (bookingId, owner, ttlMs = LEASE_TTL_MS) => {
  if (!owner || typeof owner !== "string" || !owner.trim()) {
    throw Object.assign(new Error("claimLease requires a non-empty owner"), { statusCode: 400 });
  }
  const now = new Date();
  const result = await ServiceBooking.findOneAndUpdate(
    {
      _id: bookingId,
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
    },
    { $set: { leaseUntil: new Date(now.getTime() + ttlMs), leaseOwner: owner } },
    { returnDocument: "after" }
  );
  return result;
};

/**
 * H15/H16: owner-gated renewal. Only the current lease holder may extend;
 * anyone else (or an expired lease) gets null — the caller must re-claim.
 */
export const renewLease = async (bookingId, owner, ttlMs = LEASE_TTL_MS) => {
  if (!owner || typeof owner !== "string" || !owner.trim()) {
    throw Object.assign(new Error("renewLease requires a non-empty owner"), { statusCode: 400 });
  }
  const now = new Date();
  return ServiceBooking.findOneAndUpdate(
    {
      _id: bookingId,
      leaseOwner: owner,
      leaseUntil: { $gt: now },
    },
    { $set: { leaseUntil: new Date(now.getTime() + ttlMs) } },
    { returnDocument: "after" }
  );
};

/**
 * H16: owner-gated release. Only the holder named in leaseOwner may clear
 * the lease, so an expired/stale worker can never release another worker's
 * active lease. Repeated release by the owner is safe (second call matches
 * zero documents → returns false, no error). Returns true iff this call
 * cleared the lease.
 */
export const releaseLease = async (bookingId, expectedOwner = null) => {
  const filter = expectedOwner
    ? { _id: bookingId, leaseOwner: expectedOwner }
    : { _id: bookingId, leaseOwner: null };
  const res = await ServiceBooking.updateOne(
    filter,
    { $set: { leaseUntil: null, leaseOwner: null } }
  );
  return (res.modifiedCount || 0) > 0;
};

/**
 * Helper to notify customer via Socket/Push (Avoid SMS to prevent OTP mangling)
 */
const notifyCustomer = async (booking, message, io, { isCancellation = false, eventType = "BOOKING_UPDATE" } = {}) => {
    try {
        if (!booking.customerId) return;

        const title = eventType === "BOOKING_EXPIRED"
            ? "Booking Expired"
            : (isCancellation ? "Booking Cancelled" : "Booking Update");

        // High-priority push notification delivered even when app is closed/backgrounded
        const { sendPushNotification } = await import("./sendNotification.js");
        await sendPushNotification(booking.customerId.toString(), {
            title,
            body: message,
            data: { bookingId: booking._id.toString(), type: eventType, eventType }
        }, { recipientType: "customer", priority: "high" });

        // Socket for real-time — room-scoped DTO only (never global io.emit)
        if (io) {
            if (eventType === "BOOKING_EXPIRED") {
                io.to(`customer_${booking.customerId}`).emit("booking_expired", {
                    bookingId: booking._id.toString(),
                    status: "expired",
                    cancelReason: booking.cancelReason || "technician_no_action",
                    message,
                });
            } else if (isCancellation) {
                io.to(`customer_${booking.customerId}`).emit("booking_cancelled", {
                    ...toBookingCancelledDTO(booking, booking.cancelReason || "no_technician_accept"),
                    message
                });
            } else {
                io.to(`customer_${booking.customerId}`).emit("booking_reminder", {
                    bookingId: booking._id.toString(),
                    type: eventType,
                    message,
                });
            }
            if (isCancellation || eventType === "BOOKING_EXPIRED") {
                const { emitBookingStatusToCustomer } = await import("./customerRealtime.js");
                emitBookingStatusToCustomer({
                    io,
                    booking,
                    status: eventType === "BOOKING_EXPIRED" ? "expired" : "cancelled",
                    extra: { cancelReason: booking.cancelReason || "no_technician_accept", message },
                });
            }
        }
    } catch (err) {
        console.error("notifyCustomer error:", err.message);
    }
};

/** Release an assigned technician (atomic, idempotent) and record history. */
const releaseTechnicianAssignment = async (bookingId, releaseReason, { autoCancelAt = null } = {}) => {
  const now = new Date();
  const booking = await ServiceBooking.findOneAndUpdate(
    {
      _id: bookingId,
      status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
      technicianId: { $ne: null },
    },
    {
      $set: {
        technicianId: null,
        // CS1: clear the snapshot the customer app displays.
        technicianSnapshot: { name: null, mobile: null, deleted: false },
        status: "pending",
        assignmentStatus: "unassigned",
        autoCancelAt: autoCancelAt || new Date(now.getTime() + 5 * 60 * 1000),
        completionPinnedAt: null,
        completionOtpRequestedAt: null,
      },
      $inc: { version: 1 },
    },
    { returnDocument: "before" }
  );

  if (booking) {
    await ServiceBooking.updateOne(
      { _id: bookingId },
      {
        $push: {
          assignmentAttempts: {
            technicianId: booking.technicianId, // pre-release value ({ new: false })
            attemptNumber: (booking.assignmentAttempts?.length || 0) + 1,
            status: "released",
            acceptedAt: booking.assignedAt || null,
            releasedAt: now,
            releaseReason,
          },
        },
      }
    );
    await closeActiveChallengesForBooking(bookingId, { to: "cancelled", now }).catch((err) => {
      console.error(`[Cron:Release] Challenge cleanup failed for ${bookingId}:`, err.message);
    });
    try {
      const { emitBookingStatusToCustomer } = await import("./customerRealtime.js");
      emitBookingStatusToCustomer({
        booking,
        status: "pending",
        extra: { technicianReleased: true, releaseReason, customerStatusLabel: "Awaiting technician" },
      });
    } catch {
      // realtime is best-effort
    }
  }
  return booking;
};

/**
 * 🛰 Expire every broadcast + offer for a booking, bump the affected
 * technicians' feed cursors, then notify them live:
 *   - technician:jobs_changed (refetch once)
 *   - job:expired (drop the card instantly — Location Pipeline P1.5)
 * Shared by ALL expiry paths (auto-cancel, OTW timeout, travel no-show).
 */
const expireBroadcastsForBooking = async (io, bookingId, reason, expiresAt = new Date()) => {
  try {
    await JobBroadcast.updateMany(
      { bookingId },
      {
        $set: {
          status: "expired",
          expiredAt: new Date(),
          expiredReason: reason,
          lastPushedAt: null,
          lastPushedVersion: null,
        },
      }
    );
    await TechnicianBookingOffer.updateMany(
      { bookingId, decision: "offered" },
      { $set: { decision: "expired" } }
    );

    const affectedTechs = await JobBroadcast.find({ bookingId }).distinct("technicianId");
    if (affectedTechs.length > 0) {
      await TechnicianProfile.updateMany(
        { _id: { $in: affectedTechs } },
        { $set: { lastJobsChangeAt: new Date() } }
      );
      affectedTechs.forEach((techId) => {
        emitJobsChanged(io, techId);
        emitJobExpired(io, techId, { bookingId, expiresAt, reason });
      });
    }
    return affectedTechs;
  } catch (err) {
    console.error(`[Cron:Expiry] expireBroadcastsForBooking failed for ${bookingId}:`, err.message);
    return [];
  }
};

export const initBookingCrons = (io) => {
    console.log("⏰ Initializing consolidated booking crons...");

    /**
     * ─── CRON 1: EXPIRY & AUTO-CANCEL (Every 5 mins) ─────────────────────
     * Expires ONLY unassigned bookings whose autoCancelAt has passed.
     * Lease-claimed per booking — safe across multiple app instances.
     * Rechecks state after claiming (never expires an accepted booking).
     * ─────────────────────────────────────────────────────────────────────
     */
    cron.schedule("* * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();
            const expiredJobs = await ServiceBooking.find({
                status: { $in: ["pending", "broadcasted"] },
                autoCancelAt: { $lte: now },
                technicianId: null,
            }).select("_id assignmentAttempts").limit(100);

            const owner = `expiry-worker:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;

            for (const job of expiredJobs) {
                const { _id } = job;
                const cancelReason = resolveExpiryCancelReason(job);
                const claimed = await claimLease(_id, owner);
                if (!claimed) continue;

                try {
                    const expired = await expireUnassignedBooking(_id, owner, now, { cancelReason });
                    if (!expired) continue;

                    await settleCancellationPayment({
                      bookingId: _id,
                      feePaise: 0,
                      reason: "system_cancellation",
                    }).catch((err) => {
                      console.error(`[Cron:Expiry] Settlement failed for ${_id}:`, err.message);
                    });

                    await closeActiveChallengesForBooking(_id, { to: "expired", now }).catch((err) => {
                      console.error(`[Cron:Expiry] Challenge cleanup failed for ${_id}:`, err.message);
                    });

                    // Batch: expire all broadcasts + offers for this booking,
                    // bump cursors, and tell live techs the offer died
                    // (jobs_changed + job:expired).
                    await expireBroadcastsForBooking(io, _id, cancelReason, now);
                    await releaseScheduledSlot({
                      bookingId: _id,
                      reason: "booking_expired",
                      expired: true,
                    }).catch((releaseErr) => {
                      console.error(`[Cron:Expiry] Slot release failed for ${_id}:`, releaseErr.message);
                    });

                    const hadPriorAssignment = cancelReason === "technician_no_action";
                    let message;
                    if (expired.bookingType === "instant") {
                      message = hadPriorAssignment
                        ? "Your assigned technician was released and we couldn't find a replacement in time. Your booking has expired. Please try again."
                        : "We couldn't find a technician for your immediate booking. It has expired. Please try again later.";
                    } else {
                      message = hadPriorAssignment
                        ? "Your assigned technician was released and no replacement accepted before the booking expired. Please book again."
                        : "No technician accepted your scheduled booking 5 hours before the start. It has been cancelled automatically.";
                    }
                    await notifyCustomer(expired, message, io);
                    console.log(`[Cron:Expiry] Auto-cancelled ${expired.bookingType} job ${_id}`);
                } finally {
                    await releaseLease(_id, owner);
                }
            }
        } catch (err) {
            console.error("[Cron:Expiry Error]", err);
        }
    });

    /**
     * ─── BF4: NO TECHNICIAN AVAILABLE (every minute) ──────────────────────
     * An instant booking whose offers were all declined/expired (or that never
     * had a candidate) used to sit "searching" until autoCancelAt = creation +
     * 60 min. After a short grace with no live offer, pull autoCancelAt to now
     * so the expiry cron closes it with the "couldn't find a technician"
     * message and a full refund.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("* * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();
            // Terms §13.1: 20-minute technician-acceptance target.
            const graceMs = Math.max(2, Number(process.env.INSTANT_NO_TECH_GRACE_MINUTES) || 20) * 60 * 1000;
            const stuck = await ServiceBooking.find({
                bookingType: "instant",
                status: { $in: ["pending", "broadcasted"] },
                technicianId: null,
                createdAt: { $lte: new Date(now.getTime() - graceMs) },
                autoCancelAt: { $gt: now },
            }).select("_id").limit(100).lean();

            for (const { _id } of stuck) {
                const liveOffer = await JobBroadcast.exists({
                    bookingId: _id,
                    status: "sent",
                    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
                });
                if (liveOffer) continue;
                const res = await ServiceBooking.updateOne(
                    { _id, status: { $in: ["pending", "broadcasted"] }, technicianId: null, autoCancelAt: { $gt: now } },
                    { $set: { autoCancelAt: now, customerStatusLabel: "No technician available" } }
                );
                if (res.modifiedCount) console.log(`[Cron:NoTech] ${_id} has no live offer — expiring now`);
            }
        } catch (err) {
            console.error("[Cron:NoTech Error]", err);
        }
    });

    /**
     * ─── CRON 2: RE-BROADCAST / REMINDERS (Every 10 mins) ──────────────────
     * Only re-broadcast bookings that actually need it (dirty tracking).
     * Uses lastRebroadcastAt and jobChangedAt to avoid unnecessary work.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("*/10 * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();
            const tenMinsAgo = new Date(now.getTime() - 10 * 60 * 1000);

            // Only consider jobs that were not re-broadcast recently. The
            // legacy `$expr: jobChangedAt > lastRebroadcastAt` clause is gone:
            // `jobChangedAt` is never written anywhere, so it never fired and
            // every pending job was re-matched every cycle. Instead we rely on
            // `lastRebroadcastAt` + the live-offer check below.
            const jobsToBroadcast = await ServiceBooking.find({
                status: { $in: ["pending", "broadcasted"] },
                technicianId: null,
                autoCancelAt: { $gt: now },
                // Legacy rows have no dispatchEligibleAt and remain eligible.
                dispatchEligibleAt: { $not: { $gt: now } },
                $or: [
                  { lastRebroadcastAt: { $exists: false } },
                  { lastRebroadcastAt: { $lt: tenMinsAgo } },
                ],
            })
              .select("_id")
              .sort({ createdAt: 1 })
              .limit(10)
              .lean();

            for (const { _id } of jobsToBroadcast) {
                // ⚡ Skip jobs that still have live, unexpired offers. Re-running
                // the full matching engine while technicians already hold an
                // offer is pure waste (and re-notifies them after dedupe).
                const liveOffer = await JobBroadcast.exists({
                    bookingId: _id,
                    status: "sent",
                    expiresAt: { $gt: now },
                });
                if (liveOffer) {
                    await ServiceBooking.updateOne(
                      { _id },
                      { $set: { lastRebroadcastAt: new Date() } }
                    ).catch(() => {});
                    continue;
                }

                const claimed = await claimLease(_id, "rebroadcast-worker");
                if (!claimed) continue;
                let matched = false;
                try {
                    await matchAndBroadcastBooking(_id, io);
                    matched = true;
                } catch (err) {
                    console.error("[Cron:match error]", { bookingId: _id, error: err.message });
                } finally {
                    await releaseLease(_id, "rebroadcast-worker");
                    if (matched) {
                        await ServiceBooking.updateOne(
                          { _id },
                          { $set: { lastRebroadcastAt: new Date() } }
                        ).catch(() => {});
                    }
                }
            }
        } catch (err) {
            console.error("[Cron:Broadcast Error]", err);
        }
    });

    /**
     * ─── CRON 3: INSTANT ON-THE-WAY TIMEOUT (Every 1 min) ─────────────────
     * DOCUMENTED POLICY: an instant booking accepted by a technician must be
     * started (On The Way) within 30 minutes. If not:
     *   - 1st timeout: release + re-dispatch (recorded in assignmentAttempts)
     *   - 2nd timeout: release + re-dispatch (recorded)
     *   - 3rd timeout: cancel with technician_no_action + notify customer
     * No penalty is debited here (technician fault handling is explicit in
     * technician cancellation); this is a release policy, not a money event.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("* * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();
            const timedOut = await ServiceBooking.find({
                status: "accepted",
                bookingType: "instant",
                autoCancelAt: { $lte: now, $ne: null },
                technicianId: { $ne: null },
            }).select("_id technicianId").limit(50);

            for (const { _id } of timedOut) {
                const claimed = await claimLease(_id, "otw-timeout-worker");
                if (!claimed) continue;
                try {
                    const fresh = await ServiceBooking.findById(_id)
                      .select("status autoCancelAt technicianId assignmentAttempts cancelReason")
                      .lean();
                    if (!fresh || fresh.status !== "accepted" || fresh.technicianId == null || !fresh.autoCancelAt || fresh.autoCancelAt > now) {
                        continue;
                    }

                    // Never release a technician while an unexpired completion
                    // OTP is outstanding. The challenge expiry bounds the hold.
                    if (await hasActiveCompletionChallenge(_id, now)) {
                        console.log(`[Cron:OTWTimeout] Holding ${_id}: completion OTP in progress`);
                        continue;
                    }

                    const releasedCount = (fresh.assignmentAttempts || []).filter(
                      (a) => a.status === "released" && a.releaseReason === "on_the_way_timeout"
                    ).length;

                    if (releasedCount >= MAX_RELEASES_BEFORE_CANCEL) {
                        // Policy escalation: cancel with technician fault.
                        // Guarded by the deadline so a concurrent OTP pin
                        // (which extends autoCancelAt) aborts the cancel.
                        const cancelled = await ServiceBooking.updateOne(
                          {
                            _id,
                            status: "accepted",
                            technicianId: fresh.technicianId,
                            autoCancelAt: { $lte: now },
                          },
                          {
                            $set: {
                              status: "cancelled",
                              cancelReason: "technician_no_action",
                              cancelledBy: "system",
                              cancelledAt: now,
                              cancellationStatus: "system_cancelled",
                              cancellationFee: 0,
                              cancellationFeePaise: 0,
                              cancellationFeeStatus: "waived",
                              cancellationFeeRule: "system_cancelled_free",
                              cancellationFeeComputedAt: now,
                              reacceptEligible: false,
                              technicianId: null,
                              assignmentStatus: "released",
                              autoCancelAt: null,
                              completionPinnedAt: null,
                              completionOtpRequestedAt: null,
                            },
                            $inc: { version: 1 },
                          }
                        );
                        if (cancelled.modifiedCount === 0) continue;
                        await settleCancellationPayment({
                          bookingId: _id,
                          feePaise: 0,
                          reason: "system_cancellation",
                        }).catch((err) => {
                          console.error(`[Cron:OTWTimeout] Settlement failed for ${_id}:`, err.message);
                        });
                        await closeActiveChallengesForBooking(_id, { to: "cancelled", now }).catch((err) => {
                            console.error(`[Cron:OTWTimeout] Challenge cleanup failed for ${_id}:`, err.message);
                        });
                        await expireBroadcastsForBooking(io, _id, "technician_no_action");
                        await notifyCustomer(
                          claimed,
                          "The technician did not start the job in time, so your booking was cancelled. Please book again.",
                          io
                        );
                        console.log(`[Cron:OTWTimeout] Cancelled ${_id} (3rd release)`);
                        continue;
                    }

                    // Release + re-dispatch (keeps original booking ID + history).
                    // Guarded by the deadline so a concurrent OTP pin aborts
                    // the release instead of stranding an active challenge.
                    const released = await ServiceBooking.updateOne(
                      {
                        _id,
                        status: "accepted",
                        technicianId: fresh.technicianId,
                        autoCancelAt: { $lte: now },
                      },
                      {
                        $set: {
                          technicianId: null,
                          status: "pending",
                          assignmentStatus: "unassigned",
                          autoCancelAt: new Date(now.getTime() + 5 * 60 * 1000),
                          completionPinnedAt: null,
                          completionOtpRequestedAt: null,
                        },
                        $push: {
                          assignmentAttempts: {
                            technicianId: fresh.technicianId,
                            attemptNumber: (fresh.assignmentAttempts?.length || 0) + 1,
                            status: "released",
                            acceptedAt: claimed.assignedAt || null,
                            releasedAt: now,
                            releaseReason: "on_the_way_timeout",
                          },
                        },
                        $inc: { version: 1 },
                      }
                    );
                    if (released.modifiedCount === 0) continue;
                    await closeActiveChallengesForBooking(_id, { to: "cancelled", now }).catch((err) => {
                        console.error(`[Cron:OTWTimeout] Challenge cleanup failed for ${_id}:`, err.message);
                    });
                    await expireBroadcastsForBooking(io, _id, "on_the_way_timeout", now);
                    await matchAndBroadcastBooking(_id, io);
                    await notifyCustomer(
                      claimed,
                      "Your technician did not start travel in time. We are finding you a new technician.",
                      io
                    );
                    console.log(`[Cron:OTWTimeout] Released + re-dispatched ${_id} (release #${releasedCount + 1})`);
                } finally {
                    await releaseLease(_id, "otw-timeout-worker");
                }
            }
        } catch (err) {
            console.error("[Cron:OTWTimeout Error]", err);
        }
    });

    /**
     * ─── CRON 4: SCHEDULED TRAVEL ENFORCEMENT + ESCALATION (Every 1 min) ──
     * slot −35 min: Start Travel alert (existing, one-shot flag).
     * slot −25 min: second reminder if not travelling yet.
     * slot −15 min: mark at-risk + notify admin dashboard.
     * slot −10 min: reassign if another technician is feasible; otherwise
     *               keep and notify admin (manual escalation).
     * No automatic reassignment once the technician has started travel.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("* * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();

            // ── −35 min: Start Travel CTA (one-shot) ──
            const alertMin = new Date(now.getTime() + 34 * 60 * 1000);
            const alertMax = new Date(now.getTime() + 40 * 60 * 1000);

            const pendingAlerts = await ServiceBooking.find({
                status: { $in: ["accepted", "on_the_way"] },
                bookingType: "schedule",
                scheduledAt: { $gte: alertMin, $lte: alertMax },
                "remindersSent.enforceOTW": false,
                technicianId: { $ne: null },
            });

            for (const b of pendingAlerts) {
                const ctaMessage = "Your scheduled job starts in 35 minutes. Please click 'Yes' to start your travel now.";

                await notifyTechnicianWithFallback(io, b.technicianId.toString(), {
                    event: "booking:travel_reminder",
                    data: { bookingId: b._id, message: ctaMessage, type: "START_TRAVEL_CTA" },
                    pushTitle: "🕒 Travel Reminder",
                    pushBody: ctaMessage,
                    smsMessage: `Urgent: Your job ${b._id} starts in 35 mins. Please start travel now.`
                }, true);

                await notifyCustomer(b, "Your technician has been alerted and is starting travel for your scheduled job.", io);

                // Atomic one-shot — only the worker that flips the flag delivers.
                const updated = await ServiceBooking.updateOne(
                    { _id: b._id, "remindersSent.enforceOTW": false },
                    { $set: { "remindersSent.enforceOTW": true, enforcementAlertAt: now } }
                );
                if (updated.modifiedCount > 0) {
                    console.log(`[Cron:Enforcement] Dual travel reminders sent for job ${b._id}`);
                }
            }

            // ── Escalation ladder for technicians who never start travel ──
            const escalationStages = [
                { flag: "escalate25", mins: 25, step: 1 },
                { flag: "escalate15", mins: 15, step: 2 },
                { flag: "escalate10", mins: 10, step: 3 },
            ];

            for (const stage of escalationStages) {
                const stageMin = new Date(now.getTime() + (stage.mins - 1) * 60 * 1000);
                const stageMax = new Date(now.getTime() + (stage.mins + 5) * 60 * 1000);
                const atRisk = await ServiceBooking.find({
                    status: { $in: ["accepted"] },
                    bookingType: "schedule",
                    scheduledAt: { $gte: stageMin, $lte: stageMax },
                    [`remindersSent.${stage.flag}`]: false,
                    technicianId: { $ne: null },
                }).select("_id technicianId scheduledAt");

                for (const b of atRisk) {
                    const claimed = await claimLease(b._id, `escalation-${stage.flag}`);
                    if (!claimed) continue;
                    try {
                        const fresh = await ServiceBooking.findById(b._id)
                          .select("status scheduledAt remindersSent technicianId lateCompletionAtRisk backupTechnicianId")
                          .lean();
                        if (!fresh || fresh.status !== "accepted" || fresh.technicianId == null ||
                            fresh.remindersSent?.[stage.flag]) {
                            continue;
                        }

                        if (stage.step === 1) {
                            // −25 min: second reminder
                            await notifyTechnicianWithFallback(io, fresh.technicianId.toString(), {
                                event: "booking:travel_escalation",
                                data: { bookingId: b._id, message: "Your job starts in 25 minutes — please start travel now.", type: "START_TRAVEL_URGENT" },
                                pushTitle: "⏰ Job starts in 25 min",
                                pushBody: "Please start travel now.",
                                smsMessage: `Your job starts in 25 mins. Please start travel now.`
                            }, true);
                        } else if (stage.step === 2) {
                            // −15 min: at-risk → notify admin dashboard
                            await notifyCustomer(claimed, "Your technician hasn't started travel yet. We are monitoring this booking.", io);
                            if (io) {
                                io.to("admin_dashboard").emit("booking_at_risk", {
                                    bookingId: b._id,
                                    technicianId: fresh.technicianId,
                                    scheduledAt: fresh.scheduledAt,
                                    type: "SCHEDULED_AT_RISK",
                                });
                            }
                        } else {
                            // −10 min: reassign if feasible; otherwise manual escalation.
                            // Hold the assignment while the customer is confirming
                            // completion; re-checked next minute if the code expires.
                            if (await hasActiveCompletionChallenge(b._id, now)) {
                                console.log(`[Cron:Enforcement] Holding ${b._id}: completion OTP in progress`);
                                continue;
                            }
                            // Backup-first late completion: never blind-release the
                            // original technician while their current job is at risk
                            // and no backup has accepted.
                            if (fresh.lateCompletionAtRisk && !fresh.backupTechnicianId) {
                                if (io) {
                                    io.to("admin_dashboard").emit("booking_at_risk", {
                                        bookingId: b._id,
                                        technicianId: fresh.technicianId,
                                        scheduledAt: fresh.scheduledAt,
                                        type: "LATE_COMPLETION_KEEP_ORIGINAL",
                                    });
                                }
                                continue;
                            }
                            const redispatchWindowMs = SCHEDULED_REDISPATCH_WINDOW_MINUTES * 60 * 1000;
                            const releaseAutoCancelAt = new Date(Math.max(
                              now.getTime() + redispatchWindowMs,
                              fresh.scheduledAt
                                ? new Date(fresh.scheduledAt).getTime() - 5 * 60 * 60 * 1000
                                : 0
                            ));
                            const released = await releaseTechnicianAssignment(b._id, "schedule_travel_no_show", {
                              autoCancelAt: releaseAutoCancelAt,
                            });
                            if (released) {
                                await expireBroadcastsForBooking(io, b._id, "schedule_travel_no_show");
                                await matchAndBroadcastBooking(b._id, io);
                                await notifyCustomer(claimed, "Your technician hasn't started travel. We are finding a replacement.", io);
                            } else {
                                if (io) {
                                    io.to("admin_dashboard").emit("booking_at_risk", {
                                        bookingId: b._id,
                                        technicianId: fresh.technicianId,
                                        scheduledAt: fresh.scheduledAt,
                                        type: "SCHEDULED_MANUAL_ESCALATION",
                                    });
                                }
                            }
                        }

                        await ServiceBooking.updateOne(
                            { _id: b._id, [`remindersSent.${stage.flag}`]: false },
                            { $set: { [`remindersSent.${stage.flag}`]: true } }
                        );
                    } finally {
                        await releaseLease(b._id, `escalation-${stage.flag}`);
                    }
                }
            }
        } catch (err) {
            console.error("[Cron:Enforcement Error]", err);
        }
    });

    /**
     * ─── CRON 5: SCHEDULED REMINDERS (Every 1 min) ─────────────────────────
     * Fires h24 (24h before), h1 (1h before), min15 (15min before) reminders
     * to assigned technicians. Each reminder is atomic and one-shot — the
     * flag flips only if it was still false (multi-instance safe).
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("* * * * *", async () => {
        try {
            if (!dbReady()) return;
            const now = new Date();

            const { getReminderConfig } = await import("./companyProfile.js");
            const rCfg = await getReminderConfig();
            const h1Lead = rCfg.scheduledReminderMinutes || 60;
            const h1HalfWin = Math.max(2, Math.floor((rCfg.scheduledReminderWindowMinutes || 10) / 2));

            const reminderSpecs = [
                { flag: "h24", minOffsetMin: 23 * 60 + 50, maxOffsetMin: 24 * 60 + 10 },
                { flag: "h1", minOffsetMin: Math.max(1, h1Lead - h1HalfWin), maxOffsetMin: h1Lead + h1HalfWin },
                { flag: "min15", minOffsetMin: 13, maxOffsetMin: 17 },
            ];

            for (const spec of reminderSpecs) {
                const rMin = new Date(now.getTime() + spec.minOffsetMin * 60 * 1000);
                const rMax = new Date(now.getTime() + spec.maxOffsetMin * 60 * 1000);
                const bookings = await ServiceBooking.find({
                    status: { $in: ["accepted"] },
                    bookingType: "schedule",
                    scheduledAt: { $gte: rMin, $lte: rMax },
                    [`remindersSent.${spec.flag}`]: false,
                    technicianId: { $ne: null },
                }).select("_id").limit(100);

                for (const { _id } of bookings) {
                    const b = await ServiceBooking.findById(_id);
                    if (!b) continue;
                    await sendScheduledReminder(b, spec.flag, io);
                    // Atomic one-shot — only flips if still false.
                    await ServiceBooking.updateOne(
                        { _id, [`remindersSent.${spec.flag}`]: false },
                        { $set: { [`remindersSent.${spec.flag}`]: true } }
                    );
                }
            }
        } catch (err) {
            console.error("[Cron:Reminders Error]", err);
        }
    });

    /**
     * ─── CRON 6: LATE COMPLETION / BACKUP-FIRST REPLACEMENT (Every 5 min) ──
     * If an in-progress scheduled job is projected to overrun the next slot
     * minus the 35-minute buffer, mark it at risk and offer a backup. The
     * original technician remains assigned until the backup accepts.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("*/5 * * * *", async () => {
        try {
            if (!dbReady()) return;
            await runLateCompletionWatchdog({ io });

            // Emit live SLA breach alerts once per stalled/overtime booking (Instant + Scheduled)
            const now = new Date();
            const slaCandidates = await ServiceBooking.find({
                isArchived: { $ne: true },
                slaAlertSentAt: null,
                $or: buildSlaMongoClauses(now),
            })
                .select("_id bookingType status technicianId assignedAt scheduledAt onTheWayAt reachedAt inProgressAt estimatedDurationMinutes serviceId")
                .populate("serviceId", "durationMinutes")
                .limit(50)
                .lean();

            for (const b of slaCandidates) {
                const sla = computeBookingSlaState(b, now);
                if (!sla) continue;
                const claimed = await ServiceBooking.updateOne(
                    { _id: b._id, slaAlertSentAt: null },
                    { $set: { slaAlertSentAt: now, slaAlertReason: sla.code } }
                );
                if (claimed.modifiedCount > 0 && io) {
                    io.to("admin_dashboard").emit("booking_at_risk", {
                        bookingId: String(b._id),
                        bookingType: b.bookingType,
                        technicianId: b.technicianId ? String(b.technicianId) : null,
                        type: String(sla.code || "sla_breach").toUpperCase(),
                        label: sla.label,
                        detail: sla.detail,
                    });
                }
            }
        } catch (err) {
            console.error("[Cron:LateCompletion Error]", err);
        }
    });

    /**
     * ─── CRON 8: SLOT HOLD EXPIRY + CAPACITY RECONCILER (Every 5 min) ─────
     * Expires holds whose booking never got accepted and recomputes the
     * approximate counters from authoritative rows. Counter drift is bounded
     * by this sweep; TechnicianSlot's unique index is still the hard guard.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("*/5 * * * *", async () => {
        try {
            if (!dbReady()) return;
            const expiredBookingIds = await expireStaleSlotHolds({ limit: 100 });
            for (const bookingId of expiredBookingIds) {
                const expiredUpdate = await ServiceBooking.updateOne(
                    { _id: bookingId, status: { $in: ["pending", "broadcasted"] }, technicianId: null },
                    { $set: { status: "expired", cancelReason: "slot_hold_expired" }, $inc: { version: 1 } }
                ).catch(() => null);
                if (expiredUpdate?.modifiedCount > 0) {
                    await settleCancellationPayment({
                        bookingId,
                        feePaise: 0,
                        reason: "booking_expired",
                    }).catch((err) => {
                        console.error(`[Cron:SlotHold] Settlement failed for ${bookingId}:`, err.message);
                    });
                }
            }
            await reconcileSlotCapacity({ limit: 100 });
            await cleanupZeroCapacityRows();

            // Auto-confirm customer no-show claims whose response window expired.
            const dueNoShows = await ServiceBooking.find({
                customerNoShowStatus: "awaiting_customer",
                customerNoShowResponseDeadline: { $ne: null, $lte: new Date() },
            }).select("_id technicianId financialSnapshot").limit(50);
            for (const claim of dueNoShows) {
                const techAmountPaise = Number(claim.financialSnapshot?.technicianAmountPaise) || 0;
                const totalPaise = Number(claim.financialSnapshot?.totalAmountPaise) || 0;
                const raw = Math.round(techAmountPaise * (CUSTOMER_NO_SHOW_COMPENSATION_PERCENT / 100));
                const compensationPaise = CUSTOMER_NO_SHOW_COMPENSATION_ENABLED
                    ? Math.min(totalPaise > 0 ? totalPaise : raw, Math.max(CUSTOMER_NO_SHOW_MIN_COMPENSATION_PAISE, raw))
                    : 0;
                const result = await ServiceBooking.updateOne(
                    { _id: claim._id, customerNoShowStatus: "awaiting_customer" },
                    {
                        $set: {
                            customerNoShowStatus: "confirmed",
                            customerNoShowConfirmedAt: new Date(),
                            customerNoShowCompensationPaise: compensationPaise,
                            customerNoShowCompensationStatus: compensationPaise > 0 ? "recorded" : "none",
                        },
                        $inc: { version: 1 },
                    }
                );
                if (result.modifiedCount > 0 && claim.technicianId) {
                    const { default: TechnicianProfile } = await import("../Schemas/TechnicianProfile.js");
                    await TechnicianProfile.updateOne(
                        { _id: claim.technicianId },
                        { $inc: { customerNoShowConfirmedCount: 1 } }
                    ).catch(() => {});
                }
            }
        } catch (err) {
            console.error("[Cron:SlotMaintenance Error]", err);
        }
    });

    /**
     * ─── CRON 9: SCHEDULED JOB POOL WATCHDOG (Every 5 min) ───────────────
     * Escalates due pool jobs to admin and marks past-scheduled jobs overdue.
     * Pooled bookings are never auto-cancelled; only their temporary capacity
     * hold is released when no technician slot exists.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("*/5 * * * *", async () => {
        try {
            if (!dbReady()) return;
            await runScheduledPoolWatchdog({ io });
        } catch (err) {
            console.error("[Cron:ScheduledPool Error]", err);
        }
    });

    console.log("✅ Consolidated booking crons are active.");

    /**
     * ─── CRON 7: COMPLETED-UNPAID PAYMENT REMINDERS (Hourly) ───────────────
     * Reminds customers of completed bookings still awaiting payment
     * (24h + 72h) and escalates 7d+ overdue bookings to the admin
     * dashboard. Notification-only: never touches settlement, ledger,
     * wallet, or payout state. Stage claims are atomic — overlapping
     * workers cannot double-send.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("0 * * * *", async () => {
        try {
            if (!dbReady()) return;
            const summary = await runPaymentReminderSweep({ io });
            const total = ["first", "second", "escalated"].reduce(
                (a, s) => a + (summary[s]?.sent || 0), 0
            );
            if (total > 0 || summary.first?.retry > 0) {
                console.log("[Cron:PaymentReminder]", JSON.stringify(summary));
            }
        } catch (err) {
            console.error("[Cron:PaymentReminder Error]", err);
        }
    });

    /**
     * ─── CRON 8: REWARD LOT EXPIRY (Hourly) ──────────────────────────────
     * Expires eligible customer reward coin lots FIFO. Idempotent per lot
     * ("reward-expire:<lotId>"); overlapping workers cannot double-expire.
     * Notification-free; expiry is visible in reward history.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("30 * * * *", async () => {
        try {
            if (!dbReady()) return;
            const summary = await expireRewards({ now: new Date(), limit: 200 });
            if (summary.expired > 0) {
                console.log("[Cron:RewardExpiry]", JSON.stringify(summary));
            }
        } catch (err) {
            console.error("[Cron:RewardExpiry Error]", err);
        }
    });

    /**
     * ─── CRON 9: REWARD MISSED-AWARD RECOVERY (Every 6 hours) ────────────
     * Recovers settled bookings the post-settlement hook missed (hook
     * failure, crash, standalone fallback). Bounded scan, idempotent
     * awards; fully-refunded bookings reported, never awarded. Never
     * blocks payment or settlement — read-compute-write on reward docs
     * only, failures logged per booking.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("0 */6 * * *", async () => {
        try {
            if (!dbReady()) return;
            const summary = await recoverMissedRewards({ limit: 100 });
            if (summary.awarded > 0 || summary.failed.length > 0) {
                console.log("[Cron:RewardRecovery]", JSON.stringify(summary));
            }
        } catch (err) {
            console.error("[Cron:RewardRecovery Error]", err);
        }
    });

    /**
     * ─── CRON 10: REWARD REDEMPTION RESERVATION EXPIRY (Every 5 min) ──────
     * Releases abandoned payment-time reservations and restores their FIFO
     * lots. Manual-review payments stay held until an operator resolves them;
     * successful pending captures are consumed instead of released.
     * ──────────────────────────────────────────────────────────────────────
     */
    cron.schedule("*/5 * * * *", async () => {
        try {
            if (!dbReady()) return;
            const summary = await expireRedemptionReservations({ limit: 200 });
            if (summary.released > 0 || summary.consumed > 0 || summary.failed.length > 0) {
                console.log("[Cron:RewardRedemptionExpiry]", JSON.stringify(summary));
            }
        } catch (err) {
            console.error("[Cron:RewardRedemptionExpiry Error]", err);
        }
    });
};

// 🧹 CRON 6: ORPHANED JOBBROADCAST CLEANUP (Every 30 min)
// Exported handle lets tests stop the module-level timer so the process can
// exit (regression suites import the lease helpers from this module).
export const orphanBroadcastCleanupTask = cron.schedule("*/30 * * * *", async () => {
    try {
        if (!dbReady()) return;
        
        // Clean up broadcasts with null expiresAt that are older than 2 hours
        // These are likely orphaned from failed broadcasts
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        
        const result = await JobBroadcast.deleteMany({
          status: "sent",
          $or: [
            { expiresAt: { $exists: false } },
            { expiresAt: null },
            { expiresAt: { $lt: twoHoursAgo } }
          ],
          createdAt: { $lt: twoHoursAgo }
        });
        
        if (result.deletedCount > 0) {
          console.log(`[Cron:Cleanup] Removed ${result.deletedCount} orphaned JobBroadcast(s)`);
        }
    } catch (err) {
        console.error("[Cron:Cleanup Error]", err);
    }
});
