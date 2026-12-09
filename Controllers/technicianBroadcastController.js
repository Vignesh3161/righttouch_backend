import mongoose from "mongoose";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import User from "../Schemas/User.js";
import { notifyCustomerJobAccepted, notifyJobTaken, emitJobsChanged, notifyTechnicianWithFallback } from "../Utils/sendNotification.js";
import { fetchTechnicianJobsInternal } from "../Utils/technicianJobFetch.js";
import { ensureTechnician } from "../Utils/ensureTechnician.js";
import { checkTechnicianActivation } from "../Utils/technicianActivation.js";
import { evaluateJobFeasibility, loadCommittedQueues } from "../Utils/technicianMatching.js";
import { scheduleChainFeasible } from "../Utils/feasibility.js";
import Service from "../Schemas/Service.js";
import Category from "../Schemas/Category.js";
import { checkTechnicianEligibility, getTechnicianOrigin } from "../Services/technicianEligibilityService.js";
import { auditPurgeAt, offerPurgeAt } from "../Utils/broadcastRetention.js";
import { bookingDeadlineFilter } from "../Utils/bookingStatus.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import { confirmScheduledSlot, confirmSlotCapacity } from "../Services/slotCapacityService.js";
import { getSlotForTime, startOfBusinessDayUtc } from "../Utils/slots.js";
import { promoteBackup } from "../Services/lateCompletionService.js";
import { failLegacy } from "../Utils/apiResponse.js";

const DISPATCH_LOCK_MS = 10000;

