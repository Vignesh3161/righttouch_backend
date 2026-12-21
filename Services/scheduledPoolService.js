import mongoose from "mongoose";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import DispatchOutbox from "../Schemas/DispatchOutbox.js";
import Service from "../Schemas/Service.js";
import User from "../Schemas/User.js";
import { writeAuditLog } from "../Utils/audit.js";
import {
  emitJobsChanged,
  notifyCustomerJobAccepted,
  notifyJobTaken,
} from "../Utils/sendNotification.js";
import { notify } from "./notificationService.js";
import { getSlotForTime, startOfBusinessDayUtc } from "../Utils/slots.js";
import { buildTechnicianMoneyFields } from "../Utils/jobPayload.js";
import {
  getScheduledPoolConfig,
  getScheduledOverdueCustomerNotifyMinutes,
  isScheduledPoolClaimable,
  isScheduledPoolBooking,
} from "../Utils/scheduledPoolConfig.js";
import {
  checkTechnicianEligibility,
  getAllowedDistrictIds,
  getAllowedZoneIds,
  getTechnicianOrigin,
} from "./technicianEligibilityService.js";
import { evaluateJobFeasibility, loadCommittedQueues, matchAndBroadcastBooking } from "../Utils/technicianMatching.js";
import { computeBookingSlaState, buildSlaMongoClauses } from "../Utils/bookingSla.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS, SOCKET_ROOMS } from "../Utils/socketConstants.js";
import { getIo } from "../Utils/ioAccess.js";
import {
  confirmScheduledSlot,
  confirmSlotCapacity,
  releaseScheduledSlot,
} from "./slotCapacityService.js";
import { resolveServiceAvailability } from "./serviceAvailabilityService.js";
import { expireUnassignedBooking } from "../Utils/bookingExpiry.js";

const DISPATCH_LOCK_MS = 10000;

const httpError = (statusCode, message, code = undefined) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
};

const technicianServiceIds = (technician) =>
  (technician?.skills || [])
    .map((skill) => skill?.serviceId?._id || skill?.serviceId)
    .filter(Boolean);

const poolListFilter = (now) => ({
  bookingType: "schedule",
  status: { $in: ["pending", "broadcasted"] },
  technicianId: null,
  scheduledAt: { $gt: now },
  "scheduledPool.enabled": true,
  "scheduledPool.overdueAt": null,
  "scheduledPool.adminReviewStatus": "none",
});

const ELIGIBILITY_CHUNK_SIZE = 25;

const bookingServiceAvailabilityKey = (booking) => {
  const serviceId = booking?.serviceId?._id || booking?.serviceId;
  const districtId = booking?.districtId?._id || booking?.districtId;
  if (!serviceId || !districtId) return null;
  const cityZoneId = booking?.cityZoneId?._id || booking?.cityZoneId;
  return {
    serviceId: String(serviceId),
    districtId: String(districtId),
    cityZoneId: cityZoneId ? String(cityZoneId) : null,
  };
};

const resolveBookingsServiceAvailability = async (bookings) => {
  const byKey = new Map();
  return Promise.all(
    bookings.map((booking) => {
      const key = bookingServiceAvailabilityKey(booking);
      if (!key) return null;
      const cacheKey = `${key.serviceId}|${key.districtId}|${key.cityZoneId || ""}`;
      if (!byKey.has(cacheKey)) {
        byKey.set(cacheKey, resolveServiceAvailability(key));
      }
      return byKey.get(cacheKey);
    })
  );
};

const mapEligibilityInChunks = async (items, evaluate) => {
  const results = [];
  for (let start = 0; start < items.length; start += ELIGIBILITY_CHUNK_SIZE) {
    const chunk = items.slice(start, start + ELIGIBILITY_CHUNK_SIZE);
    results.push(...(await Promise.all(chunk.map(evaluate))));
  }
  return results;
};

const publicPoolJob = (booking, eligibility, now) => {
  const service = booking.serviceId || {};
  const distanceMeters = eligibility?.details?.distanceMeters;
  return {
    bookingId: booking._id,
    serviceId: service._id || booking.serviceId,
    serviceName: service.serviceName || "Service",
    description: service.description || null,
    durationMinutes: booking.estimatedDurationMinutes || service.durationMinutes || 60,
    quantity: Math.max(1, Math.floor(Number(booking.quantity) || 1)),
    scheduledAt: booking.scheduledAt,
    scheduledDateLocal: booking.scheduledDateLocal || null,
    scheduledTimeLocal: booking.scheduledTimeLocal || null,
    slotKey: booking.slotKey || null,
    slotValue: booking.slotValue || null,
    slotLabel: booking.slotLabel || null,
    slotStartAt: booking.slotStartAt || null,
    slotEndAt: booking.slotEndAt || null,
    serviceArea: booking.addressSnapshot?.locality || booking.addressSnapshot?.city || null,
    distanceMeters: distanceMeters != null ? Math.round(distanceMeters) : null,
    distanceKm: distanceMeters != null ? Number((distanceMeters / 1000).toFixed(1)) : null,
    ...buildTechnicianMoneyFields(booking),
    escalationAt: booking.scheduledPool?.escalationAt || null,
    isEscalated: booking.scheduledPool?.adminReviewStatus === "open",
    claimable: isScheduledPoolClaimable(booking, now),
  };
};

/**
 * Technician-facing single job details. Privacy-safe: omits customer mobile,
 * customer name, and exact address coordinates until a claim is successful.
 */
export const getScheduledPoolJobDetails = async ({
  bookingId,
  technicianProfileId,
  now = new Date(),
}) => {
  const candidate = await ServiceBooking.findById(bookingId)
    .populate({ path: "serviceId", select: "serviceName durationMinutes technicianAmount description" })
    .lean();
  if (!candidate) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  assertPoolClaimWindow(candidate, now);

  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("location locationUpdatedAt serviceBaseLocation availability skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds workStatus profileComplete trainingCompleted")
    .lean();
  if (!technician) throw httpError(404, "Technician profile not found", "TECHNICIAN_NOT_FOUND");

  const [kyc, eligibility] = await Promise.all([
    TechnicianKyc.findOne({ technicianId: technicianProfileId })
      .select("verificationStatus bankVerified bankVerificationStatus kycVerified")
      .lean(),
    checkTechnicianEligibility({
      technician,
      booking: candidate,
      mode: "FETCH",
    }),
  ]);

  if (!eligibility.eligible) {
    throw httpError(403, "You are not eligible to view this job.", "NOT_ELIGIBLE");
  }

  return publicPoolJob(candidate, eligibility, now);
};

/**
 * Technician records a decline for a pooled job. Leaves the job in the pool
 * for other technicians; records the decline in offer/audit history.
 */
export const declineScheduledPoolJob = async ({
  bookingId,
  technicianProfileId,
  reason = "declined_by_technician",
  now = new Date(),
}) => {
  const booking = await ServiceBooking.findById(bookingId)
    .select("bookingType status scheduledPool")
    .lean();
  if (!booking) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (!isScheduledPoolBooking(booking)) {
    throw httpError(409, "This booking is not in the scheduled job pool.", "NOT_POOL_BOOKING");
  }

  await TechnicianBookingOffer.findOneAndUpdate(
    { bookingId, technicianId: technicianProfileId },
    {
      $set: {
        decision: "declined",
        rejectReason: String(reason || "declined_by_technician"),
        respondedAt: now,
      },
      $setOnInsert: {
        offeredAt: now,
        channel: "broadcast",
      },
    },
    { upsert: true, returnDocument: "after" }
  );

  return { success: true, message: "Job declined" };
};

/**
 * Technician-facing pool list. Deliberately excludes customer identity and the
 * exact address; those are only revealed after a successful claim.
 */
export const listScheduledPoolJobs = async ({ technicianProfileId, now = new Date() }) => {
  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("location locationUpdatedAt serviceBaseLocation availability skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds notificationPreferences workStatus profileComplete trainingCompleted")
    .lean();
  if (!technician) return [];

  const serviceIds = technicianServiceIds(technician);
  if (serviceIds.length === 0) return [];

  const query = poolListFilter(now);
  query.serviceId = { $in: serviceIds };

  const declinedBookingIds = await TechnicianBookingOffer.find({
    technicianId: technicianProfileId,
    decision: "declined",
  }).distinct("bookingId");
  if (declinedBookingIds.length > 0) {
    query._id = { $nin: declinedBookingIds };
  }

  const allowedZones = getAllowedZoneIds(technician);
  const allowedDistricts = getAllowedDistrictIds(technician);
  if (allowedZones.length > 0) {
    query.cityZoneId = { $in: allowedZones };
  } else if (allowedDistricts.length > 0) {
    query.districtId = { $in: allowedDistricts };
  } else {
    return [];
  }

  const [kyc, bookings] = await Promise.all([
    TechnicianKyc.findOne({ technicianId: technicianProfileId })
      .select("verificationStatus bankVerified bankVerificationStatus kycVerified")
      .lean(),
    ServiceBooking.find(query)
      .populate({ path: "serviceId", select: "serviceName durationMinutes technicianAmount" })
      .sort({ scheduledAt: 1 })
      .limit(100)
      .lean(),
  ]);

  const serviceAvailabilityList = await resolveBookingsServiceAvailability(bookings);
  const jobs = [];
  const maxJobs = 50;

  for (let start = 0; start < bookings.length; start += ELIGIBILITY_CHUNK_SIZE) {
    const chunk = bookings.slice(start, start + ELIGIBILITY_CHUNK_SIZE);
    const eligibilityList = await Promise.all(
      chunk.map((booking, offset) => {
        const serviceAvailability = serviceAvailabilityList[start + offset];
        return checkTechnicianEligibility({
          technician,
          booking,
          mode: "FETCH",
          context: {
            technicianKyc: kyc,
            ...(serviceAvailability ? { serviceAvailability } : {}),
          },
        });
      })
    );

    for (let offset = 0; offset < chunk.length; offset += 1) {
      const eligibility = eligibilityList[offset];
      if (eligibility.eligible) {
        jobs.push(publicPoolJob(chunk[offset], eligibility, now));
      }
    }
    if (jobs.length >= maxJobs) break;
  }
  return jobs.slice(0, maxJobs);
};

const assertPoolClaimWindow = (booking, now) => {
  if (!isScheduledPoolBooking(booking)) {
    throw httpError(409, "This booking is not in the scheduled job pool.", "NOT_POOL_BOOKING");
  }
  if (booking.technicianId || !["pending", "broadcasted"].includes(booking.status)) {
    throw httpError(409, "This scheduled job has already been claimed.", "POOL_ALREADY_CLAIMED");
  }
  if (booking.scheduledPool?.adminReviewStatus === "closed") {
    throw httpError(409, "This scheduled job is no longer available.", "POOL_CLOSED");
  }
  if (booking.scheduledPool?.adminReviewStatus === "open") {
    throw httpError(409, "This scheduled job is currently under admin review.", "POOL_UNDER_REVIEW");
  }
  if (!isScheduledPoolClaimable(booking, now)) {
    throw httpError(409, "This scheduled job is no longer available.", "POOL_NOT_CLAIMABLE");
  }
};