/* ================= GET MY JOBS (LIVE FEED) ================= */
export const getMyJobs = async (req, res) => {
  try {
    ensureTechnician(req);
    const technicianProfileId = req.user.technicianProfileId;

    // 1. Check if technician is Online
    const techProfile = await TechnicianProfile.findById(technicianProfileId).select("availability.isOnline");
    if (!techProfile?.availability?.isOnline) {
      return res.status(200).json({
        success: true,
        message: "You are currently offline. Please go online to see and accept new jobs.",
        result: []
      });
    }

    // 2. Check for Active Jobs
    // We only block the feed if:
    // a) The technician is currently on a job (on_the_way, reached, in_progress)
    // b) The technician has an instant job in ACCEPTED status (must start travel soon)
    const activeJob = await ServiceBooking.findOne({
      technicianId: technicianProfileId,
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" }
      ]
    }).select("_id status bookingType");

    if (activeJob) {
      const statusMsg = activeJob.status === "ACCEPTED" || activeJob.status === "accepted" 
        ? "Please start travel for your current job" 
        : `You are currently on a job (${activeJob.status})`;

      return res.status(200).json({
        success: true,
        message: `${statusMsg}. Your live feed is temporarily hidden to help you focus on the current task.`,
        result: [],
      });
    }

    // 3. Check Activation Status (KYC, Training, etc.)
    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
      return res.status(200).json({ success: true, message: activation.message, result: [] });
    }

    const jobs = await fetchTechnicianJobsInternal(technicianProfileId);

    // 📑 Instant vs Scheduled feed separation. The client can request
    // `?type=instant` or `?type=schedule`; default returns both for
    // backwards compatibility.
    const requestedType = String(req.query?.type || "").trim().toLowerCase();
    const typeFilteredJobs =
      requestedType === "instant" || requestedType === "schedule"
        ? jobs.filter((job) => {
            const raw = job?.bookingType;
            const normalized = raw === "schedule" ? "schedule" : "instant";
            return normalized === requestedType;
          })
        : jobs;

    // Remove basePrice from jobs for technician view (safety)
    const filteredJobs = typeFilteredJobs.map(job => {
      const jobObj = job.toObject ? job.toObject() : job;
      const { basePrice, ...jobData } = jobObj;
      return {
        ...jobData,
        bookingType: jobData.bookingType === "schedule" ? "schedule" : "instant",
      };
    });

    return res.status(200).json({ 
      success: true, 
      message: filteredJobs.length > 0 ? "Live jobs fetched successfully" : "No new jobs available in your area right now.", 
      result: filteredJobs 
    });
  } catch (err) {
    console.error("getMyJobs Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/* ================= RESPOND TO JOB ================= */
export const respondToJob = async (req, res) => {
  // B-09 two-phase acceptance. Phase A performs all advisory reads outside
  // any transaction (broadcast lookup, expiry, activation, mutex, candidate,
  // version + eligibility pre-checks, feasibility). Phase B then opens a
  // SHORT transaction that re-reads the authoritative rows on a fresh
  // snapshot, re-validates version + eligibility, and performs the
  // conditional claim. Anything revoked/re-broadcast before Phase B commits
  // deterministically loses; only a revocation landing inside the short
  // Phase-B window remains invisible (documented consistency boundary).
  let session = null;
  let dispatchLockAt = null;
  try {
    ensureTechnician(req);
    const { id } = req.params;
    const technicianProfileId = req.user.technicianProfileId;
    const rawStatus =
      req.body?.action ??
      req.body?.status ??
      req.body?.response ??
      req.body?.decision ??
      "";
    const finalStatus = String(rawStatus).trim().toLowerCase();

    const isAccept = ["accepted", "accept", "agree", "yes"].includes(finalStatus);
    const isDecline = ["declined", "decline", "rejected", "reject", "no"].includes(finalStatus);

    if (!isAccept && !isDecline) {
      return res.status(400).json({ success: false, message: "Invalid response status" });
    }

    // Phase-A broadcast lookup (no session — advisory; Phase B re-reads).
    const broadcast = await JobBroadcast.findOne({
      bookingId: id,
      technicianId: technicianProfileId,
      status: { $in: ["sent"] },
    });

    if (!broadcast) {
      return res.status(403).json({ success: false, message: "Job not assigned to you or already closed" });
    }

    // ⏱ Offer must still be unexpired — a re-broadcasted job's old offer is dead.
    if (broadcast.expiresAt && new Date(broadcast.expiresAt).getTime() < Date.now()) {
      // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
      return failLegacy(res, 410, "This job offer has expired. Pull to refresh your job list.", {
        reason: "offer_expired",
        expiresAt: broadcast.expiresAt,
        nextRefreshHintAt: new Date(Math.ceil(Date.now() / (10 * 60 * 1000)) * 10 * 60 * 1000)
      });
    }

    // 📡 Version the technician is claiming — client may pass the DTO's
    // broadcast version; otherwise use the broadcast row's version.
    const requestedVersion =
      Number.isInteger(req.body?.version) && req.body.version > 0
        ? req.body.version
        : broadcast.version || 1;

    // 🛑 Handle DECLINE / REJECT in its own short transaction.
    if (isDecline) {
      await globalThis.__b09OnEligible?.();
      session = await mongoose.startSession();
      session.startTransaction();
      try {
        // Re-read inside the transaction so a re-broadcast/expiry/another
        // winner that landed after Phase A cannot be overwritten by a stale
        // decline. Update is version- and status-guarded.
        const fresh = await JobBroadcast.findOne({
          bookingId: id,
          technicianId: technicianProfileId,
          status: "sent",
        }).session(session);

        if (!fresh) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "This job offer is no longer active. Please refresh.", {
            reason: "offer_closed"
          });
        }
        if (fresh.version !== requestedVersion) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
            reason: "version_mismatch",
            requestedVersion,
            currentVersion: fresh.version
          });
        }
        if (fresh.expiresAt && new Date(fresh.expiresAt).getTime() <= Date.now()) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 410, "This job offer has expired. Pull to refresh your job list.", {
            reason: "offer_expired",
            expiresAt: fresh.expiresAt
          });
        }

        const live = await ServiceBooking.findById(id)
          .session(session)
          .select("status technicianId");
        if (!live || live.technicianId || !["pending", "broadcasted"].includes(live.status)) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "Too late! Booking already taken or closed.", {
            reason: "booking_closed"
          });
        }

        const declined = await JobBroadcast.updateOne(
          { _id: fresh._id, status: "sent", version: fresh.version },
          {
            $set: {
              status: "rejected",
              respondedAt: new Date(),
              purgeAt: auditPurgeAt(),
            },
          },
          { session }
        );
        if (declined.matchedCount === 0) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
            reason: "version_mismatch",
            requestedVersion
          });
        }

        const rejectedOffer = await TechnicianBookingOffer.findOneAndUpdate(
          { bookingId: id, technicianId: technicianProfileId },
          {
            $set: {
              decision: "rejected",
              rejectReason: req.body?.reason || "declined_by_technician",
              respondedAt: new Date(),
            },
          },
          { returnDocument: "after", session }
        );

        if (rejectedOffer) {
          await TechnicianBookingOffer.updateOne(
            { _id: rejectedOffer._id },
            {
              $set: {
                responseLatencyMs: Date.now() - new Date(rejectedOffer.offeredAt).getTime(),
              },
            },
            { session }
          );
        }

        await session.commitTransaction();
      } catch (declineErr) {
        if (session.inTransaction()) await session.abortTransaction();
        throw declineErr;
      } finally {
        session.endSession();
        session = null;
      }

      return res.status(200).json({
        success: true,
        message: "Job declined successfully",
      });
    }

    // 🛡 Activation gate — suspended/unapproved/KYC-incomplete technicians
    // must not accept jobs, even with a lingering "sent" broadcast record.
    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
      return res.status(403).json({
        success: false,
        message: activation.message,
      });
    }

    // 🔒 Per-technician dispatch mutex (self-expiring, cross-process via the
    // profile document) — serializes concurrent accept requests for the SAME
    // technician. Deliberately outside any transaction (self-expiry).
    dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
    const locked = await TechnicianProfile.findOneAndUpdate(
      {
        _id: technicianProfileId,
        $or: [
          { dispatchLockUntil: null },
          { dispatchLockUntil: { $lte: new Date() } },
        ],
      },
      { $set: { dispatchLockUntil: dispatchLockAt } },
      { returnDocument: "after", projection: { _id: 1 } }
    ).lean();

    if (!locked) {
      return res.status(409).json({
        success: false,
        message: "Another request is being processed, please try again.",
      });
    }

    const activeJob = await ServiceBooking.findOne({
      technicianId: technicianProfileId,
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    }).select("_id status bookingType");

    if (activeJob) {
      const statusMsg =
        activeJob.status === "ACCEPTED" || activeJob.status === "accepted"
          ? "start travel for your current job"
          : "complete your current job";

      return res.status(409).json({
        success: false,
        message: `Please ${statusMsg} before accepting a new one.`,
      });
    }

    // ⏱ Candidate booking snapshot (Phase-A advisory read).
    const candidate = await ServiceBooking.findById(id)
      .select("bookingType scheduledAt slotKey slotValue slotLabel slotStartAt slotEndAt location status autoCancelAt activeBroadcastVersion assignmentAttempts serviceId districtId cityZoneId technicianId estimatedDurationMinutes");
    if (!candidate) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const observedActiveBroadcastVersion = Number.isFinite(candidate.activeBroadcastVersion)
      ? candidate.activeBroadcastVersion
      : 0;

    // Late-completion backup offer: the booking still has the original
    // technician assigned, so the normal unassigned claim cannot apply.
    const backupSlot = candidate.technicianId
      ? await TechnicianSlot.findOne({
          bookingId: id,
          technicianId: technicianProfileId,
          role: "backup",
          active: true,
        }).lean()
      : null;
    const isBackupAccept = Boolean(backupSlot);

    // 🎯 VERSION VALIDATION (advisory) — reject stale broadcast versions.
    // The authoritative version gate runs inside the Phase-B transaction.
    if (broadcast.version && requestedVersion !== broadcast.version) {
      // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
      return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
        reason: "version_mismatch",
        requestedVersion,
        currentVersion: broadcast.version
      });
    }

    // 🎯 ELIGIBILITY PRE-CHECK (advisory) — the authoritative re-check runs
    // inside the Phase-B transaction on a fresh snapshot.
    const eligibility = await checkTechnicianEligibility({
      technician: technicianProfileId,
      booking: isBackupAccept
        ? { ...(candidate.toObject ? candidate.toObject() : candidate), technicianId: null }
        : candidate,
    });

    if (!eligibility.eligible) {
      // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
      return failLegacy(res, 403, "You are no longer eligible to accept this job.", {
        reasons: eligibility.reasons,
        details: eligibility.details
      });
    }

    // ⏱ The claim must reference an active unassigned booking (advisory —
    // re-verified on live state inside Phase B).
    if (!isBackupAccept && (candidate.technicianId || !["pending", "broadcasted"].includes(candidate.status))) {
      return res.status(409).json({
        success: false,
        message: "Too late! Booking already taken or closed.",
      });
    }

    // ⏱ Accept-time feasibility re-check — the offer-time snapshot is stale
    // by the time the tech taps accept (queue/location may have changed).
    //   instant candidate + pending scheduled appointment → travel chain check
    //   schedule candidate                        → window overlap check
    const [techQueueMap, techProfileForCheck] = await Promise.all([
      loadCommittedQueues([technicianProfileId]),
      TechnicianProfile.findById(technicianProfileId).select("location serviceBaseLocation notificationPreferences"),
    ]);
    const techQueue = techQueueMap.get(String(technicianProfileId));

    if (candidate.bookingType === "schedule") {
      const candidateSlot = candidate.slotKey
        ? { slotKey: candidate.slotKey }
        : getSlotForTime(candidate.scheduledAt);
      if (!candidateSlot?.slotKey) {
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This scheduled booking has no valid slot. Please refresh and try again.", {
          reason: "slot_missing"
        });
      }
      const activeSlotConflict = (techQueue?.slots || []).find(
        (slot) =>
          String(slot.slotKey) === String(candidateSlot.slotKey) &&
          (!backupSlot || String(slot._id) !== String(backupSlot._id))
      );
      if (activeSlotConflict) {
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "You already have a scheduled job in this slot.", {
          reason: "slot_conflict"
        });
      }

      const targetDay = candidate.scheduledAt ? new Date(candidate.scheduledAt) : new Date();
      const dayStart = startOfBusinessDayUtc(targetDay);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      const scheduledToday = await TechnicianSlot.countDocuments({
        technicianId: technicianProfileId,
        active: true,
        slotStartAt: { $gte: dayStart, $lt: dayEnd },
        ...(backupSlot ? { _id: { $ne: backupSlot._id } } : {}),
      });
      const maxDaily =
        techProfileForCheck?.notificationPreferences?.maxScheduledJobsPerDay ?? 3;
      if (scheduledToday >= maxDaily) {
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, `You have reached your daily scheduled job limit (${maxDaily}).`, {
          reason: "daily_scheduled_cap"
        });
      }

      // Schedule-vs-schedule: shared travel-chain check against every accepted
      // appointment (duration-aware, uses service base location when present).
      const existingSchedules = (techQueue?.schedules || []).filter(
        (s) => String(s._id) !== String(id)
      );
      const techLocation = getTechnicianOrigin(techProfileForCheck, "schedule")?.location || null;

      if (existingSchedules.length > 0 || techLocation) {
        const feasibility = scheduleChainFeasible({
          technicianLocation: techLocation,
          candidateJob: candidate,
          committedQueue: existingSchedules,
          activeJob: techQueue?.activeJob || null,
        });
        if (!feasibility.feasible) {
          return res.status(409).json({
            success: false,
            message: feasibility.reason === "schedule_travel_conflict"
              ? "This time slot conflicts with an appointment you already accepted."
              : "This time slot cannot be reached in time.",
            result: {
              projectedArrival: feasibility.projectedArrival,
              slackMinutes: feasibility.slackMinutes,
              reason: feasibility.reason,
            },
          });
        }
      }
    } else {
      // Instant jobs are immediate and cannot overlap. Another instant job
      // could have been accepted between broadcast and accept; reject the
      // second claim rather than double-booking the technician.
      const allInstantJobs = techQueue?.instantJobs || [];
      if (allInstantJobs.length > 0) {
        return res.status(409).json({
          success: false,
          message: "You already have an active instant job. Finish it before accepting another.",
          result: {
            activeInstantJobIds: allInstantJobs.map((job) => String(job._id)),
          },
        });
      }

      const feasibility = evaluateJobFeasibility({
        techLocation: techProfileForCheck?.location || null,
        candidateJob: candidate,
        queue: techQueue,
      });
      if (!feasibility.feasible) {
        return res.status(409).json({
          success: false,
          message: "This job would make you late for your scheduled appointment.",
          result: {
            projectedArrival: feasibility.projectedArrival,
            slackMinutes: feasibility.slackMinutes,
          },
        });
      }
    }

    // B-09 deterministic test hook (inert in production): runs after the
    // advisory checks and BEFORE the claim transaction opens, so tests can
    // commit a revocation/re-broadcast mid-flight on a fresh snapshot.
    await globalThis.__b09OnEligible?.();

    // ================= PHASE B — CLAIM TRANSACTION (fresh snapshot) ======
    // Re-reads the authoritative rows, re-validates version + eligibility,
    // then performs the conditional claim. A concurrent winner, re-broadcast,
    // or revocation committed before this point deterministically loses.
    session = await mongoose.startSession();
    session.startTransaction();
    let booking = null;
    let otherTechIds = [];
    try {
      const fresh = await JobBroadcast.findOne({
        bookingId: id,
        technicianId: technicianProfileId,
        status: "sent",
      }).session(session);

      if (!fresh || (broadcast.version && fresh.version !== requestedVersion)) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
          reason: "version_mismatch",
          requestedVersion,
          currentVersion: fresh?.version ?? broadcast.version
        });
      }

      const live = await ServiceBooking.findById(id)
        .session(session)
        .select("bookingType scheduledAt slotKey slotValue slotLabel slotStartAt slotEndAt location status autoCancelAt activeBroadcastVersion assignmentAttempts serviceId districtId cityZoneId technicianId estimatedDurationMinutes");
      if (!live) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, message: "Booking not found" });
      }
      if (isBackupAccept) {
        const backupLive = await TechnicianSlot.findOne({
          _id: backupSlot._id,
          bookingId: id,
          technicianId: technicianProfileId,
          role: "backup",
          active: true,
        }).session(session).lean();
        if (
          !backupLive ||
          !live.technicianId ||
          !["accepted", "on_the_way", "reached", "in_progress"].includes(live.status)
        ) {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "This backup offer is no longer available.", {
            reason: "backup_offer_expired"
          });
        }
      } else if (live.technicianId || !["pending", "broadcasted"].includes(live.status)) {
        await session.abortTransaction();
        return res.status(409).json({
          success: false,
          message: "Too late! Booking already taken or closed.",
        });
      }
      // The booking's broadcast generation must be the one observed during
      // Phase A. A re-broadcast committed after the advisory read invalidates
      // this offer even if the per-technician broadcast row version matched.
      const liveActiveBroadcastVersion = Number.isFinite(live.activeBroadcastVersion)
        ? live.activeBroadcastVersion
        : 0;
      if (liveActiveBroadcastVersion !== observedActiveBroadcastVersion) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
          reason: "version_mismatch",
          requestedVersion,
          currentVersion: fresh.version
        });
      }
      // H19: a booking past its auto-cancel deadline is expired even if the
      // sweeper has not flipped it yet — never revive it via a late accept.
      // (The expiry cron owns the terminal transition; the claim only refuses.)
      if (live.autoCancelAt && new Date(live.autoCancelAt).getTime() <= Date.now()) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "Too late! This booking has expired.", {
          reason: "booking_expired"
        });
      }
      // H19: an offer past its own expiry is dead even if its status row has
      // not been swept yet — fail before any state changes.
      if (fresh.expiresAt && new Date(fresh.expiresAt).getTime() <= Date.now()) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This job offer has expired. Please refresh and try again.", {
          reason: "offer_expired"
        });
      }

      const recheck = await checkTechnicianEligibility({
        technician: technicianProfileId,
        booking: isBackupAccept
          ? { ...(live.toObject ? live.toObject() : live), technicianId: null }
          : live,
      });
      if (!recheck.eligible) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 403, "You are no longer eligible to accept this job.", {
          reasons: recheck.reasons,
          details: recheck.details
        });
      }

      // Fetch technician profile and user data for snapshot
      const technicianProfile = await TechnicianProfile.findById(technicianProfileId)
        .session(session)
        .select("userId location");

      if (!technicianProfile) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, message: "Technician profile not found" });
      }

      const technicianUser = await User.findById(technicianProfile.userId)
        .session(session)
        .select("fname lname mobileNumber");

      if (!technicianUser) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, message: "Technician user not found" });
      }

      const technicianSnapshot = {
        name: `${technicianUser.fname || ""} ${technicianUser.lname || ""}`.trim() || "Unknown",
        mobile: technicianUser.mobileNumber || "",
        deleted: false,
      };

      // Version-guarded broadcast flip FIRST: a re-broadcast that committed
      // after the Phase-A read misses this filter and loses deterministically.
      const flip = await JobBroadcast.updateOne(
        { bookingId: id, technicianId: technicianProfileId, status: "sent", version: fresh.version },
        {
          $set: {
            status: "accepted",
            respondedAt: new Date(),
            purgeAt: auditPurgeAt(),
          },
        },
        { session }
      );
      if (flip.matchedCount === 0) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This job offer has been updated. Please refresh and try again.", {
          reason: "version_mismatch",
          requestedVersion,
          currentVersion: fresh.version
        });
      }

      const liveAttemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;

    let slotHoldForConfirm = null;
    if (isBackupAccept) {
      await promoteBackup({
        booking: live,
        backupTechnicianId: technicianProfileId,
        technicianSnapshot,
        session,
      });
      booking = await ServiceBooking.findById(id)
        .session(session)
        .populate("customerId")
        .populate({ path: "serviceId", populate: { path: "categoryId" } });
    } else {
    // 🎯 ATOMIC CLAIM — the broadcast flip above already pinned the offered
    // version; this claim pins the unassigned booking. A miss means a
    // concurrent winner: conflict, no partial state changes (all in-txn).
    const acceptUpdate = {
      technicianId: technicianProfileId,
      status: "accepted",
      assignmentStatus: "assigned",
      assignedAt: new Date(),
      technicianSnapshot,
      completionPinnedAt: null,
      completionOtpRequestedAt: null,
      $push: {
        assignmentAttempts: {
          technicianId: technicianProfileId,
          attemptNumber: (liveAttemptCount || 0) + 1,
          status: "assigned",
          acceptedAt: new Date(),
          feasibilitySnapshot: null,
        },
      },
      $inc: { version: 1 },
    };

    if (live.bookingType === "instant") {
      // Instant: technician must click On The Way within 30 minutes.
      acceptUpdate.autoCancelAt = new Date(Date.now() + 30 * 60 * 1000);
    } else {
      // Scheduled: normalize legacy rows onto a modern slot and reserve it.
      const slot = live.slotKey
        ? {
            slotKey: live.slotKey,
            slotValue: live.slotValue,
            slotLabel: live.slotLabel,
            slotStartAt: live.slotStartAt,
            slotEndAt: live.slotEndAt,
          }
        : getSlotForTime(live.scheduledAt);
      if (!slot?.slotKey) {
        await session.abortTransaction();
        // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
        return failLegacy(res, 409, "This scheduled booking has no valid slot. Please refresh and try again.", {
          reason: "slot_missing"
        });
      }
      acceptUpdate.slotKey = slot.slotKey;
      acceptUpdate.slotValue = slot.slotValue || null;
      acceptUpdate.slotLabel = slot.slotLabel || null;
      acceptUpdate.slotStartAt = slot.slotStartAt || null;
      acceptUpdate.slotEndAt = slot.slotEndAt || null;
      acceptUpdate.customerStatusLabel = null;
      acceptUpdate.dispatchEligibleAt = null;
      // Scheduled booking accepted by technician: clear unassigned autoCancel deadline
      acceptUpdate.autoCancelAt = null;
    }

    const claimFilter = {
      _id: id,
      status: { $in: ["pending", "broadcasted"] },
      technicianId: null,
      activeBroadcastVersion: observedActiveBroadcastVersion,
      ...bookingDeadlineFilter(),
    };
    booking = await ServiceBooking.findOneAndUpdate(
      claimFilter,
      acceptUpdate,
      { returnDocument: "after", session }
    ).populate("customerId").populate({
      path: "serviceId",
      populate: { path: "categoryId" }
    });

    if (!booking) {
      await session.abortTransaction();
      return res.status(409).json({ success: false, message: "Too late! Booking already taken" });
    }

    if (live.bookingType === "schedule") {
      try {
        const confirmed = await confirmScheduledSlot({
          bookingId: id,
          technicianId: technicianProfileId,
          session,
          adjustCapacity: false,
        });
        slotHoldForConfirm = confirmed.hold;
      } catch (slotError) {
        if (slotError.code === "SLOT_HOLD_MISSING") {
          // Legacy booking created before the hold model: reserve the slot
          // directly; the unique index still enforces one job per slot.
          try {
            await TechnicianSlot.create(
              [
                {
                  technicianId: technicianProfileId,
                  bookingId: id,
                  slotKey: live.slotKey || getSlotForTime(live.scheduledAt)?.slotKey,
                  slotStartAt: live.slotStartAt || getSlotForTime(live.scheduledAt)?.slotStartAt,
                  slotEndAt: live.slotEndAt || getSlotForTime(live.scheduledAt)?.slotEndAt,
                  role: "primary",
                  active: true,
                  source: "booking",
                },
              ],
              { session }
            );
          } catch (legacySlotError) {
            if (legacySlotError?.code === 11000) {
              await session.abortTransaction();
              // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
              return failLegacy(res, 409, "You already have a scheduled job in this slot.", {
                reason: "slot_conflict"
              });
            }
            throw legacySlotError;
          }
        } else if (slotError.code === "SLOT_BUSY") {
          await session.abortTransaction();
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "You already have a scheduled job in this slot.", {
            reason: "slot_conflict"
          });
        } else {
          throw slotError;
        }
      }
    }
    }

    const otherBroadcasts = await JobBroadcast.find({
      bookingId: id,
      technicianId: { $ne: technicianProfileId },
      status: "sent"
    }).session(session).select("technicianId");
    otherTechIds = otherBroadcasts.map(b => b.technicianId.toString());

    await JobBroadcast.updateMany(
      { bookingId: id, technicianId: { $ne: technicianProfileId } },
      { $set: { status: "expired", respondedAt: new Date(), purgeAt: offerPurgeAt() } },
      { session }
    );

    // 🤝 Offer audit — accepted for this tech, superseded for everyone else (INSIDE transaction)
    const acceptedOffer = await TechnicianBookingOffer.findOneAndUpdate(
      { bookingId: id, technicianId: technicianProfileId },
      { $set: { decision: "accepted", respondedAt: new Date() } },
      { returnDocument: "after", session }
    );
    if (acceptedOffer) {
      await TechnicianBookingOffer.updateOne(
        { _id: acceptedOffer._id },
        {
          $set: {
            responseLatencyMs: Date.now() - new Date(acceptedOffer.offeredAt).getTime(),
          },
        },
        { session }
      );
    }
    await TechnicianBookingOffer.updateMany(
      { bookingId: id, technicianId: { $ne: technicianProfileId }, decision: "offered" },
      { $set: { decision: "superseded" } },
      { session }
    );

    await session.commitTransaction();

    if (slotHoldForConfirm?.capacityKeys?.length) {
      await confirmSlotCapacity(slotHoldForConfirm.capacityKeys);
    }
    } catch (claimErr) {
      // B-09: a write/commit conflict here means a concurrent winner,
      // re-broadcast, or revocation-touching commit landed first. All writes
      // were in-transaction, so the abort leaves no partial state; surface a
      // retryable 409 (client retries the whole accept) instead of a 500.
      try {
        if (session.inTransaction()) await session.abortTransaction();
      } catch {
        /* already aborted */
      }
      const labels = claimErr?.errorLabels || [];
      const msg = String(claimErr?.message || "");
      const retryable =
        labels.includes("TransientTransactionError") ||
        labels.includes("UnknownTransactionCommitResult") ||
        claimErr?.code === 112 ||
        /WriteConflict|WriteConcern|wtimeout|transaction/i.test(msg);
      console.error("respondToJob claim error:", msg);
      // H19: a conflict raced with the expiry sweeper terminal transition —
      // classify by re-reading the authoritative booking before the generic
      // conflict label, or a past-autoCancel booking reports claim_conflict
      // instead of booking_expired (contract test + client refresh hint).
      if (retryable) {
        let expiredNow = false;
        try {
          const post = await ServiceBooking.findById(id)
            .select("autoCancelAt status")
            .lean();
          expiredNow =
            !!post?.autoCancelAt &&
            new Date(post.autoCancelAt).getTime() <= Date.now() &&
            (!post.status || ["pending", "broadcasted"].includes(post.status));
        } catch {
          /* classification is best-effort */
        }
        if (expiredNow) {
          // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
          return failLegacy(res, 409, "Too late! This booking has expired.", {
            reason: "booking_expired"
          });
        }
      }
      // TODO(api-contract): remove legacy top-level error context mirror after clients migrate.
      return failLegacy(
        res,
        retryable ? 409 : 500,
        retryable ? "Too late! Booking already taken or updated. Please retry." : "Failed to accept job",
        retryable ? { reason: "claim_conflict" } : {}
      );
    }

    if (isBackupAccept && booking.originalTechnicianId) {
      await notifyTechnicianWithFallback(
        req.io,
        booking.originalTechnicianId,
        {
          event: "booking:backup_replaced",
          data: {
            bookingId: booking._id,
            message: "A backup technician has taken over your late-running job.",
          },
          pushTitle: "Job reassigned",
          pushBody: "A backup technician has taken over your late-running scheduled job.",
        },
        false
      ).catch(() => {});
      emitJobsChanged(req.io, booking.originalTechnicianId);
    }

    if (req.io) {
      if (booking.customerId) {
        notifyCustomerJobAccepted(req.io, booking.customerId._id, {
          bookingId: booking._id,
          technicianId: technicianProfileId,
          status: "accepted"
        });
      }
      if (otherTechIds.length > 0) notifyJobTaken(req.io, otherTechIds, booking._id);

      // Invalidate other technicians' job feed cursor (Fix #5):
      // their lastJobsChangeAt must now exceed our get_jobs cursor so the
      // requesting tech stops seeing this job. The NEW accepted tech's cursor
      // is not bumped — they instead move to the accepted phase queue.
      if (otherTechIds.length > 0) {
        await TechnicianProfile.updateMany(
          { _id: { $in: otherTechIds } },
          { $set: { lastJobsChangeAt: new Date() } }
        );
        // 🛰 Push: other techs' feed changed (anti-polling fix)
        otherTechIds.forEach((techId) => emitJobsChanged(req.io, techId));
      }
    }

    // Remove baseAmount and include technicianAmount from service
    const bookingData = booking.toObject ? booking.toObject() : booking;
    const { baseAmount, ...bookingWithoutBaseAmount } = bookingData;
    bookingWithoutBaseAmount.technicianAmount = bookingData.serviceId?.technicianAmount || bookingData.technicianAmount || 0;

    return res.status(200).json({ success: true, message: "Job accepted successfully", result: bookingWithoutBaseAmount });
  } catch (err) {
    try {
      if (session && session.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    console.error("respondToJob Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  } finally {
    // 🔓 Release the dispatch mutex (only if we still own it — a queued
    // request may have already re-acquired the lock).
    if (dispatchLockAt) {
      TechnicianProfile.updateOne(
        { _id: req.user?.technicianProfileId, dispatchLockUntil: dispatchLockAt },
        { $set: { dispatchLockUntil: new Date() } }
      ).catch(() => {});
    }
    try {
      session?.endSession();
    } catch {
      /* already ended */
    }
  }
};