const ensureQueueFeasible = ({ candidate, queue, technician }) => {
  const candidateSlot = candidate.slotKey
    ? { slotKey: candidate.slotKey }
    : getSlotForTime(candidate.scheduledAt);
  if (!candidateSlot?.slotKey) {
    throw httpError(409, "This scheduled booking has no valid slot. Please refresh and try again.", "SLOT_MISSING");
  }

  const techLocation = getTechnicianOrigin(technician, "schedule")?.location || null;
  const feasibility = evaluateJobFeasibility({
    techLocation,
    candidateJob: candidate,
    queue,
  });
  if (!feasibility.feasible) {
    const message = feasibility.reason === "slot_conflict"
      ? "You already have a scheduled job in this slot."
      : "This time slot conflicts with an appointment you already accepted.";
    throw httpError(409, message, feasibility.reason || "SLOT_CONFLICT");
  }

  const dayStart = startOfBusinessDayUtc(new Date(candidate.scheduledAt));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const scheduledToday = (queue?.slots || []).filter((slot) => {
    const start = new Date(slot.slotStartAt).getTime();
    return start >= dayStart.getTime() && start < dayEnd.getTime();
  }).length;
  const maxDaily = technician?.notificationPreferences?.maxScheduledJobsPerDay ?? 3;
  if (scheduledToday >= maxDaily) {
    throw httpError(
      409,
      `You have reached your daily scheduled job limit (${maxDaily}).`,
      "DAILY_SCHEDULED_CAP"
    );
  }
};

const assertNoActiveImmediateJob = async (technicianProfileId) => {
  const activeJob = await ServiceBooking.findOne({
    technicianId: technicianProfileId,
    $or: [
      { status: { $in: ["on_the_way", "reached", "in_progress"] } },
      { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
    ],
  }).select("_id status bookingType");
  if (activeJob) {
    throw httpError(
      409,
      activeJob.status === "ACCEPTED" || activeJob.status === "accepted"
        ? "Please start travel for your current job before accepting a new one."
        : "Please complete your current job before accepting a new one.",
      "ACTIVE_JOB"
    );
  }
};

const createDirectSlotForLegacyHold = async ({
  booking,
  technicianId,
  slot,
  session,
}) => {
  await TechnicianSlot.create(
    [
      {
        technicianId,
        bookingId: booking._id,
        slotKey: slot.slotKey,
        slotStartAt: slot.slotStartAt,
        slotEndAt: slot.slotEndAt,
        role: "primary",
        active: true,
        source: "booking",
      },
    ],
    { session }
  );
};

/**
 * Atomic technician claim for a pooled scheduled booking. The per-technician
 * dispatch mutex serializes the same technician's concurrent claims; the
 * TechnicianSlot unique index is the final cross-booking guard.
 */
export const claimScheduledPoolBooking = async ({
  bookingId,
  technicianProfileId,
  io = null,
  now = new Date(),
}) => {
  const candidate = await ServiceBooking.findById(bookingId)
    .select("bookingType scheduledAt slotKey slotValue slotLabel slotStartAt slotEndAt location status autoCancelAt assignmentAttempts serviceId districtId cityZoneId technicianId estimatedDurationMinutes scheduledPool")
    .lean();
  if (!candidate) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  assertPoolClaimWindow(candidate, now);
  // Allowed during a current job: ensureQueueFeasible below rejects the claim
  // when that job would make the technician late.

  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("userId location locationUpdatedAt serviceBaseLocation availability notificationPreferences skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds workStatus profileComplete trainingCompleted")
    .lean();
  if (!technician) throw httpError(404, "Technician profile not found", "TECHNICIAN_NOT_FOUND");

  const [queueMap, eligibility] = await Promise.all([
    loadCommittedQueues([technicianProfileId]),
    checkTechnicianEligibility({ technician, booking: candidate, mode: "ACCEPT" }),
  ]);
  if (!eligibility.eligible) {
    throw httpError(403, "You are no longer eligible to claim this job.", "NOT_ELIGIBLE");
  }
  ensureQueueFeasible({
    candidate,
    queue: queueMap.get(String(technicianProfileId)),
    technician,
  });

  const dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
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
    throw httpError(409, "Another request is being processed, please try again.", "DISPATCH_LOCKED");
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const live = await ServiceBooking.findById(bookingId)
      .session(session)
      .select("bookingType scheduledAt slotKey slotValue slotLabel slotStartAt slotEndAt location status autoCancelAt assignmentAttempts serviceId districtId cityZoneId technicianId estimatedDurationMinutes scheduledPool");
    if (!live) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
    assertPoolClaimWindow(live, now);

    const liveEligibility = await checkTechnicianEligibility({
      technician,
      booking: live,
      mode: "ACCEPT",
    });
    if (!liveEligibility.eligible) {
      throw httpError(403, "You are no longer eligible to claim this job.", "NOT_ELIGIBLE");
    }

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
      throw httpError(409, "This scheduled booking has no valid slot. Please refresh and try again.", "SLOT_MISSING");
    }

    const user = await User.findById(technician.userId)
      .session(session)
      .select("fname lname mobileNumber");
    if (!user) throw httpError(404, "Technician user not found", "TECHNICIAN_USER_NOT_FOUND");

    const technicianSnapshot = {
      name: `${user.fname || ""} ${user.lname || ""}`.trim() || "Unknown",
      mobile: user.mobileNumber || "",
      deleted: false,
    };
    const attemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;

    const booking = await ServiceBooking.findOneAndUpdate(
      {
        _id: bookingId,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
        scheduledAt: { $gt: now },
        "scheduledPool.enabled": true,
        "scheduledPool.overdueAt": null,
        "scheduledPool.adminReviewStatus": "none",
      },
      {
        $set: {
          technicianId: technicianProfileId,
          status: "accepted",
          assignmentStatus: "assigned",
          assignedAt: now,
          technicianSnapshot,
          slotKey: slot.slotKey,
          slotValue: slot.slotValue || null,
          slotLabel: slot.slotLabel || null,
          slotStartAt: slot.slotStartAt || null,
          slotEndAt: slot.slotEndAt || null,
          customerStatusLabel: null,
          dispatchEligibleAt: null,
          autoCancelAt: null,
          broadcastedAt: null,
          "scheduledPool.claimedAt": now,
          "scheduledPool.claimedBy": technicianProfileId,
          "scheduledPool.claimedVia": "technician",
          "scheduledPool.adminReviewStatus": "closed",
          "scheduledPool.overdueAt": null,
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
        },
        $inc: { version: 1 },
        $push: {
          assignmentAttempts: {
            technicianId: technicianProfileId,
            attemptNumber: (attemptCount || 0) + 1,
            status: "assigned",
            acceptedAt: now,
            feasibilitySnapshot: null,
          },
        },
      },
      { returnDocument: "after", session }
    )
      .populate("customerId")
      .populate({ path: "serviceId", populate: { path: "categoryId" } });

    if (!booking) {
      throw httpError(
        409,
        "This scheduled job has already been claimed by another technician.",
        "POOL_ALREADY_CLAIMED"
      );
    }

    let confirmedHold = null;
    try {
      const confirmed = await confirmScheduledSlot({
        bookingId,
        technicianId: technicianProfileId,
        session,
        adjustCapacity: false,
      });
      confirmedHold = confirmed.hold;
    } catch (slotError) {
      if (slotError.code === "SLOT_HOLD_MISSING") {
        await createDirectSlotForLegacyHold({
          booking,
          technicianId: technicianProfileId,
          slot,
          session,
        });
      } else if (slotError.code === "SLOT_BUSY" || slotError.code === 11000) {
        throw httpError(409, "You already have a scheduled job in this slot.", "SLOT_BUSY");
      } else {
        throw slotError;
      }
    }

    await writeAuditLog({
      actor: technician.userId,
      actorRole: "Technician",
      action: "SCHEDULED_POOL_CLAIM",
      targetType: "ServiceBooking",
      targetId: bookingId,
      before: { status: live.status, technicianId: null },
      after: {
        status: "accepted",
        technicianId: String(technicianProfileId),
        slotKey: slot.slotKey,
      },
      reason: "Technician claimed pooled scheduled job",
      session,
    });

    await session.commitTransaction();

    if (confirmedHold?.capacityKeys?.length) {
      await confirmSlotCapacity(confirmedHold.capacityKeys).catch((error) => {
        console.warn(
          `[SCHEDULED_POOL_CLAIM] capacity confirm failed booking=${bookingId}: ${error.message}`
        );
      });
    }

    const customerId = booking.customerId?._id || booking.customerId;
    if (io && customerId) {
      await notifyCustomerJobAccepted(io, customerId, {
        bookingId: booking._id,
        technicianId: technicianProfileId,
        technicianName: technicianSnapshot.name,
        status: "accepted",
      });
      emitJobsChanged(io, technicianProfileId, {
        action: "scheduled_pool_claimed",
        bookingId: booking._id,
      });
      io.to("admin_dashboard").emit("scheduled_pool_claimed", {
        bookingId: String(booking._id),
        technicianId: String(technicianProfileId),
      });
    }

    return booking;
  } catch (error) {
    try {
      if (session?.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    if (error?.code === 11000) {
      throw httpError(409, "You already have a scheduled job in this slot.", "SLOT_BUSY");
    }
    if (error?.code === 112 || error?.errorLabels?.includes("TransientTransactionError")) {
      throw httpError(
        409,
        "This scheduled job has already been claimed by another technician.",
        "POOL_ALREADY_CLAIMED"
      );
    }
    throw error;
  } finally {
    try {
      session?.endSession();
    } catch {
      /* already ended */
    }
    TechnicianProfile.updateOne(
      { _id: technicianProfileId, dispatchLockUntil: dispatchLockAt },
      { $set: { dispatchLockUntil: new Date() } }
    ).catch(() => {});
  }
};

export const listAdminScheduledPool = async ({
  status = "all",
  reviewStatus = null,
  search = null,
  districtId = null,
  scopedDistrictIds = null,
  page = 1,
  limit = 20,
  from = null,
  to = null,
} = {}) => {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const now = new Date();

  // Base query: match any non-archived scheduled booking (and Admin's district scope if provided)
  const baseScheduled = {
    isArchived: { $ne: true },
    $or: [
      { "scheduledPool.enabled": true },
      { bookingType: { $in: ["schedule", "scheduled"] } },
      { scheduledAt: { $ne: null } },
      { slotKey: { $ne: null } },
    ],
  };
  if (Array.isArray(scopedDistrictIds) && scopedDistrictIds.length > 0) {
    baseScheduled.districtId =
      scopedDistrictIds.length === 1 ? scopedDistrictIds[0] : { $in: scopedDistrictIds };
  }

  // Compute KPI counts across all scheduled bookings
  const PRE_START_ACTIVE_STATUSES = ["pending", "broadcasted", "accepted", "open"];
  const ACTIVE_UNCLOSED_STATUSES = [
    "pending",
    "broadcasted",
    "open",
    "accepted",
    "on_the_way",
    "reached",
    "in_progress",
    "started",
  ];
  const HISTORY_STATUSES = ["completed", "cancelled", "canceled", "expired"];
  // The scheduled pool is a pre-start work queue: assigned jobs already in
  // motion (on_the_way/reached/in_progress) belong to the live dashboard, not
  // to pool review/overdue counts.
  const PRE_START_SLA_CLAUSES = buildSlaMongoClauses(now).filter((clause) => {
    if (clause.bookingType === "instant") return false;
    const statuses = clause.status?.$in || [clause.status];
    return statuses.every((status) => PRE_START_ACTIVE_STATUSES.includes(status));
  });
  const poolConfig = await getScheduledPoolConfig().catch(() => ({ escalationLeadMinutes: 120 }));
  const leadMinutes = Math.max(15, Number(poolConfig?.escalationLeadMinutes) || 120);
  const inReviewOrClause = [
    { "scheduledPool.adminReviewStatus": "open" },
    {
      status: { $in: ["pending", "broadcasted", "open"] },
      technicianId: null,
      "scheduledPool.adminReviewStatus": { $nin: ["reviewed", "closed"] },
      scheduledAt: { $lt: new Date(now.getTime() + leadMinutes * 60 * 1000) },
    },
    ...PRE_START_SLA_CLAUSES,
  ];
  const overdueOrClause = [
    {
      scheduledAt: { $lt: now },
      status: { $in: PRE_START_ACTIVE_STATUSES },
    },
    ...PRE_START_SLA_CLAUSES,
  ];

  // Single $facet aggregation replaces 5 separate countDocuments scans
  const [facetCounts = {}] = await ServiceBooking.aggregate([
    { $match: { ...baseScheduled, status: { $in: ACTIVE_UNCLOSED_STATUSES } } },
    {
      $facet: {
        all: [{ $count: "c" }],
        in_review: [{ $match: { $or: inReviewOrClause } }, { $count: "c" }],
        unassigned: [
          { $match: { technicianId: null, status: { $in: ["pending", "broadcasted", "open"] } } },
          { $count: "c" },
        ],
        assigned: [
          {
            $match: {
              technicianId: { $ne: null },
              status: { $in: ["accepted", "on_the_way", "reached", "in_progress", "started"] },
            },
          },
          { $count: "c" },
        ],
        overdue: [{ $match: { $or: overdueOrClause } }, { $count: "c" }],
      },
    },
  ]);

  const pickCount = (arr) => (Array.isArray(arr) && arr[0]?.c ? arr[0].c : 0);
  const counts = {
    in_review: pickCount(facetCounts.in_review),
    unassigned: pickCount(facetCounts.unassigned),
    assigned: pickCount(facetCounts.assigned),
    overdue: pickCount(facetCounts.overdue),
    all: pickCount(facetCounts.all),
  };

  // Build filter query for current view ("all" cleanly defaults to active unclosed work)
  const query = { ...baseScheduled };

  const normStatus = String(status || "").trim().toLowerCase();
  if (normStatus === "in_review") {
    query.status = { $in: ACTIVE_UNCLOSED_STATUSES };
    query.$and = query.$and || [];
    query.$and.push({ $or: inReviewOrClause });
  } else if (normStatus === "unassigned") {
    query.technicianId = null;
    query.status = { $in: ["pending", "broadcasted", "open"] };
  } else if (normStatus === "assigned") {
    query.technicianId = { $ne: null };
    query.status = { $in: ["accepted", "on_the_way", "reached", "in_progress", "started"] };
  } else if (normStatus === "overdue") {
    query.status = { $in: ACTIVE_UNCLOSED_STATUSES };
    query.$and = query.$and || [];
    query.$and.push({ $or: overdueOrClause });
  } else if (normStatus === "history") {
    query.status = { $in: HISTORY_STATUSES };
  } else if (!normStatus || normStatus === "all") {
    query.status = { $in: ACTIVE_UNCLOSED_STATUSES };
  } else if (normStatus !== "all_including_history") {
    query.status = normStatus;
  }

  if (reviewStatus) {
    query["scheduledPool.adminReviewStatus"] = reviewStatus;
  }

  if (Array.isArray(scopedDistrictIds) && scopedDistrictIds.length > 0) {
    query.districtId =
      scopedDistrictIds.length === 1 ? scopedDistrictIds[0] : { $in: scopedDistrictIds };
  } else if (districtId && districtId !== "ALL") {
    query.districtId = districtId;
  }

  if (from || to) {
    query.scheduledAt = query.scheduledAt || {};
    if (from) query.scheduledAt.$gte = new Date(from);
    if (to) query.scheduledAt.$lte = new Date(to);
  }

  // Handle text search if provided (booking ID, slot label, customer name/phone, service name)
  if (search && String(search).trim()) {
    const s = String(search).trim();
    const escaped = s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    const [matchedUsers, matchedServices] = await Promise.all([
      User.find({
        $or: [{ fname: regex }, { lname: regex }, { mobileNumber: regex }],
      })
        .select("_id")
        .limit(50)
        .lean(),
      Service.find({ serviceName: regex }).select("_id").limit(50).lean(),
    ]);
    const orClauses = [
      { slotLabel: regex },
      { customerStatusLabel: regex },
      { cancelReason: regex },
    ];
    if (mongoose.Types.ObjectId.isValid(s)) {
      orClauses.push({ _id: new mongoose.Types.ObjectId(s) });
    }
    if (matchedUsers.length > 0) {
      orClauses.push({ customerId: { $in: matchedUsers.map((u) => u._id) } });
    }
    if (matchedServices.length > 0) {
      orClauses.push({ serviceId: { $in: matchedServices.map((svc) => svc._id) } });
    }
    query.$and = query.$and || [];
    query.$and.push({ $or: orClauses });
  }

  const [rows, total] = await Promise.all([
    ServiceBooking.find(query)
      .populate("serviceId", "serviceName durationMinutes technicianAmount serviceCost")
      .populate("customerId", "fname lname mobileNumber email")
      .populate({
        path: "technicianId",
        select: "userId profileImage technicianName",
        populate: {
          path: "userId",
          select: "mobileNumber fname lname name email",
        },
      })
      .populate("districtId", "name districtName city")
      .sort({ scheduledAt: 1, createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    ServiceBooking.countDocuments(query),
  ]);

  const formattedRows = rows.map((booking) => {
    const techUser = booking.technicianId?.userId;
    const techName = techUser
      ? `${techUser.fname || ""} ${techUser.lname || ""}`.trim() || techUser.name
      : booking.technicianId?.technicianName || null;
    const techMobile = techUser?.mobileNumber || null;

    return {
      _id: booking._id,
      bookingId: booking._id,
      id: booking._id,
      status: booking.status,
      bookingType: booking.bookingType,
      scheduledAt: booking.scheduledAt,
      scheduledDateLocal: booking.scheduledDateLocal || null,
      scheduledTimeLocal: booking.scheduledTimeLocal || null,
      slotKey: booking.slotKey || null,
      slotLabel: booking.slotLabel || null,
      serviceId: booking.serviceId || null,
      serviceName: booking.serviceId?.serviceName || booking.serviceName || "Service",
      customerId: booking.customerId || null,
      customerName: booking.customerId
        ? `${booking.customerId.fname || ""} ${booking.customerId.lname || ""}`.trim()
        : null,
      customerMobile: booking.customerId?.mobileNumber || null,
      address: booking.address || booking.addressSnapshot || null,
      districtId: booking.districtId || null,
      districtName: booking.districtId?.name || booking.districtId?.districtName || booking.districtName || null,
      technicianId: booking.technicianId || null,
      technicianName: techName,
      technicianMobile: techMobile,
      baseAmount: booking.baseAmount,
      totalAmount: booking.totalAmount,
      serviceCost: booking.serviceCost,
      scheduledPool: booking.scheduledPool || {
        enabled: true,
        adminReviewStatus: booking.status === "pending" && !booking.technicianId ? "open" : "none",
      },
      durationMinutes: booking.serviceId?.durationMinutes || booking.estimatedDurationMinutes || 60,
      assignedAt: booking.assignedAt || null,
      onTheWayAt: booking.onTheWayAt || null,
      reachedAt: booking.reachedAt || null,
      inProgressAt: booking.inProgressAt || null,
      slaState: computeBookingSlaState(booking, now),
      createdAt: booking.createdAt,
    };
  });

  return {
    page: safePage,
    limit: safeLimit,
    total,
    totalDocs: total,
    totalPages: Math.ceil(total / safeLimit) || 1,
    docs: formattedRows,
    jobs: formattedRows,
    counts,
  };
};

export const reviewScheduledPoolBooking = async ({
  bookingId,
  status,
  note = null,
  adminUser,
}) => {
  const nextStatus = String(status || "").trim().toLowerCase();
  if (!["open", "reviewed", "closed"].includes(nextStatus)) {
    throw httpError(400, "status must be open, reviewed, or closed", "INVALID_POOL_REVIEW_STATUS");
  }
  const now = new Date();
  const booking = await ServiceBooking.findOneAndUpdate(
    { _id: bookingId, "scheduledPool.enabled": true },
    {
      $set: {
        "scheduledPool.adminReviewStatus": nextStatus,
        "scheduledPool.reviewedAt": now,
        "scheduledPool.reviewedBy": adminUser?.userId || null,
        "scheduledPool.reviewNote": note ? String(note).trim() : null,
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  ).lean();
  if (!booking) throw httpError(404, "Pooled booking not found", "BOOKING_NOT_FOUND");

  await writeAuditLog({
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || null,
    action: "SCHEDULED_POOL_REVIEW",
    targetType: "ServiceBooking",
    targetId: bookingId,
    after: { adminReviewStatus: nextStatus },
    reason: note || null,
  });
  return booking;
};

/**
 * Admin eligible technician discovery for an unassigned scheduled booking.
 * Evaluates skill, district/zone, radius, KYC, and schedule feasibility
 * across candidates, returning eligible technicians and granular failure reasons.
 */
export const getAdminEligibleTechniciansForBooking = async ({
  bookingId,
  now = new Date(),
}) => {
  const booking = await ServiceBooking.findById(bookingId)
    .populate({ path: "serviceId", select: "serviceName durationMinutes technicianAmount" })
    .lean();
  if (!booking) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (!["schedule", "instant"].includes(booking.bookingType)) {
    throw httpError(400, "Booking type cannot be manually dispatched", "INVALID_BOOKING_TYPE");
  }
  const isInstant = booking.bookingType === "instant";

  const serviceId = booking.serviceId?._id || booking.serviceId;
  const targetDistrictId = booking.districtId ? String(booking.districtId._id || booking.districtId) : null;
  const targetZoneId = booking.cityZoneId ? String(booking.cityZoneId._id || booking.cityZoneId) : null;

  const candidateFilter = {
    workStatus: { $in: ["approved", "pending", "trained", "suspended"] },
    "skills.serviceId": serviceId,
  };
  if (targetZoneId) {
    candidateFilter.enabledCityZoneIds = new mongoose.Types.ObjectId(targetZoneId);
  } else if (targetDistrictId) {
    candidateFilter.$or = [
      { enabledDistrictIds: new mongoose.Types.ObjectId(targetDistrictId) },
      { allowedCityIds: new mongoose.Types.ObjectId(targetDistrictId) },
    ];
  }

  const candidates = await TechnicianProfile.find(candidateFilter)
    .populate("userId", "fname lname mobileNumber")
    .lean();

  if (candidates.length === 0) {
    return { bookingId, eligible: [], ineligible: [] };
  }

  const candidateIds = candidates.map((c) => c._id);
  const [kycDocs, queueMap, activeImmediateRows, serviceAvailability] = await Promise.all([
    TechnicianKyc.find({ technicianId: { $in: candidateIds } })
      .select("technicianId verificationStatus bankVerified bankVerificationStatus kycVerified")
      .lean(),
    isInstant ? Promise.resolve(new Map()) : loadCommittedQueues(candidateIds),
    ServiceBooking.find({
      technicianId: { $in: candidateIds },
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    })
      .select("technicianId _id status")
      .lean(),
    serviceId && targetDistrictId
      ? resolveServiceAvailability({ serviceId, districtId: targetDistrictId, cityZoneId: targetZoneId })
      : Promise.resolve(null),
  ]);

  const kycMap = new Map(kycDocs.map((k) => [String(k.technicianId), k]));
  const activeImmediateSet = new Set(
    activeImmediateRows.map((row) => String(row.technicianId))
  );

  const eligibilityList = await mapEligibilityInChunks(candidates, (tech) =>
    checkTechnicianEligibility({
      technician: tech,
      booking,
      mode: isInstant ? "ACCEPT" : "FETCH",
      context: {
        technicianKyc: kycMap.get(String(tech._id)),
        ...(serviceAvailability ? { serviceAvailability } : {}),
      },
    })
  );

  const eligible = [];
  const ineligible = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const tech = candidates[index];
    const techIdStr = String(tech._id);
    const eligibility = eligibilityList[index];

    const user = tech.userId || {};
    const techName = `${user.fname || ""} ${user.lname || ""}`.trim() || "Technician";
    const queue = queueMap.get(techIdStr);

    let feasibilityResult = { feasible: true, reason: null };
    if (!isInstant) {
      try {
        ensureQueueFeasible({ candidate: booking, queue, technician: tech });
      } catch (feasErr) {
        feasibilityResult = { feasible: false, reason: feasErr.code || feasErr.message };
      }
    }

    const hasActiveImmediate = activeImmediateSet.has(techIdStr);
    const activeImmediateBlocks = isInstant && hasActiveImmediate;

    const offlineReason =
      isInstant && tech.availability?.isOnline !== true && !eligibility.reasons.includes("TECHNICIAN_OFFLINE")
        ? ["TECHNICIAN_OFFLINE"]
        : [];

    const isFullyEligible =
      eligibility.eligible &&
      feasibilityResult.feasible &&
      !activeImmediateBlocks &&
      offlineReason.length === 0;

    const summary = {
      technicianId: tech._id,
      name: techName,
      mobile: user.mobileNumber || "",
      rating: tech.rating?.avg || 0,
      isOnline: tech.availability?.isOnline === true,
      distanceKm: eligibility.details?.distanceKm ?? null,
      serviceRadiusKm: tech.serviceRadiusKm || 10,
      activeJobsCount: (queue?.schedules || []).length,
      hasActiveImmediateJob: hasActiveImmediate,
      locationUpdatedAt: tech.locationUpdatedAt || null,
      gpsAgeSeconds: eligibility.details?.gpsAgeSeconds ?? null,
      feasibility: feasibilityResult,
      isEligible: isFullyEligible,
      reasons: [
        ...eligibility.reasons,
        ...offlineReason,
        ...(feasibilityResult.feasible ? [] : [feasibilityResult.reason]),
        ...(activeImmediateBlocks ? ["ACTIVE_JOB_IN_PROGRESS"] : []),
      ],
    };

    if (isFullyEligible) {
      eligible.push(summary);
    } else {
      ineligible.push(summary);
    }
  }

  eligible.sort((a, b) => (a.distanceKm ?? 999) - (b.distanceKm ?? 999));

  return { bookingId, eligible, ineligible };
};

/**
 * Admin manual assignment for an unassigned scheduled booking.
 * Validates eligibility & schedule feasibility, acquires mutex, confirms slot,
 * updates ServiceBooking and audit trail inside a MongoDB transaction.
 */
/**
 * Push "new job assigned" to a technician after an admin assigns or
 * reassigns a booking to them. Never throws and never blocks the request:
 * the assignment is already committed when this runs.
 */
export const notifyTechnicianAssignedByAdmin = (booking, technicianProfileId, io = null) => {
  const run = async () => {
    if (!booking?._id || !technicianProfileId) return;
    let serviceName = booking.serviceId?.serviceName || booking.serviceName || null;
    if (!serviceName && booking.serviceId) {
      const svc = await Service.findById(booking.serviceId?._id || booking.serviceId)
        .select("serviceName")
        .lean();
      serviceName = svc?.serviceName || null;
    }
    const isScheduled = booking.bookingType === "schedule";
    const normalizedBookingType = isScheduled ? "schedule" : (booking.bookingType || "instant");
    const whenText = isScheduled && booking.scheduledAt
      ? new Date(booking.scheduledAt).toLocaleString("en-IN", {
          timeZone: "Asia/Kolkata",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })
      : null;
    const bookingId = String(booking._id);
    const bookingCode = bookingId.slice(-6).toUpperCase();
    const resolvedServiceName = serviceName || "Service";

    const liveIo = io || getIo();
    if (liveIo) {
      try {
        liveIo.to(SOCKET_ROOMS.TECHNICIAN(technicianProfileId)).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
          id: `admin_assign-${bookingId}-${technicianProfileId}`,
          type: "JOB_ASSIGNED_BY_ADMIN",
          eventType: "JOB_ASSIGNED_BY_ADMIN",
          title: "📋 New job assigned to you",
          message: `New ${resolvedServiceName} job${whenText ? " on " + whenText : ""} has been assigned to you. Open the app to see the details.`,
          bookingId,
          bookingCode,
          bookingType: normalizedBookingType,
          serviceName: resolvedServiceName,
          whenText,
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        console.warn(`[ADMIN_ASSIGN_NOTIFY] socket emit warning booking=${bookingId}: ${err.message}`);
      }
    }

    await notify({
      eventType: "JOB_ASSIGNED_BY_ADMIN",
      recipientId: technicianProfileId,
      recipientType: "technician",
      data: {
        eventType: "JOB_ASSIGNED_BY_ADMIN",
        bookingId,
        bookingCode,
        bookingType: normalizedBookingType,
        serviceName: resolvedServiceName,
        whenText,
      },
      source: { type: "booking", id: bookingId },
      correlationId: bookingId,
      idempotencyKey: `admin_assign:${bookingId}:${technicianProfileId}:${Date.now()}`,
    });
  };
  run().catch((error) => {
    console.warn(
      `[ADMIN_ASSIGN_NOTIFY] push failed booking=${booking?._id} tech=${technicianProfileId}: ${error.message}`
    );
  });
};

export const adminAssignScheduledPoolBooking = async ({
  bookingId,
  technicianProfileId,
  reason = null,
  adminUser,
  io = null,
  now = new Date(),
}) => {
  const candidate = await ServiceBooking.findById(bookingId).lean();
  if (!candidate) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (candidate.bookingType !== "schedule") {
    throw httpError(400, "Booking is not a scheduled booking", "INVALID_BOOKING_TYPE");
  }
  if (["cancelled", "canceled", "completed", "expired"].includes(candidate.status)) {
    throw httpError(409, `Booking is already closed (${candidate.status})`, "BOOKING_CLOSED");
  }
  if (candidate.technicianId || !["pending", "broadcasted"].includes(candidate.status)) {
    throw httpError(409, "Booking is already assigned to a technician. Use emergency reassignment instead.", "BOOKING_ALREADY_ASSIGNED");
  }

  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("userId location locationUpdatedAt serviceBaseLocation availability notificationPreferences skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds workStatus profileComplete trainingCompleted")
    .lean();
  if (!technician) throw httpError(404, "Technician profile not found", "TECHNICIAN_NOT_FOUND");

  const [queueMap, eligibility] = await Promise.all([
    loadCommittedQueues([technicianProfileId]),
    checkTechnicianEligibility({ technician, booking: candidate, mode: "ACCEPT" }),
  ]);
  if (!eligibility.eligible) {
    throw httpError(403, `Technician is not eligible: ${eligibility.reasons.join(", ")}`, "NOT_ELIGIBLE");
  }

  ensureQueueFeasible({
    candidate,
    queue: queueMap.get(String(technicianProfileId)),
    technician,
  });

  const dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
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
    throw httpError(409, "Technician is currently processing another request, please retry.", "DISPATCH_LOCKED");
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const live = await ServiceBooking.findById(bookingId).session(session);
    if (!live || live.technicianId || !["pending", "broadcasted"].includes(live.status)) {
      throw httpError(409, "Booking is no longer available for assignment", "BOOKING_NOT_AVAILABLE");
    }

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
      throw httpError(409, "Booking has no valid slot.", "SLOT_MISSING");
    }

    const user = await User.findById(technician.userId)
      .session(session)
      .select("fname lname mobileNumber");
    const technicianSnapshot = {
      name: `${user?.fname || ""} ${user?.lname || ""}`.trim() || "Technician",
      mobile: user?.mobileNumber || "",
      deleted: false,
    };
    const attemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;

    const booking = await ServiceBooking.findOneAndUpdate(
      {
        _id: bookingId,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
      },
      {
        $set: {
          technicianId: technicianProfileId,
          status: "accepted",
          assignmentStatus: "assigned",
          assignedAt: now,
          technicianSnapshot,
          slotKey: slot.slotKey,
          slotValue: slot.slotValue || null,
          slotLabel: slot.slotLabel || null,
          slotStartAt: slot.slotStartAt || null,
          slotEndAt: slot.slotEndAt || null,
          customerStatusLabel: null,
          dispatchEligibleAt: null,
          autoCancelAt: null,
          broadcastedAt: null,
          "scheduledPool.claimedAt": now,
          "scheduledPool.claimedBy": technicianProfileId,
          "scheduledPool.claimedVia": "admin",
          "scheduledPool.assignedBy": adminUser?.userId || null,
          "scheduledPool.adminReviewStatus": "closed",
          "scheduledPool.overdueAt": null,
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
        },
        $inc: { version: 1 },
        $push: {
          assignmentAttempts: {
            technicianId: technicianProfileId,
            attemptNumber: (attemptCount || 0) + 1,
            status: "assigned",
            acceptedAt: now,
            reason: reason ? String(reason).trim() : null,
            assignedBy: adminUser?.userId || null,
            assignedByRole: adminUser?.role || "Admin",
          },
        },
      },
      { returnDocument: "after", session }
    )
      .populate("customerId")
      .populate({ path: "serviceId", populate: { path: "categoryId" } });

    if (!booking) {
      throw httpError(409, "Booking assignment conflict", "BOOKING_ASSIGNMENT_CONFLICT");
    }

    let confirmedHold = null;
    try {
      const confirmed = await confirmScheduledSlot({
        bookingId,
        technicianId: technicianProfileId,
        session,
        adjustCapacity: false,
      });
      confirmedHold = confirmed.hold;
    } catch (slotError) {
      if (slotError.code === "SLOT_HOLD_MISSING") {
        await createDirectSlotForLegacyHold({
          booking,
          technicianId: technicianProfileId,
          slot,
          session,
        });
      } else if (slotError.code === "SLOT_BUSY" || slotError.code === 11000) {
        throw httpError(409, "Technician already has a scheduled job in this slot.", "SLOT_BUSY");
      } else {
        throw slotError;
      }
    }

    await JobBroadcast.updateMany(
      { bookingId, status: "sent" },
      { $set: { status: "expired", respondedAt: now, expiredAt: now, expiredReason: "admin_manual_assign" } },
      { session }
    );
    await TechnicianBookingOffer.updateMany(
      { bookingId, decision: "offered" },
      { $set: { decision: "superseded", respondedAt: now } },
      { session }
    );
    await DispatchOutbox.updateMany(
      { bookingId, status: { $in: ["pending", "inflight"] } },
      { $set: { status: "done", completedAt: now, lastError: "admin_manual_assign" } },
      { session }
    );

    await writeAuditLog({
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      action: "ADMIN_SCHEDULED_POOL_ASSIGN",
      targetType: "ServiceBooking",
      targetId: bookingId,
      before: { status: live.status, technicianId: null },
      after: {
        status: "accepted",
        technicianId: String(technicianProfileId),
        assignedBy: adminUser?.userId || null,
        reason: reason ? String(reason).trim() : null,
      },
      reason: reason ? String(reason).trim() : "Admin manually assigned scheduled pool booking",
      session,
    });

    await session.commitTransaction();

    if (confirmedHold?.capacityKeys?.length) {
      await confirmSlotCapacity(confirmedHold.capacityKeys).catch((error) => {
        console.warn(
          `[ADMIN_SCHEDULED_POOL_ASSIGN] capacity confirm failed booking=${bookingId}: ${error.message}`
        );
      });
    }

    const customerId = booking.customerId?._id || booking.customerId;
    if (io && customerId) {
      await notifyCustomerJobAccepted(io, customerId, {
        bookingId: booking._id,
        technicianId: technicianProfileId,
        technicianName: technicianSnapshot.name,
        status: "accepted",
      });
      emitJobsChanged(io, technicianProfileId, {
        action: "scheduled_pool_assigned_by_admin",
        bookingId: booking._id,
      });
      io.to("admin_dashboard").emit("scheduled_pool_assigned", {
        bookingId: String(booking._id),
        technicianId: String(technicianProfileId),
        assignedBy: String(adminUser?.userId || ""),
      });
    }
    notifyTechnicianAssignedByAdmin(booking, technicianProfileId, io);

    return booking;
  } catch (error) {
    try {
      if (session?.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    if (error?.code === 11000) {
      throw httpError(409, "Technician already has a scheduled job in this slot.", "SLOT_BUSY");
    }
    if (error?.code === 112 || error?.errorLabels?.includes("TransientTransactionError")) {
      throw httpError(
        409,
        "Booking already claimed by a technician or another admin.",
        "POOL_ALREADY_CLAIMED"
      );
    }
    throw error;
  } finally {
    session?.endSession();
    TechnicianProfile.updateOne(
      { _id: technicianProfileId, dispatchLockUntil: dispatchLockAt },
      { $set: { dispatchLockUntil: new Date() } }
    ).catch(() => {});
  }
};

/**
 * Admin reassignment for an already assigned scheduled booking.
 * Releases previous technician's active slot, validates replacement technician,
 * creates new slot and updates assignment history within a transaction.
 */
/**
 * Unified transactional Admin Reassign / Recover for BOTH Instant and Scheduled bookings.
 * Handles active assigned bookings (accepted, on_the_way, reached, in_progress, started)
 * as well as recovering non-refunded cancelled/expired bookings or unassigned bookings.
 */
export const adminReassignBooking = async ({
  bookingId,
  toTechnicianId,
  reason = null,
  adminUser,
  io = null,
  now = new Date(),
  allowReactivate = true,
}) => {
  const current = await ServiceBooking.findById(bookingId).lean();
  if (!current) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  const isInstant = current.bookingType === "instant";
  if (!["instant", "schedule"].includes(current.bookingType)) {
    throw httpError(400, "Unsupported booking type for technician reassignment", "INVALID_BOOKING_TYPE");
  }
  if (current.status === "completed") {
    throw httpError(409, "Completed booking cannot be reassigned", "BOOKING_COMPLETED");
  }

  const isClosedRecoverable = ["cancelled", "canceled", "expired"].includes(current.status);
  if (isClosedRecoverable) {
    if (!allowReactivate) {
      throw httpError(400, `Cannot reassign booking in status ${current.status}`, "INVALID_STATUS_FOR_REASSIGN");
    }
    if (String(current.paymentStatus || "").toLowerCase() === "refunded") {
      throw httpError(409, "Refunded booking cannot be reactivated — create a new booking.", "BOOKING_REFUNDED");
    }
  }

  // Unassigned pending/broadcasted -> delegate to clean assign path
  if (!current.technicianId && ["pending", "broadcasted", "open"].includes(current.status)) {
    return isInstant
      ? adminAssignInstantBooking({ bookingId, technicianProfileId: toTechnicianId, reason, adminUser, io, now })
      : adminAssignScheduledPoolBooking({ bookingId, technicianProfileId: toTechnicianId, reason, adminUser, io, now });
  }

  const oldTechnicianId = current.technicianId || null;
  if (oldTechnicianId && String(oldTechnicianId) === String(toTechnicianId)) {
    throw httpError(400, "Replacement technician must be different from current technician", "SAME_TECHNICIAN");
  }

  const replacementTech = await TechnicianProfile.findById(toTechnicianId)
    .select("userId location locationUpdatedAt serviceBaseLocation availability notificationPreferences skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds workStatus profileComplete trainingCompleted")
    .lean();
  if (!replacementTech) throw httpError(404, "Replacement technician not found", "TECHNICIAN_NOT_FOUND");

  if (isInstant) {
    if (replacementTech.availability?.isOnline !== true) {
      throw httpError(409, "Replacement technician is currently offline for instant jobs.", "TECHNICIAN_OFFLINE");
    }
    await assertNoActiveImmediateJob(toTechnicianId);
  }

  const candidateForEligibility = { ...current, technicianId: null };
  const [queueMap, eligibility] = await Promise.all([
    isInstant ? Promise.resolve(new Map()) : loadCommittedQueues([toTechnicianId]),
    checkTechnicianEligibility({ technician: replacementTech, booking: candidateForEligibility, mode: "ACCEPT" }),
  ]);
  if (!eligibility.eligible) {
    throw httpError(403, `Replacement technician is not eligible: ${eligibility.reasons.join(", ")}`, "NOT_ELIGIBLE");
  }

  if (!isInstant) {
    ensureQueueFeasible({
      candidate: current,
      queue: queueMap.get(String(toTechnicianId)),
      technician: replacementTech,
    });
  }

  const dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
  const locked = await TechnicianProfile.findOneAndUpdate(
    {
      _id: toTechnicianId,
      $or: [
        { dispatchLockUntil: null },
        { dispatchLockUntil: { $lte: new Date() } },
      ],
    },
    { $set: { dispatchLockUntil: dispatchLockAt } },
    { returnDocument: "after", projection: { _id: 1 } }
  ).lean();
  if (!locked) {
    throw httpError(409, "Replacement technician is currently busy, please retry.", "DISPATCH_LOCKED");
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    if (!isInstant && oldTechnicianId) {
      await TechnicianSlot.updateMany(
        { bookingId, technicianId: oldTechnicianId, active: true },
        { $set: { active: false, releasedAt: now, releaseReason: "admin_reassigned" } },
        { session }
      );
    }

    if (!isInstant) {
      const derivedSlot = getSlotForTime(current.scheduledAt || now);
      const fallbackStart = derivedSlot?.slotStartAt || current.scheduledAt || now;
      const fallbackEnd =
        derivedSlot?.slotEndAt || new Date(new Date(fallbackStart).getTime() + 3 * 60 * 60 * 1000);
      const slotKey = current.slotKey || derivedSlot?.slotKey || null;
      const slot = {
        slotKey,
        slotValue: current.slotValue || derivedSlot?.slotValue || slotKey?.split("|")[1] || null,
        slotLabel: current.slotLabel || derivedSlot?.slotLabel || null,
        slotStartAt: current.slotStartAt || fallbackStart,
        slotEndAt: current.slotEndAt || fallbackEnd,
      };

      await TechnicianSlot.create(
        [
          {
            technicianId: toTechnicianId,
            bookingId,
            slotKey: slot.slotKey,
            slotStartAt: slot.slotStartAt,
            slotEndAt: slot.slotEndAt,
            role: "primary",
            active: true,
            source: "replacement",
            assignedAt: now,
            metadata: { reassignedBy: adminUser?.userId, reason },
          },
        ],
        { session }
      );
    }

    const user = await User.findById(replacementTech.userId)
      .session(session)
      .select("fname lname mobileNumber");
    const technicianSnapshot = {
      name: `${user?.fname || ""} ${user?.lname || ""}`.trim() || "Technician",
      mobile: user?.mobileNumber || "",
      deleted: false,
    };
    const attemptCount = Array.isArray(current.assignmentAttempts) ? current.assignmentAttempts.length : 0;
    const pushEntries = [];
    if (oldTechnicianId) {
      pushEntries.push({
        technicianId: oldTechnicianId,
        attemptNumber: attemptCount + 1,
        status: "released",
        releasedAt: now,
        releaseReason: "reassigned",
        assignedBy: adminUser?.userId || null,
        assignedByRole: adminUser?.role || "Admin",
      });
    }
    pushEntries.push({
      technicianId: toTechnicianId,
      attemptNumber: attemptCount + pushEntries.length + 1,
      status: "assigned",
      acceptedAt: now,
      reason: null,
      assignedBy: adminUser?.userId || null,
      assignedByRole: adminUser?.role || "Admin",
    });

    const setFields = {
      technicianId: toTechnicianId,
      status: "accepted",
      assignmentStatus: "assigned",
      assignedAt: now,
      onTheWayAt: null,
      reachedAt: null,
      inProgressAt: null,
      completionPinnedAt: null,
      completionOtpRequestedAt: null,
      slaAlertSentAt: null,
      slaAlertReason: null,
      customerStatusLabel: null,
      cancellationStatus: "active",
      cancelledBy: null,
      cancelledAt: null,
      cancelReason: null,
      technicianSnapshot,
      autoCancelAt: isInstant ? new Date(now.getTime() + 30 * 60 * 1000) : null,
    };

    if (!isInstant) {
      setFields["scheduledPool.claimedAt"] = now;
      setFields["scheduledPool.claimedBy"] = toTechnicianId;
      setFields["scheduledPool.claimedVia"] = "admin";
      setFields["scheduledPool.assignedBy"] = adminUser?.userId || null;
      setFields["scheduledPool.adminReviewStatus"] = "closed";
    }

    const updatedBooking = await ServiceBooking.findOneAndUpdate(
      { _id: bookingId },
      {
        $set: setFields,
        $inc: { version: 1 },
        $push: { assignmentAttempts: { $each: pushEntries } },
      },
      { returnDocument: "after", session }
    )
      .populate("customerId")
      .populate({ path: "serviceId", populate: { path: "categoryId" } });

    await JobBroadcast.updateMany(
      { bookingId, status: "sent" },
      { $set: { status: "expired", respondedAt: now, expiredAt: now, expiredReason: "admin_reassign" } },
      { session }
    );
    await DispatchOutbox.updateMany(
      { bookingId, status: { $in: ["pending", "inflight"] } },
      { $set: { status: "done", completedAt: now, lastError: "admin_reassign" } },
      { session }
    );

    await writeAuditLog({
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      action: isInstant ? "ADMIN_INSTANT_REASSIGN" : "ADMIN_SCHEDULED_POOL_REASSIGN",
      targetType: "ServiceBooking",
      targetId: bookingId,
      before: { status: current.status, technicianId: oldTechnicianId ? String(oldTechnicianId) : null },
      after: { status: "accepted", technicianId: String(toTechnicianId), reason: cleanReason },
      reason: cleanReason,
      session,
    });

    await session.commitTransaction();

    const customerId = updatedBooking.customerId?._id || updatedBooking.customerId;
    if (io) {
      if (customerId) {
        await notifyCustomerJobAccepted(io, customerId, {
          bookingId: updatedBooking._id,
          technicianId: toTechnicianId,
          technicianName: technicianSnapshot.name,
          status: "accepted",
        });
      }
      if (oldTechnicianId) {
        const bookingCode = String(updatedBooking._id).slice(-6).toUpperCase();
        io.to(SOCKET_ROOMS.TECHNICIAN(oldTechnicianId)).emit("booking:backup_replaced", {
          bookingId: String(updatedBooking._id),
          bookingCode,
          reason: cleanReason || "This booking was reassigned by support",
          message: `Booking ${bookingCode} has been reassigned to another technician.`,
          type: "JOB_REASSIGNED_AWAY",
        });
        emitJobsChanged(io, oldTechnicianId, {
          action: "job_reassigned_away",
          bookingId: updatedBooking._id,
        });
      }
      emitJobsChanged(io, toTechnicianId, {
        action: "job_assigned",
        bookingId: updatedBooking._id,
      });
      io.to("admin_dashboard").emit(
        isInstant ? "booking_assigned" : "scheduled_pool_reassigned",
        {
          bookingId: String(updatedBooking._id),
          fromTechnicianId: oldTechnicianId ? String(oldTechnicianId) : null,
          toTechnicianId: String(toTechnicianId),
          bookingType: current.bookingType,
          adminUserId: String(adminUser?.userId || ""),
        }
      );
    }
    if (oldTechnicianId) {
      await notify({
        eventType: "BOOKING_CANCELLED",
        recipientId: oldTechnicianId,
        recipientType: "technician",
        data: {
          eventType: "JOB_REASSIGNED_AWAY",
          bookingId: String(updatedBooking._id),
          bookingCode: String(updatedBooking._id).slice(-6).toUpperCase(),
          bookingType: current.bookingType || (isInstant ? "instant" : "schedule"),
          reason: cleanReason || "This booking was reassigned by support",
        },
        source: { type: "booking", id: String(updatedBooking._id) },
        correlationId: String(updatedBooking._id),
        idempotencyKey: `admin_reassign_old:${updatedBooking._id}:${oldTechnicianId}:${Date.now()}`,
      }).catch(() => {});
    }
    notifyTechnicianAssignedByAdmin(updatedBooking, toTechnicianId, io);

    return updatedBooking;
  } catch (error) {
    try {
      if (session?.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    if (error?.code === 11000) {
      throw httpError(409, "Replacement technician already has a job in this slot.", "SLOT_BUSY");
    }
    if (error?.code === 112 || error?.errorLabels?.includes("TransientTransactionError")) {
      throw httpError(
        409,
        "Booking assignment conflict while reassigning. Please refresh and retry.",
        "BOOKING_ASSIGNMENT_CONFLICT"
      );
    }
    throw error;
  } finally {
    session?.endSession();
    TechnicianProfile.updateOne(
      { _id: toTechnicianId, dispatchLockUntil: dispatchLockAt },
      { $set: { dispatchLockUntil: new Date() } }
    ).catch(() => {});
  }
};

export const adminReassignScheduledPoolBooking = async (params) =>
  adminReassignBooking(params);

/**
 * Unassign an unresponsive or stalled technician cleanly and reopen the job
 * to nearby technicians (Instant -> fresh broadcast; Scheduled -> Scheduled Pool).
 */
export const adminReleaseTechnicianBooking = async ({
  bookingId,
  reason = null,
  adminUser,
  io = null,
  now = new Date(),
}) => {
  const current = await ServiceBooking.findById(bookingId).lean();
  if (!current) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (!current.technicianId) {
    throw httpError(400, "No technician is currently assigned to release.", "BOOKING_NOT_ASSIGNED");
  }
  if (["completed", "cancelled", "canceled", "expired"].includes(current.status)) {
    throw httpError(409, `Booking is already ${current.status}.`, "BOOKING_CLOSED");
  }

  const oldTechnicianId = current.technicianId;
  const isInstant = current.bookingType === "instant";
  const cleanReason = reason ? String(reason).trim() : "Technician released by admin";
  const attemptCount = Array.isArray(current.assignmentAttempts) ? current.assignmentAttempts.length : 0;

  let session = null;
  let updatedBooking = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    if (!isInstant) {
      await TechnicianSlot.updateMany(
        { bookingId, technicianId: oldTechnicianId, active: true },
        { $set: { active: false, releasedAt: now, releaseReason: "admin_released" } },
        { session }
      );
    }

    const setFields = {
      technicianId: null,
      status: "pending",
      assignmentStatus: "unassigned",
      assignedAt: null,
      onTheWayAt: null,
      reachedAt: null,
      inProgressAt: null,
      completionPinnedAt: null,
      completionOtpRequestedAt: null,
      slaAlertSentAt: null,
      slaAlertReason: null,
      autoCancelAt: isInstant ? new Date(now.getTime() + 15 * 60 * 1000) : null,
      customerStatusLabel: isInstant
        ? "Finding a new nearby technician"
        : "Awaiting scheduled job pool claim",
    };

    if (!isInstant) {
      setFields["scheduledPool.enabled"] = true;
      setFields["scheduledPool.adminReviewStatus"] = "open";
      setFields["scheduledPool.claimedAt"] = null;
      setFields["scheduledPool.claimedBy"] = null;
      setFields["scheduledPool.claimedVia"] = null;
      setFields["scheduledPool.adminEscalationReason"] = cleanReason;
    }

    updatedBooking = await ServiceBooking.findOneAndUpdate(
      { _id: bookingId, technicianId: oldTechnicianId },
      {
        $set: setFields,
        $inc: { version: 1 },
        $push: {
          assignmentAttempts: {
            technicianId: oldTechnicianId,
            attemptNumber: attemptCount + 1,
            status: "released",
            acceptedAt: current.assignedAt || null,
            releasedAt: now,
            releaseReason: `admin_released: ${cleanReason}`,
            reason: cleanReason,
            assignedBy: adminUser?.userId || null,
            assignedByRole: adminUser?.role || "Admin",
          },
        },
      },
      { returnDocument: "after", session }
    ).lean();

    await JobBroadcast.updateMany(
      { bookingId, status: "sent" },
      { $set: { status: "expired", respondedAt: now, expiredAt: now, expiredReason: "admin_released" } },
      { session }
    );

    await writeAuditLog({
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      action: "ADMIN_RELEASE_TECHNICIAN",
      targetType: "ServiceBooking",
      targetId: bookingId,
      before: { status: current.status, technicianId: String(oldTechnicianId) },
      after: { status: "pending", technicianId: null, reason: cleanReason },
      reason: cleanReason,
      session,
    });

    await session.commitTransaction();
  } catch (err) {
    try {
      if (session?.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    throw err;
  } finally {
    session?.endSession();
  }

  let matchResult = null;
  if (isInstant) {
    matchResult = await matchAndBroadcastBooking(bookingId, io).catch((err) => ({
      error: err?.message,
    }));
  }

  if (io) {
    emitJobsChanged(io, oldTechnicianId, {
      action: "job_released_by_admin",
      bookingId: String(bookingId),
    });
  }

  emitAdminDashboardEvent(
    isInstant ? SOCKET_EVENTS.BOOKING_RESCHEDULED : "scheduled_pool_reopened",
    {
      bookingId: String(bookingId),
      action: "technician_released",
      releasedTechnicianId: String(oldTechnicianId),
    }
  );

  return { booking: updatedBooking, matchResult };
};

/**
 * Admin reopening for an unassigned scheduled pool booking.
 * Resets admin review status to "none" and restores pool discovery.
 */
export const adminReopenScheduledPoolBooking = async ({
  bookingId,
  adminUser,
  io = null,
  now = new Date(),
}) => {
  const booking = await ServiceBooking.findById(bookingId).lean();
  if (!booking) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (!isScheduledPoolBooking(booking)) {
    throw httpError(400, "Booking is not in the scheduled job pool", "NOT_POOL_BOOKING");
  }
  if (booking.technicianId || !["pending", "broadcasted"].includes(booking.status)) {
    throw httpError(400, "Cannot reopen an assigned or closed booking", "BOOKING_NOT_REOPENABLE");
  }
  if (new Date(booking.scheduledAt).getTime() <= now.getTime()) {
    throw httpError(400, "Cannot reopen a booking whose appointment time has already passed", "BOOKING_PAST_DUE");
  }

  const updated = await ServiceBooking.findOneAndUpdate(
    {
      _id: bookingId,
      technicianId: null,
      status: { $in: ["pending", "broadcasted"] },
    },
    {
      $set: {
        "scheduledPool.adminReviewStatus": "none",
        "scheduledPool.overdueAt": null,
        "scheduledPool.claimedAt": null,
        "scheduledPool.claimedBy": null,
        "scheduledPool.claimedVia": null,
        "scheduledPool.assignedBy": null,
        "scheduledPool.reviewNote": null,
        "scheduledPool.reviewedAt": now,
        "scheduledPool.reviewedBy": adminUser?.userId || null,
        autoCancelAt: null,
        customerStatusLabel: "Awaiting scheduled job pool claim",
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!updated) throw httpError(409, "Failed to reopen booking", "REOPEN_FAILED");

  await writeAuditLog({
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Admin",
    action: "ADMIN_SCHEDULED_POOL_REOPEN",
    targetType: "ServiceBooking",
    targetId: bookingId,
    before: { adminReviewStatus: booking.scheduledPool?.adminReviewStatus },
    after: { adminReviewStatus: "none" },
    reason: "Admin reopened pooled scheduled booking",
  });

  if (io) {
    io.to("admin_dashboard").emit("scheduled_pool_reopened", {
      bookingId: String(bookingId),
    });
  }

  return updated;
};

/**
 * 5-minute pool watchdog:
 *  1. Escalates due unclaimed jobs to the admin queue (never cancels them).
 *  2. Marks past-scheduledAt jobs overdue and releases only the temporary
 *     capacity hold when no TechnicianSlot was created.
 */
export const runScheduledPoolWatchdog = async ({ io = null, now = new Date(), limit = 100 } = {}) => {
  const dueEscalations = await ServiceBooking.find({
    bookingType: "schedule",
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    scheduledAt: { $gt: now },
    "scheduledPool.enabled": true,
    "scheduledPool.adminReviewStatus": "none",
    "scheduledPool.escalationAt": { $lte: now },
  })
    .select("_id")
    .limit(limit)
    .lean();

  let escalated = 0;
  for (const row of dueEscalations) {
    const result = await ServiceBooking.updateOne(
      {
        _id: row._id,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
        "scheduledPool.enabled": true,
        "scheduledPool.adminReviewStatus": "none",
      },
      {
        $set: {
          "scheduledPool.adminReviewStatus": "open",
          "scheduledPool.escalatedAt": now,
        },
        $inc: { version: 1 },
      }
    );
    if (result.modifiedCount > 0) {
      escalated += 1;
      if (io) {
        io.to("admin_dashboard").emit("scheduled_pool_escalated", {
          bookingId: String(row._id),
          escalationAt: now.toISOString(),
        });
      }
    }
  }

  const overdue = await ServiceBooking.find({
    bookingType: "schedule",
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    scheduledAt: { $lte: now },
    "scheduledPool.enabled": true,
    "scheduledPool.overdueAt": null,
  })
    .select("_id")
    .limit(limit)
    .lean();

  let markedOverdue = 0;
  for (const row of overdue) {
    const result = await ServiceBooking.updateOne(
      {
        _id: row._id,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
        "scheduledPool.enabled": true,
        "scheduledPool.overdueAt": null,
      },
      {
        $set: {
          "scheduledPool.overdueAt": now,
          "scheduledPool.adminReviewStatus": "open",
          "scheduledPool.escalatedAt": now,
        },
        $inc: { version: 1 },
      }
    );
    if (result.modifiedCount === 0) continue;

    const activeAssignment = await ServiceBooking.exists({
      _id: row._id,
      $or: [
        { technicianId: { $ne: null } },
        { status: { $in: ["accepted", "on_the_way", "reached", "in_progress", "completed"] } },
      ],
    });
    if (!activeAssignment) {
      const activeSlot = await TechnicianSlot.exists({ bookingId: row._id, active: true });
      if (!activeSlot) {
        await releaseScheduledSlot({
          bookingId: row._id,
          reason: "scheduled_pool_overdue",
          expired: false,
        });
      }
    }

    markedOverdue += 1;
    const populatedOverdue = await ServiceBooking.findById(row._id)
      .select("_id scheduledAt scheduledTimeLocal serviceId")
      .populate("serviceId", "serviceName")
      .lean();

    if (io) {
      io.to("admin_dashboard").emit("scheduled_pool_overdue", {
        bookingId: String(row._id),
        scheduledAt: now.toISOString(),
      });
    }

    // Admin Push + Notification record for overdue unassigned pooled booking
    try {
      const admins = await User.find({
        role: { $in: ["Admin", "Owner"] },
        isActive: { $ne: false },
      })
        .select("_id")
        .lean();
      if (admins.length > 0) {
        const bookingCode = String(row._id).slice(-6).toUpperCase();
        const serviceName = populatedOverdue?.serviceId?.serviceName || "Service";
        const scheduledTime =
          populatedOverdue?.scheduledTimeLocal ||
          (populatedOverdue?.scheduledAt
            ? new Date(populatedOverdue.scheduledAt).toLocaleTimeString("en-IN", {
                timeZone: "Asia/Kolkata",
                hour: "2-digit",
                minute: "2-digit",
                hour12: true,
              }) + " IST"
            : "scheduled time");
        await Promise.all(
          admins.map((admin) =>
            notify({
              eventType: "SCHEDULED_POOL_OVERDUE",
              recipientId: admin._id,
              recipientType: "admin",
              data: {
                bookingId: String(row._id),
                bookingCode,
                serviceName,
                scheduledTime,
              },
              source: { type: "booking", id: String(row._id) },
              correlationId: String(row._id),
              idempotencyKey: `scheduled_pool_overdue:${row._id}:${admin._id}`,
            })
          )
        );
        await ServiceBooking.updateOne(
          { _id: row._id },
          { $set: { "scheduledPool.overdueAdminPushSentAt": now } }
        );
      }
    } catch (adminPushErr) {
      console.error("[Watchdog] Failed admin overdue push:", adminPushErr.message);
    }
  }

  // Stage 2 Overdue Escalation: notify customer with self-reschedule prompt after grace window
  const customerNotifyMinutes = getScheduledOverdueCustomerNotifyMinutes();
  const customerNotifyCutoff = new Date(now.getTime() - customerNotifyMinutes * 60 * 1000);
  const dueCustomerOverdue = await ServiceBooking.find({
    bookingType: "schedule",
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    isArchived: { $ne: true },
    scheduledAt: { $lte: customerNotifyCutoff },
    "scheduledPool.enabled": true,
    "scheduledPool.overdueAt": { $ne: null },
    "scheduledPool.overdueCustomerNotifiedAt": null,
  })
    .select("_id customerId serviceId scheduledPool.overdueAt")
    .populate("serviceId", "serviceName")
    .limit(limit)
    .lean();

  let customerOverdueNotified = 0;
  for (const row of dueCustomerOverdue) {
    const claimed = await ServiceBooking.updateOne(
      {
        _id: row._id,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
        "scheduledPool.overdueCustomerNotifiedAt": null,
      },
      {
        $set: { "scheduledPool.overdueCustomerNotifiedAt": now },
        $inc: { version: 1 },
      }
    );
    if (claimed.modifiedCount === 0) continue;

    customerOverdueNotified += 1;
    const customerId = row.customerId?._id || row.customerId;
    if (customerId) {
      await notify({
        eventType: "BOOKING_OVERDUE_RESCHEDULE_OFFER",
        recipientId: customerId,
        recipientType: "customer",
        data: {
          bookingId: String(row._id),
          bookingCode: String(row._id).slice(-6).toUpperCase(),
          serviceName: row.serviceId?.serviceName || "Service",
        },
        source: { type: "booking", id: String(row._id) },
        correlationId: String(row._id),
        idempotencyKey: `booking_overdue_reschedule_offer:${row._id}:${customerId}`,
      });
    }
    await writeAuditLog({
      actor: null,
      actorRole: "System",
      action: "SYSTEM_OVERDUE_CUSTOMER_RESCHEDULE_OFFER",
      targetType: "ServiceBooking",
      targetId: row._id,
      after: {
        overdueCustomerNotifiedAt: now,
        thresholdMinutes: customerNotifyMinutes,
      },
      reason: `Booking exceeded ${customerNotifyMinutes}m overdue grace period without technician assignment`,
    });
    if (io) {
      io.to("admin_dashboard").emit("booking_overdue_reschedule_offer", {
        bookingId: String(row._id),
        overdueAt: row.scheduledPool?.overdueAt || null,
        notifiedAt: now.toISOString(),
      });
    }
  }

  // Stage 3 Expiry: expire unassigned pooled scheduled bookings once their
  // scheduled slot window has elapsed without a technician.
  const expiryCutoff = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const expiredCandidates = await ServiceBooking.find({
    bookingType: "schedule",
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    isArchived: { $ne: true },
    "scheduledPool.enabled": true,
    $or: [
      { slotEndAt: { $lte: now } },
      { slotEndAt: null, scheduledAt: { $lte: expiryCutoff } },
    ],
  })
    .select("_id")
    .limit(limit)
    .lean();

  let expiredCount = 0;
  for (const row of expiredCandidates) {
    try {
      const outcome = await expireUnassignedBooking(
        row._id,
        `watchdog:${process.pid || "node"}`,
        now,
        {
          cancelReason: "no_technician_accept",
          reason: "Scheduled appointment window elapsed with no technician accepted",
          io,
        }
      );
      if (outcome?.expired) expiredCount += 1;
    } catch (expErr) {
      console.error("[Watchdog] Failed to expire scheduled pool booking:", expErr?.message || expErr);
    }
  }

  return { escalated, markedOverdue, customerOverdueNotified, expiredCount };
};

/**
 * Admin manual assignment for an unassigned instant booking.
 * Strict: requires online status, live GPS (freshness gate), eligibility, and no active job.
 */
export const adminAssignInstantBooking = async ({
  bookingId,
  technicianProfileId,
  reason = null,
  adminUser,
  io = null,
  now = new Date(),
}) => {
  const candidate = await ServiceBooking.findById(bookingId).lean();
  if (!candidate) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (candidate.bookingType !== "instant") {
    throw httpError(400, "Booking is not an instant booking", "INVALID_BOOKING_TYPE");
  }
  if (["cancelled", "canceled", "completed", "expired"].includes(candidate.status)) {
    throw httpError(409, `Booking is already closed (${candidate.status})`, "BOOKING_CLOSED");
  }
  if (candidate.technicianId || !["pending", "broadcasted"].includes(candidate.status)) {
    throw httpError(409, "Booking is already assigned to a technician.", "BOOKING_ALREADY_ASSIGNED");
  }

  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("userId location locationUpdatedAt serviceBaseLocation availability notificationPreferences skills serviceRadiusKm enabledDistrictIds allowedCityIds enabledCityZoneIds workStatus profileComplete trainingCompleted")
    .lean();
  if (!technician) throw httpError(404, "Technician profile not found", "TECHNICIAN_NOT_FOUND");

  if (technician.availability?.isOnline !== true) {
    throw httpError(409, "Technician is currently offline and cannot receive instant bookings.", "TECHNICIAN_OFFLINE");
  }

  await assertNoActiveImmediateJob(technicianProfileId);

  const eligibility = await checkTechnicianEligibility({
    technician,
    booking: candidate,
    mode: "ACCEPT",
  });
  if (!eligibility.eligible) {
    const reasons = eligibility.reasons || [];
    const mappedCode =
      reasons.includes("GPS_STALE") ||
      reasons.includes("NO_FRESH_GPS") ||
      reasons.includes("GPS_REQUIRED")
        ? "GPS_REQUIRED"
        : reasons.includes("OUT_OF_RANGE")
          ? "OUT_OF_RANGE"
          : "NOT_ELIGIBLE";
    throw httpError(403, `Technician is not eligible: ${reasons.join(", ")}`, mappedCode);
  }

  const dispatchLockAt = new Date(Date.now() + DISPATCH_LOCK_MS);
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
    throw httpError(409, "Technician is currently processing another request, please retry.", "DISPATCH_LOCKED");
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const live = await ServiceBooking.findById(bookingId).session(session);
    if (!live || live.technicianId || !["pending", "broadcasted"].includes(live.status)) {
      throw httpError(409, "Booking is no longer available for assignment", "BOOKING_NOT_AVAILABLE");
    }

    const user = await User.findById(technician.userId)
      .session(session)
      .select("fname lname mobileNumber");
    const technicianSnapshot = {
      name: `${user?.fname || ""} ${user?.lname || ""}`.trim() || "Technician",
      mobile: user?.mobileNumber || "",
      deleted: false,
    };
    const attemptCount = Array.isArray(live.assignmentAttempts) ? live.assignmentAttempts.length : 0;
    const otwDeadline = new Date(now.getTime() + 30 * 60 * 1000);

    const booking = await ServiceBooking.findOneAndUpdate(
      {
        _id: bookingId,
        status: { $in: ["pending", "broadcasted"] },
        technicianId: null,
      },
      {
        $set: {
          technicianId: technicianProfileId,
          status: "accepted",
          assignmentStatus: "assigned",
          assignedAt: now,
          autoCancelAt: otwDeadline,
          technicianSnapshot,
          customerStatusLabel: null,
          completionPinnedAt: null,
          completionOtpRequestedAt: null,
        },
        $inc: { version: 1 },
        $push: {
          assignmentAttempts: {
            technicianId: technicianProfileId,
            attemptNumber: (attemptCount || 0) + 1,
            status: "assigned",
            acceptedAt: now,
            reason: reason ? String(reason).trim() : null,
            assignedBy: adminUser?.userId || null,
            assignedByRole: adminUser?.role || "Admin",
          },
        },
      },
      { returnDocument: "after", session }
    )
      .populate("customerId")
      .populate({ path: "serviceId", populate: { path: "categoryId" } });

    if (!booking) {
      throw httpError(409, "Booking assignment conflict", "BOOKING_ASSIGNMENT_CONFLICT");
    }

    const otherBroadcasts = await JobBroadcast.find({
      bookingId,
      technicianId: { $ne: technicianProfileId },
      status: "sent",
    })
      .session(session)
      .select("technicianId")
      .lean();
    const otherTechIds = otherBroadcasts.map((b) => String(b.technicianId));

    await JobBroadcast.updateMany(
      { bookingId, status: "sent" },
      { $set: { status: "expired", respondedAt: now, expiredAt: now, expiredReason: "admin_manual_assign" } },
      { session }
    );
    await TechnicianBookingOffer.updateMany(
      { bookingId, decision: "offered" },
      { $set: { decision: "superseded", respondedAt: now } },
      { session }
    );
    await DispatchOutbox.updateMany(
      { bookingId, status: { $in: ["pending", "inflight"] } },
      { $set: { status: "done", completedAt: now, lastError: "admin_manual_assign" } },
      { session }
    );

    await writeAuditLog({
      actor: adminUser?.userId || null,
      actorRole: adminUser?.role || "Admin",
      action: "ADMIN_INSTANT_ASSIGN",
      targetType: "ServiceBooking",
      targetId: bookingId,
      before: { status: live.status, technicianId: null },
      after: {
        status: "accepted",
        technicianId: String(technicianProfileId),
        assignedBy: adminUser?.userId || null,
        reason: reason ? String(reason).trim() : null,
      },
      reason: reason ? String(reason).trim() : "Admin manually assigned instant booking",
      session,
    });

    await session.commitTransaction();

    const customerId = booking.customerId?._id || booking.customerId;
    if (io) {
      if (customerId) {
        await notifyCustomerJobAccepted(io, customerId, {
          bookingId: booking._id,
          technicianId: technicianProfileId,
          technicianName: technicianSnapshot.name,
          status: "accepted",
        });
      }
      emitJobsChanged(io, technicianProfileId, {
        action: "instant_assigned_by_admin",
        bookingId: booking._id,
      });
      if (otherTechIds.length > 0) {
        notifyJobTaken(io, otherTechIds, booking._id);
      }
      io.to("admin_dashboard").emit("booking_assigned", {
        bookingId: String(booking._id),
        technicianId: String(technicianProfileId),
        bookingType: "instant",
        assignedBy: String(adminUser?.userId || ""),
      });
    }
    notifyTechnicianAssignedByAdmin(booking, technicianProfileId, io);

    return booking;
  } catch (error) {
    try {
      if (session?.inTransaction()) await session.abortTransaction();
    } catch {
      /* already aborted */
    }
    if (error?.code === 112 || error?.errorLabels?.includes("TransientTransactionError")) {
      throw httpError(409, "Booking assignment conflict. Please refresh and retry.", "BOOKING_ASSIGNMENT_CONFLICT");
    }
    throw error;
  } finally {
    try {
      session?.endSession();
    } catch {
      /* already ended */
    }
    TechnicianProfile.updateOne(
      { _id: technicianProfileId, dispatchLockUntil: dispatchLockAt },
      { $set: { dispatchLockUntil: new Date() } }
    ).catch(() => {});
  }
};

/**
 * Notify eligible nearby technicians for a scheduled pool job that has not been claimed yet.
 */
export const adminNotifyScheduledPoolBooking = async ({
  bookingId,
  adminUser,
  io = null,
}) => {
  const booking = await ServiceBooking.findById(bookingId)
    .populate("serviceId", "serviceName")
    .lean();
  if (!booking) throw httpError(404, "Booking not found", "BOOKING_NOT_FOUND");
  if (booking.bookingType !== "schedule") {
    throw httpError(400, "Only scheduled bookings can notify pool technicians", "INVALID_BOOKING_TYPE");
  }
  if (booking.technicianId || !["pending", "broadcasted"].includes(booking.status)) {
    throw httpError(409, "Booking is already assigned or closed", "BOOKING_NOT_AVAILABLE");
  }

  const discovery = await getAdminEligibleTechniciansForBooking({ bookingId });
  const eligible = discovery.eligible || [];
  const notifiedIds = [];
  const timeBucket = Math.floor(Date.now() / 60000);

  for (const tech of eligible) {
    const techIdStr = String(tech.technicianId);
    notifiedIds.push(techIdStr);
    if (io) {
      emitJobsChanged(io, tech.technicianId, {
        action: "scheduled_pool_reminder",
        bookingId: booking._id,
      });
    }
    const scheduledTime = [booking.scheduledDateLocal, booking.scheduledTimeLocal]
      .filter(Boolean)
      .join(" ");
    const bookingCode = String(booking._id).slice(-6).toUpperCase();
    const earnings = Number(booking.technicianAmount) > 0
      ? Number(booking.technicianAmount).toFixed(0)
      : undefined;
    await notify({
      eventType: "SCHEDULED_POOL_JOB_AVAILABLE",
      recipientId: tech.technicianId,
      recipientType: "technician",
      data: {
        bookingId: String(booking._id),
        bookingCode,
        bookingType: "schedule",
        scheduledAt: booking.scheduledAt ? new Date(booking.scheduledAt).toISOString() : "",
        serviceName: booking.serviceId?.serviceName || "Scheduled Service",
        scheduledTime: scheduledTime || booking.slotLabel || "",
        slotLabel: booking.slotLabel || null,
        locality: booking.addressSnapshot?.locality || booking.addressSnapshot?.city || "your zone",
        earnings,
        payoutRupees: booking.technicianAmount || undefined,
      },
      source: { type: "booking", id: String(booking._id) },
      correlationId: String(booking._id),
      idempotencyKey: `pool_nudge:${booking._id}:${techIdStr}:${timeBucket}`,
    });
  }

  await ServiceBooking.updateOne(
    { _id: bookingId },
    { $set: { lastRebroadcastAt: new Date() }, $inc: { version: 1 } }
  );

  await writeAuditLog({
    actor: adminUser?.userId || null,
    actorRole: adminUser?.role || "Admin",
    action: "ADMIN_SCHEDULED_POOL_NOTIFY",
    targetType: "ServiceBooking",
    targetId: bookingId,
    after: { notifiedCount: notifiedIds.length },
    reason: "Admin manually nudged eligible pool technicians",
  });

  return {
    actionTaken: "pool_technicians_notified",
    bookingId: String(booking._id),
    notifiedCount: notifiedIds.length,
    notifiedTechnicianIds: notifiedIds,
  };
};

/**
 * Operations telemetry metrics for scheduled job pool:
 * unclaimed pool age, time to assign, overdue count, and release counts per technician.
 */
export const getScheduledPoolMetrics = async ({ scopedDistrictIds = null } = {}) => {
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const districtScope =
    Array.isArray(scopedDistrictIds) && scopedDistrictIds.length > 0
      ? { districtId: scopedDistrictIds.length === 1 ? scopedDistrictIds[0] : { $in: scopedDistrictIds } }
      : {};
  const baseQuery = {
    isArchived: { $ne: true },
    ...districtScope,
    $or: [{ "scheduledPool.enabled": true }, { bookingType: "schedule" }],
  };

  const [unclaimedRows, assignedRows, releaseAgg] = await Promise.all([
    ServiceBooking.find({
      ...baseQuery,
      technicianId: null,
      status: { $in: ["pending", "broadcasted"] },
    })
      .select("_id createdAt scheduledPool.enteredAt scheduledPool.overdueAt")
      .lean(),
    ServiceBooking.find({
      ...baseQuery,
      technicianId: { $ne: null },
      assignedAt: { $ne: null },
      createdAt: { $gte: thirtyDaysAgo },
    })
      .select("createdAt assignedAt")
      .limit(500)
      .lean(),
    ServiceBooking.aggregate([
      { $match: { isArchived: { $ne: true }, ...districtScope, "assignmentAttempts.status": "released" } },
      { $unwind: "$assignmentAttempts" },
      { $match: { "assignmentAttempts.status": "released" } },
      {
        $group: {
          _id: "$assignmentAttempts.technicianId",
          releaseCount: { $sum: 1 },
          lastReleasedAt: { $max: "$assignmentAttempts.releasedAt" },
        },
      },
      { $sort: { releaseCount: -1, lastReleasedAt: -1 } },
      { $limit: 5 },
    ]),
  ]);

  let ageSumMin = 0;
  let maxAgeMin = 0;
  let oldestBookingId = null;
  let overdueCount = 0;
  for (const row of unclaimedRows) {
    const originTime = row.scheduledPool?.enteredAt || row.createdAt;
    const ageMin = Math.max(0, Math.round((now.getTime() - new Date(originTime).getTime()) / 60000));
    ageSumMin += ageMin;
    if (ageMin >= maxAgeMin) {
      maxAgeMin = ageMin;
      oldestBookingId = String(row._id);
    }
    if (row.scheduledPool?.overdueAt) overdueCount += 1;
  }

  let assignSumMin = 0;
  let maxAssignMin = 0;
  for (const row of assignedRows) {
    const diffMin = Math.max(0, Math.round((new Date(row.assignedAt).getTime() - new Date(row.createdAt).getTime()) / 60000));
    assignSumMin += diffMin;
    if (diffMin > maxAssignMin) maxAssignMin = diffMin;
  }

  const techIds = releaseAgg.map((r) => r._id).filter(Boolean);
  const techProfiles = techIds.length
    ? await TechnicianProfile.find({ _id: { $in: techIds } })
        .populate("userId", "fname lname mobileNumber")
        .lean()
    : [];
  const techMap = new Map(techProfiles.map((t) => [String(t._id), t]));

  const topReleaseTechnicians = releaseAgg.map((row) => {
    const profile = techMap.get(String(row._id));
    const user = profile?.userId || {};
    return {
      technicianId: String(row._id),
      name: `${user.fname || ""} ${user.lname || ""}`.trim() || "Technician",
      mobile: user.mobileNumber || null,
      releaseCount: row.releaseCount,
      lastReleasedAt: row.lastReleasedAt || null,
    };
  });

  return {
    unclaimedCount: unclaimedRows.length,
    unclaimedPoolAge: {
      avgMinutes: unclaimedRows.length > 0 ? Math.round(ageSumMin / unclaimedRows.length) : 0,
      maxMinutes: maxAgeMin,
      oldestBookingId,
      overdueCount,
    },
    timeToAssign: {
      avgMinutes: assignedRows.length > 0 ? Math.round(assignSumMin / assignedRows.length) : 0,
      maxMinutes: maxAssignMin,
      sampleSize: assignedRows.length,
    },
    topReleaseTechnicians,
  };
};

export const scheduledPoolService = {
  listScheduledPoolJobs,
  getScheduledPoolJobDetails,
  claimScheduledPoolBooking,
  declineScheduledPoolJob,
  listAdminScheduledPool,
  reviewScheduledPoolBooking,
  getAdminEligibleTechniciansForBooking,
  adminAssignScheduledPoolBooking,
  adminAssignInstantBooking,
  adminNotifyScheduledPoolBooking,
  getScheduledPoolMetrics,
  adminReassignBooking,
  adminReleaseTechnicianBooking,
  adminReassignScheduledPoolBooking,
  adminReopenScheduledPoolBooking,
  runScheduledPoolWatchdog,
};

export default scheduledPoolService;
