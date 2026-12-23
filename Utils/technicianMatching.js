import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import { bookingDeadlineFilter, isBookingPastAutoCancel, normalizeBookingStatus } from "./bookingStatus.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import DispatchOutbox from "../Schemas/DispatchOutbox.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import Service from "../Schemas/Service.js";
import { findNearbyTechnicians } from "./findNearbyTechnicians.js";
import { emitJobsChanged } from "./sendNotification.js";
import { canArriveBy, computeLatestArrival, haversineMeters, scheduleChainFeasible } from "./feasibility.js";
import { geoSearch, getTechLastPing, getTechLastPings } from "./technicianGeo.js";
import { lookupActiveCity, invalidateGeoPolygonSnapshot } from "./geoPolygonSnapshot.js";
import { resolveServiceAvailability } from "../Services/serviceAvailabilityService.js";
import { evaluateTechnicianEligibility, getAllowedDistrictIds, getAllowedZoneIds, hasDistrictPermission, hasZonePermission, checkCurrentDistrictMatch, checkCurrentZoneMatch, calculateDistanceMeters, getEffectiveRadiusMeters, getTechnicianOrigin, MAX_PREFILTER_RADIUS_M } from "../Services/technicianEligibilityService.js";
import { STALENESS_SECONDS, stalenessCutoff, getGpsState } from "./locationConfig.js";
import { recordMetric, recordHistogram, METRIC_KEYS } from "./broadcastMetrics.js";
import { notify } from "../Services/notificationService.js";
import {
  buildDispatchOutboxOp,
  enqueueJobNewNotifications,
  wakeDispatchWorker,
} from "./dispatchQueue.js";
import { offerPurgeAt } from "./broadcastRetention.js";
import { mergeTechnicianCandidateIds } from "./technicianCandidatePool.js";
import {
  buildJobDispatchPayload,
  buildJobScheduleFields,
  buildTechnicianMoneyFields,
  resolveBookingJobLocation,
} from "./jobPayload.js";
import {
  SCHEDULED_CANDIDATE_CAP,
  REOFFER_DECLINED_AFTER_MINUTES,
  isDispatchWindowOpen,
  INSTANT_SLOT_BUFFER_MINUTES,
  MAX_SCHEDULED_JOBS_PER_DAY_DEFAULT,
} from "./schedulingConfig.js";
import { startOfBusinessDayUtc } from "./slots.js";

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const envInt = (name, fallback, min, max) => {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.floor(raw), min), max);
};

const MATCH_CANDIDATE_LIMIT = envInt("MATCH_CANDIDATE_LIMIT", 100, 1, 500);
const MATCH_EVAL_CONCURRENCY = envInt("MATCH_EVAL_CONCURRENCY", 10, 1, 50);
const MATCH_DEBUG_LOGS = ["1", "true", "yes", "on"].includes(
  String(process.env.MATCH_DEBUG_LOGS || process.env.MATCH_DEBUG || "").trim().toLowerCase()
);
const matchDebugLog = (...args) => {
  if (!MATCH_DEBUG_LOGS) return;
  console.log("[MATCH_DEBUG]", ...args);
};

// 🌊 NEAREST-FIRST OFFER WAVES (instant bookings only). OFF unless
// DISPATCH_WAVES_ENABLED=true, so default behaviour is unchanged.
// A booking is first offered to technicians within START_KM of it (and always
// to at least MIN_TECHS nearest eligible ones). Every INTERVAL the ring grows
// by STEP_KM, until each technician's own radius is the only limit. The ring
// depends only on the booking's age, so the booking-side match and each
// technician's GPS scan apply exactly the same rule.
const WAVES_ENABLED = process.env.DISPATCH_WAVES_ENABLED === "true";
const WAVE_START_KM = Math.max(0.5, Number(process.env.DISPATCH_WAVE_START_KM) || 3);
const WAVE_STEP_KM = Math.max(0.5, Number(process.env.DISPATCH_WAVE_STEP_KM) || 2);
const WAVE_INTERVAL_MS = envInt("DISPATCH_WAVE_INTERVAL_SECONDS", 30, 10, 600) * 1000;
const WAVE_MIN_TECHS = envInt("DISPATCH_WAVE_MIN_TECHS", 3, 1, 50);
const waveTimersByBooking = new Map(); // bookingId -> timeout

const isWaveBooking = (booking) => WAVES_ENABLED && booking?.bookingType !== "schedule";

/** Max straight-line distance (m) the booking may be offered at right now. */
export const getWaveMaxDistanceMeters = (booking, now = Date.now()) => {
  if (!isWaveBooking(booking)) return Infinity;
  const createdMs = booking?.createdAt ? new Date(booking.createdAt).getTime() : now;
  const ageMs = Math.max(0, now - (Number.isFinite(createdMs) ? createdMs : now));
  const km = WAVE_START_KM + Math.floor(ageMs / WAVE_INTERVAL_MS) * WAVE_STEP_KM;
  return km * 1000;
};

const msUntilNextWave = (booking, now = Date.now()) => {
  const createdMs = booking?.createdAt ? new Date(booking.createdAt).getTime() : now;
  const ageMs = Math.max(0, now - createdMs);
  return WAVE_INTERVAL_MS - (ageMs % WAVE_INTERVAL_MS) + 250;
};

const scheduleNextWave = (bookingId, booking, io) => {
  const key = String(bookingId);
  if (waveTimersByBooking.has(key)) return;
  const timer = setTimeout(() => {
    waveTimersByBooking.delete(key);
    matchAndBroadcastBooking(key, io).catch((err) =>
      console.warn(`[WAVES] next wave failed booking=${key}: ${err.message}`)
    );
  }, msUntilNextWave(booking));
  timer.unref?.();
  waveTimersByBooking.set(key, timer);
};
const MATCH_LEASE_TTL_MS = envInt("MATCHING_LEASE_TTL_MS", 30 * 1000, 5000, 5 * 60 * 1000);

/** Bounded-concurrency map preserving input order (never unbounded Promise.all). */
export const mapWithConcurrency = async (items, concurrency, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

/* =====================================================
   DISPATCH FILTERS (staleness / operational polygon)
   — cheap & selective first: geo radius, staleness,
   polygon, availability — feasibility math LAST.
 ===================================================== */

// District polygons — cached per district (changes rarely), invalidated
// after a TTL so polygon edits propagate without a restart.
// NOTE: the old implementation cached a SINGLE most-recently-updated
// district polygon and applied it to every technician/job. In a
// multi-district deployment that filtered out all technicians not inside
// that one district, so bookings in other districts got count 0.
const polygonCacheByDistrict = new Map(); // districtId -> { geometry, fetchedAt }
let activeDistrictCountCache = { count: null, fetchedAt: 0 };
const POLYGON_CACHE_TTL_MS = 30 * 60 * 1000;

export const getOperationalPolygonForDistrict = async (districtId) => {
  if (!districtId) return null;
  const key = String(districtId);
  const cached = polygonCacheByDistrict.get(key);
  if (cached && Date.now() - cached.fetchedAt < POLYGON_CACHE_TTL_MS) {
    return cached.geometry;
  }
  const city = await OperationalCity.findById(districtId).select("polygon active").lean();
  const geometry = city?.active !== false ? city?.polygon || null : null;
  polygonCacheByDistrict.set(key, { geometry, fetchedAt: Date.now() });
  return geometry;
};

export const getActiveOperationalPolygon = async (districtId = null) => {
  // District-scoped caller: exact polygon for that district.
  if (districtId) return getOperationalPolygonForDistrict(districtId);
  // Legacy global caller: only safe when exactly ONE active district exists.
  // With multiple districts there is no single polygon — return null so the
  // caller skips polygon filtering instead of wrongly dropping technicians.
  const now = Date.now();
  if (activeDistrictCountCache.count == null || now - activeDistrictCountCache.fetchedAt > POLYGON_CACHE_TTL_MS) {
    activeDistrictCountCache = {
      count: await OperationalCity.countDocuments({ active: true }),
      fetchedAt: now,
    };
  }
  if (activeDistrictCountCache.count !== 1) return null;
  const city = await OperationalCity.findOne({ active: true }).select("polygon").lean();
  return city?.polygon || null;
};

/** Invalidate the in-memory polygon cache so edits propagate immediately. */
export const invalidateOperationalPolygonCache = (districtId = null) => {
  invalidateGeoPolygonSnapshot();
  if (districtId) {
    polygonCacheByDistrict.delete(String(districtId));
    return;
  }
  polygonCacheByDistrict.clear();
  activeDistrictCountCache = { count: null, fetchedAt: 0 };
};

/**
 * 🏙 RESOLVE OPERATIONAL CITY (DISTRICT) FROM COORDINATES
 * Given a lat/lng point, finds the OperationalCity whose GeoJSON polygon contains it.
 */
export const resolveOperationalCityFromCoordinates = async (latitude, longitude) => {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  // Fast path: in-memory polygon test. Returns undefined when the answer is
  // not certain (near a border, overlap, odd geometry) → original query below.
  const inMemory = await lookupActiveCity(lat, lng);
  if (inMemory !== undefined) return inMemory;

  const city = await OperationalCity.findOne({
    active: true,
    polygon: {
      $geoIntersects: {
        $geometry: { type: "Point", coordinates: [lng, lat] },
      },
    },
  })
    .select("_id name cityId")
    .lean();

  return city;
};

/**
 * 🏙 GET ALL ALLOWED OPERATIONAL CITY (DISTRICT) IDS FOR A TECHNICIAN
 * Returns array of string ObjectIds: [primaryCityId, ...allowedCityIds]
 * Auto-heals legacy profiles without primaryCityId set.
 */
export const getAllowedDistrictIdsForTechnician = async (techProfile) => {
  return getAllowedDistrictIds(techProfile);
};

/** Drop technicians whose last ping is older than the staleness threshold. */
export const filterStaleTechnicians = (techs) => {
  const cutoff = stalenessCutoff();
  return techs.filter(
    (t) => t.locationUpdatedAt && new Date(t.locationUpdatedAt) >= cutoff
  );
};

/**
 * Intersect a candidate set with the active operational polygon (one indexed
 * $geoIntersects query). No polygon configured → everything passes (backward
 * compatible until polygons are seeded).
 */
export const filterByOperationalPolygon = async (techIds, districtId = null) => {
  if (!techIds.length) return techIds;
  // District-scoped when the caller knows the job district; global call
  // returns null under multi-district (no filtering) instead of the wrong
  // single-district polygon.
  const polygon = await getActiveOperationalPolygon(districtId);
  if (!polygon) return techIds;

  const inside = await TechnicianProfile.find({
    _id: { $in: techIds },
    location: { $geoIntersects: { $geometry: polygon } },
  })
    .select("_id")
    .lean();

  return inside.map((t) => t._id);
};

/**
 * Filter technicians by booking zone — REQUIRED ARCHITECTURE:
 * only Admin-approved enabledCityZoneIds grant eligibility.
 * Registration zone (cityZoneId) alone does NOT qualify.
 */
export const filterByBookingZone = async (techIds, bookingId) => {
  if (!techIds.length) return techIds;

  const booking = await ServiceBooking.findById(bookingId)
    .select("districtId cityZoneId serviceId")
    .lean();

  if (!booking?.cityZoneId) return techIds;

  const zoneObjId = new mongoose.Types.ObjectId(booking.cityZoneId);
  const eligibleTechs = await TechnicianProfile.find({
    _id: { $in: techIds },
    enabledCityZoneIds: zoneObjId,
  })
    .select("_id primaryDistrictId primaryCityId enabledDistrictIds allowedCityIds enabledCityZoneIds cityZoneId currentCityZoneId currentDistrictId currentCityZoneId")
    .lean();

  const finalTechIds = [];
  for (const tech of eligibleTechs) {
    // Use unified zone permission check.
    // NOTE (B-01c): normalize to strings — callers key profile/user maps by
    // String(_id); returning raw ObjectIds silently misses every map lookup
    // and rejects all zoned-booking candidates with MISSING_LOCATION.
    if (hasZonePermission(tech, booking.cityZoneId)) {
      finalTechIds.push(String(tech._id));
    }
  }

  return finalTechIds;
};

/* =====================================================
   OFFER TRACKING — one row per (booking × technician).
   bulkWrite upsert, ordered:false — $setOnInsert ONLY so
   re-broadcast cycles never reset accepted/superseded rows.
===================================================== */

export const supersedeStaleOffers = async ({
  bookingId,
  keepTechnicianIds = [],
  session = null,
  reason,
}) => {
  const opts = session ? { session } : {};
  const now = new Date();
  const keep = keepTechnicianIds.map((id) => id);
  const broadcastFilter = { bookingId, status: "sent" };
  const dispatchFilter = {
    bookingId,
    status: { $in: ["pending", "inflight"] },
  };
  if (keep.length) {
    broadcastFilter.technicianId = { $nin: keep };
    dispatchFilter.technicianId = { $nin: keep };
  }
  await JobBroadcast.updateMany(
    broadcastFilter,
    {
      $set: {
        status: "expired",
        expiredAt: now,
        expiredReason: reason,
      },
    },
    opts
  );
  await DispatchOutbox.updateMany(
    dispatchFilter,
    {
      $set: {
        status: "done",
        completedAt: now,
        lastError: reason,
      },
    },
    opts
  );
};

export const upsertTechnicianOffers = async ({
  bookingId,
  offers,
  channel = "broadcast",
}) => {
  if (!offers?.length) return { count: 0 };
  const bulkOps = offers.map((offer) => ({
    updateOne: {
      filter: { bookingId, technicianId: offer.technicianId },
      update: {
        $setOnInsert: {
          bookingId,
          technicianId: offer.technicianId,
          offeredAt: new Date(),
          channel,
          distanceAtOffer: offer.distanceAtOffer ?? null,
          feasibilitySnapshot: offer.feasibilitySnapshot ?? null,
          decision: "offered",
        },
      },
      upsert: true,
    },
  }));

  const res = await TechnicianBookingOffer.bulkWrite(bulkOps, {
    ordered: false,
  }).catch((e) => {
    console.error("❌ offer upsert failed:", e.message);
    return null;
  });
  return { count: res?.upsertedCount ?? 0 };
};

/**
 * Batch-load every candidate's committed queue (active job + next scheduled
 * bookings) with TWO queries total — never N+1. Returns Map<techId, queue>.
 */
export const loadCommittedQueues = async (techIds) => {
  const map = new Map();
  techIds.forEach((id) =>
    map.set(String(id), { activeJob: null, schedules: [], instantJobs: [], slots: [] })
  );
  if (!techIds.length) return map;

  const [activeJobs, schedules, instantJobs, technicianSlots] = await Promise.all([
    ServiceBooking.find({
      technicianId: { $in: techIds },
      status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
    })
      .select("technicianId scheduledAt location bookingType estimatedDurationMinutes slotKey slotStartAt slotEndAt")
      .lean(),
    ServiceBooking.find({
      technicianId: { $in: techIds },
      bookingType: "schedule",
      status: { $in: ["accepted", "ACCEPTED"] },
      scheduledAt: { $gt: new Date() },
    })
      .select("technicianId scheduledAt location bookingType estimatedDurationMinutes slotKey slotStartAt slotEndAt")
      .sort({ scheduledAt: 1 })
      .lean(),
    ServiceBooking.find({
      technicianId: { $in: techIds },
      bookingType: "instant",
      status: { $in: ["accepted", "ACCEPTED", "on_the_way", "reached", "in_progress"] },
    })
      .select("technicianId scheduledAt location bookingType estimatedDurationMinutes slotKey slotStartAt slotEndAt")
      .lean(),
    TechnicianSlot.find({
      technicianId: { $in: techIds },
      active: true,
      slotEndAt: { $gt: new Date() },
    })
      .select("technicianId bookingId slotKey slotStartAt slotEndAt role")
      .lean(),
  ]);

  for (const job of activeJobs) {
    const entry = map.get(String(job.technicianId));
    if (!entry) continue;
    if (job.bookingType === "instant") {
      // An in-flight instant job is the technician's current position and
      // must not be hidden by a later-sorted scheduled appointment.
      entry.activeJob = job;
    } else if (!entry.schedules.some((s) => String(s._id) === String(job._id))) {
      entry.schedules.push(job);
    }
  }
  for (const s of schedules) {
    const entry = map.get(String(s.technicianId));
    if (entry && !entry.schedules.some((existing) => String(existing._id) === String(s._id))) {
      entry.schedules.push(s);
    }
  }
  for (const entry of map.values()) {
    entry.schedules.sort(
      (a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()
    );
  }
  for (const job of instantJobs) {
    const entry = map.get(String(job.technicianId));
    if (entry) entry.instantJobs.push(job);
  }
  for (const slot of technicianSlots) {
    const entry = map.get(String(slot.technicianId));
    if (entry) entry.slots.push(slot);
  }
  for (const entry of map.values()) {
    entry.slots.sort(
      (a, b) => new Date(a.slotStartAt).getTime() - new Date(b.slotStartAt).getTime()
    );
  }
  return map;
};

/** Next (earliest) committed scheduled booking for a queue entry. */
export const nextScheduledFromQueue = (queue) =>
  queue?.schedules?.[0] || null;

/**
 * Feasibility filter for a candidate job against one technician's committed
 * queue. Instant jobs: forward-pass against the next scheduled appointment.
 * Scheduled jobs: duration-aware travel chain across every accepted
 * appointment (plus any active instant job).
 *
 * Returns { feasible, reason, projectedArrival, slackMinutes }.
 */
export const evaluateJobFeasibility = ({
  techLocation,
  candidateJob,
  queue,
}) => {
  const nextSched = nextScheduledFromQueue(queue);
  const slots = queue?.slots || [];
  const isScheduled = candidateJob?.bookingType === "schedule";

  if (isScheduled) {
    if (candidateJob?.slotKey) {
      const conflict = slots.find(
        (slot) => String(slot.slotKey) === String(candidateJob.slotKey)
      );
      if (conflict) {
        return {
          feasible: false,
          reason: "slot_conflict",
          projectedArrival: null,
          slackMinutes: null,
        };
      }
    }
    return scheduleChainFeasible({
      technicianLocation: techLocation,
      candidateJob,
      committedQueue: queue?.schedules || [],
      activeJob: queue?.activeJob || null,
    });
  }

  // Instant work must finish before the next committed scheduled slot,
  // leaving a travel/cleanup buffer. A currently-running slot blocks instantly.
  const now = Date.now();
  const nextSlot = slots.find((slot) => new Date(slot.slotStartAt).getTime() > now);
  const currentSlot = slots.find(
    (slot) =>
      new Date(slot.slotStartAt).getTime() <= now &&
      new Date(slot.slotEndAt).getTime() > now
  );
  if (currentSlot) {
    return {
      feasible: false,
      reason: "slot_blocked",
      projectedArrival: null,
      slackMinutes: null,
    };
  }
  if (nextSlot) {
    const deadline =
      new Date(nextSlot.slotStartAt).getTime() - INSTANT_SLOT_BUFFER_MINUTES * 60 * 1000;
    if (deadline <= now) {
      return {
        feasible: false,
        reason: "slot_blocked",
        projectedArrival: null,
        slackMinutes: null,
      };
    }
    return canArriveBy({
      technicianLocation: techLocation,
      committedQueue: [],
      candidateJob,
      targetLocation: techLocation,
      requiredArrivalTime: new Date(deadline),
    });
  }

  if (!nextSched) {
    return { feasible: true, reason: "no_deadline", projectedArrival: null, slackMinutes: null };
  }

  return canArriveBy({
    technicianLocation: techLocation,
    committedQueue: [nextSched],
    candidateJob,
    targetLocation: nextSched.location,
    requiredArrivalTime: computeLatestArrival(nextSched.scheduledAt),
  });
};

/**
 * Searches for existing unassigned jobs that match a technician's profile
 * and broadcasts them specifically to that technician.
 * Used when a technician goes online or updates their location.
 */
export const broadcastPendingJobsToTechnician = async (technicianProfileId, io, createdAfter = null) => {
  try {
    const tech = await TechnicianProfile.findById(technicianProfileId);
    if (!tech) return { success: false, message: "Technician not found" };

    const activeJob = await ServiceBooking.findOne({
      technicianId: technicianProfileId,
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    }).select("_id status bookingType");

    const technicianKyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId })
      .select("verificationStatus bankVerified bankVerificationStatus kycVerified")
      .lean();

    // Guard: Only approved and online technicians receive jobs
    if (tech.workStatus !== "approved" || !tech.availability?.isOnline) {
      console.log(`⚠️ broadcastPendingJobsToTechnician: Tech ${technicianProfileId} not eligible (status: ${tech.workStatus}, online: ${tech.availability?.isOnline})`);
      return { success: false, message: "Technician not eligible or offline" };
    }

    const redisPingMs = await getTechLastPing(technicianProfileId);
    const gps = getGpsState(tech, "BROADCAST", redisPingMs);
    if (!gps.valid) {
      console.log(`⚠️ broadcastPendingJobsToTechnician: Tech ${technicianProfileId} has invalid/missing location`);
      return { success: false, message: "Technician has no location" };
    }
    if (!gps.fresh) {
      return { success: false, message: "Technician location is stale — pings not received" };
    }

    // 🏙 DISTRICT-BASED RESTRICTION (CORE RULE: District Permission -> Nearby/Radius Check -> Job Assignment)
    // 1. Get technician's allowed working districts (primary + admin-enabled)
    const allowedDistrictIds = await getAllowedDistrictIdsForTechnician(tech);
    if (allowedDistrictIds.length === 0) {
      console.log(`⚠️ broadcastPendingJobsToTechnician: Tech ${technicianProfileId} has no assigned/enabled district`);
      return { success: false, message: "Technician has no assigned/enabled working district" };
    }

    // 2. Physical GPS Location Check (Requirements 3 & 5):
    // If technician is physically located in a district that is NOT enabled for them,
    // they MUST NOT receive jobs from that district!
    const [lng, lat] = tech.location.coordinates;
    const currentGpsDistrict = await resolveOperationalCityFromCoordinates(lat, lng);
    if (currentGpsDistrict?._id) {
      const currentDistrictIdStr = String(currentGpsDistrict._id);
      if (!allowedDistrictIds.includes(currentDistrictIdStr)) {
        console.log(`⚠️ broadcastPendingJobsToTechnician: Tech ${technicianProfileId} is in district "${currentGpsDistrict.name}" (${currentDistrictIdStr}), which is NOT enabled for them. Allowed: [${allowedDistrictIds.join(", ")}]`);
        return { success: true, count: 0, message: "Technician is physically located in an un-enabled district" };
      }
    }

    // Support both unpopulated (ID) and populated (Object) skills
    const technicianServiceIds = tech.skills
      .map(s => (s.serviceId?._id ? s.serviceId._id : s.serviceId))
      .filter(Boolean);

    if (technicianServiceIds.length === 0) {
      console.log(`⚠️ broadcastPendingJobsToTechnician: Tech ${technicianProfileId} has no valid skills`);
      return { success: false, message: "Technician has no valid skills linked to services" };
    }

    // 3. Filter pending bookings to only include jobs in technician's allowed districts
    const allowedCityObjectIds = allowedDistrictIds.map((id) => new mongoose.Types.ObjectId(id));
    const allowedZones = await CityZone.find({
      operationalCityId: { $in: allowedCityObjectIds },
      active: true,
    })
      .select("_id")
      .lean();
    const allowedZoneIds = allowedZones.map((z) => z._id);

    // B-19: technician-centric scan uses THIS technician's effective radius
    // (exact, not the 10km default), so wide-radius techs are not starved.
    const techEffectiveRadiusM = getEffectiveRadiusMeters(tech);
    const bookingQuery = {
      serviceId: { $in: technicianServiceIds },
      technicianId: null,
      status: { $in: ["pending", "broadcasted"] },
      // Scheduled jobs stay dormant until their dispatch lead window opens.
      dispatchEligibleAt: { $not: { $gt: new Date() } },
      "scheduledPool.enabled": { $ne: true },
      ...bookingDeadlineFilter(),
      location: {
        $nearSphere: {
          $geometry: { type: "Point", coordinates: [lng, lat] },
          $maxDistance: techEffectiveRadiusM,
        },
      },
    };

    if (allowedZoneIds.length > 0) {
      bookingQuery.cityZoneId = { $in: allowedZoneIds };
    }

    // During a job only scheduled work may be offered.
    if (activeJob) {
      bookingQuery.bookingType = "schedule";
    }

    if (createdAfter) {
      bookingQuery.createdAt = { $gt: createdAfter };
    }

    let eligibleBookings = await ServiceBooking.find(bookingQuery);

    if (eligibleBookings.length === 0) {
      console.log(`🔍 [TECH LOCATION SCAN] Tech ${technicianProfileId} at [${lng}, ${lat}] scanned jobs within ${(techEffectiveRadiusM / 1000).toFixed(1)} km radius: 0 matching jobs found.`);
      try {
        const unassignedSample = await ServiceBooking.find({
          technicianId: null,
          status: { $in: ["pending", "broadcasted"] },
          "location.coordinates.0": { $type: "number" }
        }).select("_id location serviceId districtId cityZoneId").limit(3).lean();

        if (unassignedSample.length > 0) {
          console.log(`   ℹ️ Active unassigned jobs in system & distance to Tech GPS [${lng}, ${lat}]:`);
          for (const ub of unassignedSample) {
            const uCoords = ub.location.coordinates;
            const d = haversineMeters({ latitude: lat, longitude: lng }, { latitude: uCoords[1], longitude: uCoords[0] });
            const status = d <= techEffectiveRadiusM ? "✅ WITHIN" : "❌ EXCEEDS";
            console.log(`      • Booking ${ub._id}: Customer GPS [${uCoords[0]}, ${uCoords[1]}] | Distance: ${(d / 1000).toFixed(2)} km (${Math.round(d)}m) -> ${status} ${(techEffectiveRadiusM / 1000).toFixed(1)} km radius limit`);
          }
        }
      } catch (e) {}
      return { success: true, count: 0, message: "No matching jobs nearby" };
    }

    // ⏱ Feasibility — one batched queue load, then pure in-memory math per
    // candidate. Instant jobs that would make the tech late for their next
    // scheduled appointment are dropped from the offer set entirely.
    const queueMap = await loadCommittedQueues([tech._id]);
    const techQueue = queueMap.get(String(tech._id));

    let newlyBroadcastedCount = 0;
    const offerRows = [];

    // Scheduled offer cap is shared with matchAndBroadcastBooking; this
    // technician-triggered path must not stack extra offers on top.
    let scheduledOfferCount = 0;
    let scheduledMaxOffers = Infinity;
    let scheduledOfferBookingIds = new Set();
    if (eligibleBookings.some((b) => b.bookingType === "schedule")) {
      const prefs = tech.notificationPreferences || {};
      scheduledMaxOffers = prefs.maxActiveScheduledOffers ?? 5;
      const activeOffers = await JobBroadcast.find({
        technicianId: tech._id,
        status: "sent",
        expiresAt: { $gt: new Date() },
      }).select("bookingId").lean();
      scheduledOfferBookingIds = new Set(activeOffers.map((o) => String(o.bookingId)));
      scheduledOfferCount = scheduledOfferBookingIds.size;
    }

    // 📤 Batch-load service docs once (no N+1 inside the per-booking loop)
    const serviceIds = [...new Set(eligibleBookings.map((b) => String(b.serviceId)).filter(Boolean))];
    const services = serviceIds.length
      ? await Service.find({ _id: { $in: serviceIds } }).select("_id serviceName serviceType description duration").lean()
      : [];
    const serviceById = new Map(services.map((s) => [String(s._id), s]));

    // Create or revive broadcast records for each matched job
    // Per-scan memo: the technician's own district/zone, their Redis ping and
    // a service's availability are the same for every job in this scan.
    const scanGeoCache = new Map();
    // One read for this technician's existing offers on every nearby job
    // (was one findOne per job inside the loop).
    const existingOfferRows = eligibleBookings.length
      ? await JobBroadcast.find({
          technicianId: tech._id,
          bookingId: { $in: eligibleBookings.map((b) => b._id) },
        }).select("bookingId status expiresAt version").lean()
      : [];
    const existingOfferByBooking = new Map(existingOfferRows.map((r) => [String(r.bookingId), r]));
    const scanAvailabilityCache = new Map();
    for (const booking of eligibleBookings) {
      const bookingTraceId = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      
      // 🔒 MATCHING LEASE — prevents duplicate matching for same booking across
      // workers. It is now claimed only after the read-only checks below pass,
      // right before the first write, so skipped jobs cost no booking writes.
      const LOC_MATCH_LEASE_TTL_MS = 30 * 1000; // 30 second lease
      let leaseHeld = false;

      try {
        if (booking.technicianId) {
          continue;
        }

        if (booking.bookingType === "schedule" &&
            tech.notificationPreferences?.scheduledOffersEnabled === false) {
          continue;
        }

        if (booking.bookingType !== "schedule" &&
            (techQueue?.instantJobs?.length || 0) > 0) {
          continue;
        }

        if (booking.bookingType === "schedule" &&
            !scheduledOfferBookingIds.has(String(booking._id)) &&
            scheduledOfferCount >= scheduledMaxOffers) {
          continue;
        }

        const techOrigin = getTechnicianOrigin(tech, booking.bookingType)?.location || null;
        const distanceMeters = haversineMeters(
          techOrigin || { latitude: lat, longitude: lng },
          {
            latitude: booking.location?.coordinates?.[1],
            longitude: booking.location?.coordinates?.[0],
          }
        );

        // B-19: coarse reject instant jobs against the same effective radius the final
        // gate enforces. Scheduled jobs rely on approved city/zone permissions rather
        // than GPS radius.
        if (
          booking.bookingType !== "schedule" &&
          (distanceMeters == null || distanceMeters > techEffectiveRadiusM)
        ) {
          matchDebugLog(`🚫 Skipped job ${booking._id} for tech ${tech._id} — distance beyond effective radius (${Math.round(distanceMeters || 0)}m > ${techEffectiveRadiusM}m)`);
          continue;
        }

        // 🌊 Offer waves: not this technician's turn yet (ring still smaller
        // than their distance). The booking-side wave timer widens it.
        if (isWaveBooking(booking) && distanceMeters > getWaveMaxDistanceMeters(booking)) {
          matchDebugLog(`🌊 Skipped job ${booking._id} for tech ${tech._id} — outside current offer wave`);
          continue;
        }

        const avail = await resolveServiceAvailability({
          serviceId: booking.serviceId,
          districtId: booking.districtId,
          cityZoneId: booking.cityZoneId,
        });

        if (!avail.available) {
          matchDebugLog(`🚫 Skipped job ${booking._id} for tech ${tech._id} — service not available in zone (${avail.reason})`);
          continue;
        }

        // Use unified eligibility check for broadcast mode (replaces legacy isTechnicianEligible)
        const eligibility = await evaluateTechnicianEligibility({
          technician: tech,
          booking,
          mode: "BROADCAST",
          context: { technicianKyc, techGeoCache: scanGeoCache, redisPingMs },
        });

        if (!eligibility.eligible) {
          matchDebugLog(`🚫 Skipped job ${booking._id} for tech ${tech._id} — ${eligibility.reasons.join(", ")}`);
          continue;
        }

        const feasibility = evaluateJobFeasibility({
          techLocation: techOrigin,
          candidateJob: booking,
          queue: techQueue,
        });
        if (!feasibility.feasible) {
          matchDebugLog(`⏱ Skipped job ${booking._id} for tech ${tech._id} — ${feasibility.reason} (arrives ${feasibility.projectedArrival})`);
          continue;
        }

        // Claiming the lease also proves the booking is still open (same filter
        // the old `stillOpen` check used), so that extra read is gone.
        const leaseClaimed = await ServiceBooking.findOneAndUpdate(
          {
            _id: booking._id,
            status: { $in: ["pending", "broadcasted"] },
            technicianId: null,
            scheduledAt: booking.scheduledAt || null,
            $or: [{ matchingLeaseUntil: null }, { matchingLeaseUntil: { $lte: new Date() } }],
          },
          { $set: { matchingLeaseUntil: new Date(Date.now() + LOC_MATCH_LEASE_TTL_MS), matchingLeaseOwner: bookingTraceId } },
          { returnDocument: "after", select: "_id matchingLeaseOwner" }
        );
        if (!leaseClaimed) {
          matchDebugLog(`🔒 [LOC MATCH LEASE] Booking ${booking._id} closed or being matched by another worker, skipping`);
          continue;
        }
        leaseHeld = true;

        const existing = existingOfferByBooking.get(String(booking._id)) || null;

        if (existing && ["accepted", "rejected"].includes(existing.status)) {
          continue;
        }

        // Idempotent guard: an active unexpired `sent` broadcast already exposes this
        // booking on `my-jobs` and `jobs_list`. Skipping version bumps & re-enqueueing
        // prevents repeated 30s location pings from churning broadcast versions or
        // racing into `stale_broadcast`.
        const isLiveUnexpired =
          existing &&
          existing.status === "sent" &&
          existing.expiresAt &&
          new Date(existing.expiresAt).getTime() > Date.now();
        if (isLiveUnexpired) {
          if (booking.status === "pending") {
            await ServiceBooking.updateOne(
              { _id: booking._id, status: "pending", technicianId: null },
              {
                $set: { status: "broadcasted", broadcastedAt: new Date(), assignmentStatus: "broadcasted" },
                $inc: { activeBroadcastVersion: 1, version: 1 },
              }
            ).catch(() => {});
          }
          continue;
        }

        offerRows.push({
          bookingId: booking._id,
          technicianId: tech._id,
          distanceAtOffer: eligibility.details.distanceMeters,
          feasibilitySnapshot: feasibility,
        });

        let broadcast = null;
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        if (existing) {
          // Never revive an offer the technician accepted/rejected after the
          // pre-read above (the filter makes this atomic).
          broadcast = await JobBroadcast.findOneAndUpdate(
            { bookingId: booking._id, technicianId: tech._id, status: { $nin: ["accepted", "rejected"] } },
            { status: "sent", expiresAt, purgeAt: offerPurgeAt(expiresAt), $inc: { version: 1 } },
            { returnDocument: "after" }
          );
        } else {
          broadcast = await JobBroadcast.create({
            bookingId: booking._id,
            technicianId: tech._id,
            status: "sent",
            expiresAt,
            purgeAt: offerPurgeAt(expiresAt),
          });
        }

        if (broadcast) {
          newlyBroadcastedCount++;
          if (booking.bookingType === "schedule" &&
              !scheduledOfferBookingIds.has(String(booking._id))) {
            scheduledOfferBookingIds.add(String(booking._id));
            scheduledOfferCount += 1;
          }
          await ServiceBooking.updateOne(
            { _id: booking._id, status: { $in: ["pending", "broadcasted"] }, technicianId: null },
            {
              $set: { status: "broadcasted", broadcastedAt: new Date(), assignmentStatus: "broadcasted" },
              $inc: { activeBroadcastVersion: 1, version: 1 },
            }
          ).catch(() => {});

          const service = serviceById.get(String(booking.serviceId));
          const jobLocation = resolveBookingJobLocation(booking);
          const bm = new Map([[String(tech._id), { _id: broadcast._id, version: broadcast.version }]]);
          await enqueueJobNewNotifications({
            bookingId: booking._id,
            technicianIds: [tech._id],
            jobData: buildJobDispatchPayload({
              bookingId: booking._id,
              serviceId: service?._id,
              serviceName: service?.serviceName || "New Service",
              serviceType: service?.serviceType,
              description: service?.description,
              duration: service?.duration,
              quantity: Math.max(1, Math.floor(Number(booking.quantity) || 1)),
              ...buildJobScheduleFields(booking),
              customerName: jobLocation.customerName,
              customerMobile: jobLocation.customerMobile,
              baseAmount: booking.baseAmount,
              address: jobLocation.address,
              city: jobLocation.city,
              state: jobLocation.state,
              pincode: jobLocation.pincode,
              ...buildTechnicianMoneyFields(booking),
            }, {
              latitude: jobLocation.latitude,
              longitude: jobLocation.longitude,
              distanceMeters,
              effectiveRadiusMeters: techEffectiveRadiusM,
            }),
            broadcastMap: bm,
          });
        }
      } catch (err) {
        if (err.code !== 11000) {
          console.error(`❌ Error broadcasting job ${booking._id} to tech ${tech._id}:`, err);
        }
      } finally {
        // 🔓 Release matching lease (only if this scan took it)
        if (leaseHeld) {
          await ServiceBooking.updateOne(
            { _id: booking._id, matchingLeaseOwner: bookingTraceId },
            { $set: { matchingLeaseUntil: null, matchingLeaseOwner: null } }
          ).catch(() => {});
        }
      }
    }

    console.log(`✅ broadcastPendingJobsToTechnician: Notified tech ${tech._id} of ${newlyBroadcastedCount} new jobs`);

    if (offerRows.length > 0) {
      const byBooking = new Map();
      for (const row of offerRows) {
        if (!byBooking.has(String(row.bookingId))) byBooking.set(String(row.bookingId), []);
        byBooking.get(String(row.bookingId)).push(row);
      }
      for (const [bookingId, rows] of byBooking) {
        await upsertTechnicianOffers({ bookingId, offers: rows, channel: "broadcast" });
      }
    }

    if (newlyBroadcastedCount > 0) {
      await TechnicianProfile.updateOne(
        { _id: tech._id },
        { $set: { lastJobsChangeAt: new Date() } }
      );
      emitJobsChanged(io, tech._id);
    }

    return { success: true, count: newlyBroadcastedCount };
  } catch (error) {
    console.error("Match Calculation Error:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Find eligible technicians for a given service + customer location.
 * Enforces District Permission FIRST, then Nearby Radius / Geo / Feasibility filters.
 */
export const findEligibleTechniciansForService = async ({
  serviceId,
  address,
  // B-19: booking-centric prefilter ceiling covers the platform-maximum
  // effective radius, so no technician passing the per-tech final gate is
  // ever discarded here. Callers must not pass a smaller radius unless the
  // candidate set is already radius-bounded.
  radiusMeters = MAX_PREFILTER_RADIUS_M,
  enableGeo = true,
  limit = 50,
  session,
  bookingType = "instant",
  cityZoneId = null,
} = {}) => {
  const serviceObjectId = new mongoose.Types.ObjectId(serviceId);
  const serviceIdString = String(serviceId);
  const isScheduled = bookingType === "schedule";

  // ⚡ 1. Efficiently query busy technicians (indexed distinct query on active bookings).
  // Scheduled offers are future work and are not hidden by an instant job.
  let activeTechIds = [];
  if (!isScheduled) {
    let activeTechIdsQuery = ServiceBooking.find({
      technicianId: { $ne: null },
      $or: [
        { status: { $in: ["on_the_way", "reached", "in_progress"] } },
        { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
      ],
    }).distinct("technicianId");

    activeTechIds = session
      ? await activeTechIdsQuery.session(session)
      : await activeTechIdsQuery;
  }

  // ⚡ 2. Build targeted candidate query using compound indexes on TechnicianProfile
  const baseQuery = {
    workStatus: "approved",
    profileComplete: true,
    trainingCompleted: true,
    $or: [
      { "skills.serviceId": serviceObjectId },
      { "skills.serviceId": serviceIdString },
    ],
  };

  // Instant dispatch requires a live, online, recently-pinged technician.
  // Scheduled dispatch is based on the approved service area + base location.
  if (!isScheduled) {
    baseQuery["availability.isOnline"] = true;
  } else {
    baseQuery["notificationPreferences.scheduledOffersEnabled"] = { $ne: false };
  }

  if (activeTechIds && activeTechIds.length > 0) {
    baseQuery._id = { $nin: activeTechIds };
  }

  if (!isScheduled && STALENESS_SECONDS > 0) {
    baseQuery.locationUpdatedAt = { $gte: stalenessCutoff() };
  }

  // Helper to verify KYC only for the shortlisted candidates (O(candidates), not O(all technicians in DB))
  const filterByApprovedKyc = async (techIds) => {
    if (!techIds?.length) return [];
    let kycQuery = TechnicianKyc.find({
      technicianId: { $in: techIds },
      $and: [
        { $or: [{ verificationStatus: "approved" }, { kycVerified: true }] },
        { $or: [{ bankVerified: true }, { bankVerificationStatus: "approved" }] },
      ],
    }).select("technicianId").lean();
    if (session) kycQuery = kycQuery.session(session);
    const approvedDocs = await kycQuery;
    const approvedSet = new Set(approvedDocs.map((k) => String(k.technicianId)));
    return techIds.filter((id) => approvedSet.has(String(id)));
  };

  const lat = Number(address?.latitude);
  const lng = Number(address?.longitude);

  const hasCoords =
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180;

  // 🏙 DISTRICT-BASED RESTRICTION (CORE RULE: District Permission -> Nearby/Radius Check -> Job Assignment)
  let jobDistrictId = null;
  if (hasCoords) {
    const jobCity = await resolveOperationalCityFromCoordinates(lat, lng);
    if (jobCity?._id) {
      jobDistrictId = jobCity._id;
    }
  }

  if (!jobDistrictId && address?.cityZoneId) {
    const zone = await CityZone.findById(address.cityZoneId).select("operationalCityId").lean();
    if (zone?.operationalCityId) jobDistrictId = zone.operationalCityId;
  }

  if (jobDistrictId) {
    const jobDistrictObjId = new mongoose.Types.ObjectId(jobDistrictId);
    baseQuery.$and = baseQuery.$and || [];
    baseQuery.$and.push({
      $or: [
        { enabledDistrictIds: jobDistrictObjId },
        { allowedCityIds: jobDistrictObjId },
      ],
    });
  }

  if (isScheduled) {
    if (cityZoneId) {
      baseQuery.$and = baseQuery.$and || [];
      baseQuery.$and.push({ enabledCityZoneIds: new mongoose.Types.ObjectId(cityZoneId) });
    }

    const candidateTarget = Math.min(limit, SCHEDULED_CANDIDATE_CAP);
    const scanLimit = Math.min(500, Math.max(candidateTarget * 10, candidateTarget));
    let scheduledQuery = TechnicianProfile.find(baseQuery)
      .select("_id serviceBaseLocation location")
      .limit(scanLimit);
    if (session) scheduledQuery = scheduledQuery.session(session);
    const scheduledCandidates = await scheduledQuery.lean();

    let candidates = scheduledCandidates.map((technician) => {
      const origin = getTechnicianOrigin(technician, "schedule")?.location || null;
      const distanceMeters = hasCoords && origin
        ? haversineMeters(origin, { latitude: lat, longitude: lng })
        : null;
      return { id: technician._id, distanceMeters };
    });

    if (hasCoords) {
      // Scheduled eligibility uses approved city/zone permissions rather than
      // customer-to-technician GPS radius; keep all zone-permitted candidates
      // and sort closer known origins first as a preference only.
      candidates = candidates.sort((a, b) => {
        if (a.distanceMeters == null && b.distanceMeters == null) return 0;
        if (a.distanceMeters == null) return 1;
        if (b.distanceMeters == null) return -1;
        return a.distanceMeters - b.distanceMeters;
      });
    }

    const verifiedIds = await filterByApprovedKyc(candidates.map((candidate) => candidate.id));
    return verifiedIds.slice(0, candidateTarget).map((id) => String(id));
  }

  if (enableGeo && hasCoords) {
    const geoQuery = {
      ...baseQuery,
      "location.type": "Point",
      "location.coordinates.0": { $type: "number" },
      "location.coordinates.1": { $type: "number" },
      location: {
        $nearSphere: {
          $geometry: {
            type: "Point",
            coordinates: [lng, lat],
          },
          $maxDistance: radiusMeters,
        },
      },
    };

    let nearbyQuery = TechnicianProfile.find(geoQuery)
      .select("_id location")
      .limit(limit * 2);
    if (session) nearbyQuery = nearbyQuery.session(session);

    const [geoResults, mongoNearby] = await Promise.all([
      geoSearch(lng, lat, radiusMeters, limit * 2),
      nearbyQuery.lean(),
    ]);

    const candidateIds = mergeTechnicianCandidateIds(
      (geoResults || []).map((result) => result.technicianId),
      (mongoNearby || []).map((tech) => tech._id)
    );

    if (candidateIds.length === 0) {
      return [];
    }

    let candidateQuery = TechnicianProfile.find({
      ...baseQuery,
      _id: {
        $in: candidateIds,
        ...(baseQuery._id || {}),
      },
    }).select("_id location");
    if (session) candidateQuery = candidateQuery.session(session);

    const candidates = (await candidateQuery.lean())
      .map((tech) => {
        const coords = tech.location?.coordinates;
        const distanceMeters =
          Array.isArray(coords) && coords.length === 2
            ? haversineMeters(
                { latitude: coords[1], longitude: coords[0] },
                { latitude: lat, longitude: lng }
              )
            : null;
        return { tech, distanceMeters };
      })
      .filter(({ distanceMeters }) => distanceMeters != null && distanceMeters <= radiusMeters)
      .sort((a, b) => a.distanceMeters - b.distanceMeters);

    let withinRadiusTechs = candidates;
    if (jobDistrictId && withinRadiusTechs.length > 0) {
      const insideIds = new Set(
        (await filterByOperationalPolygon(
          withinRadiusTechs.map(({ tech }) => tech._id),
          jobDistrictId
        )).map((id) => String(id))
      );
      withinRadiusTechs = withinRadiusTechs.filter(({ tech }) =>
        insideIds.has(String(tech._id))
      );
    }

    const verifiedIds = await filterByApprovedKyc(
      withinRadiusTechs.map(({ tech }) => tech._id)
    );
    return verifiedIds.slice(0, limit);
  }

  const fallbackQuery = { ...baseQuery };

  if (address?.pincode) {
    fallbackQuery.pincode = String(address.pincode).trim();
  } else if (address?.city) {
    fallbackQuery.city = new RegExp(`^${escapeRegExp(String(address.city).trim())}$`, "i");
  } else if (address?.state) {
    fallbackQuery.state = new RegExp(`^${escapeRegExp(String(address.state).trim())}$`, "i");
  }

  let fallbackFindQuery = TechnicianProfile.find(fallbackQuery)
    .select("_id")
    .limit(limit);
  if (session) fallbackFindQuery = fallbackFindQuery.session(session);
  const fallbackTechs = await fallbackFindQuery;
  const verifiedFallbackIds = await filterByApprovedKyc(fallbackTechs.map((t) => t._id));
  return filterByOperationalPolygon(verifiedFallbackIds, jobDistrictId);
};

/**
 * Fan out a one-time "scheduled job available" notification to every eligible
 * technician when a booking enters the pool. Idempotency is enforced per
 * technician by notify(); poolNotifiedAt prevents repeat fan-outs from outbox
 * replays and lease retries.
 */
const notifyScheduledPoolEntry = async ({ booking, io }) => {
  const claimed = await ServiceBooking.findOneAndUpdate(
    {
      _id: booking._id,
      "scheduledPool.enabled": true,
      "scheduledPool.poolNotifiedAt": null,
    },
    { $set: { "scheduledPool.poolNotifiedAt": new Date() } },
    { returnDocument: "after", projection: { _id: 1 } }
  ).lean();
  if (!claimed) return;

  const address = booking.addressSnapshot || {};
  const service = await Service.findById(booking.serviceId).select("serviceName").lean();
  const eligibleIds = await findEligibleTechniciansForService({
    serviceId: booking.serviceId,
    address,
    bookingType: "schedule",
    cityZoneId: booking.cityZoneId || null,
    limit: SCHEDULED_CANDIDATE_CAP,
  });

  if (!eligibleIds.length) {
    await ServiceBooking.updateOne(
      { _id: booking._id, "scheduledPool.poolNotifiedAt": { $ne: null } },
      { $set: { "scheduledPool.poolNotifiedAt": null } }
    ).catch(() => {});
    return;
  }

  const profiles = await TechnicianProfile.find({ _id: { $in: eligibleIds } })
    .select("_id userId")
    .lean();
  const bookingCode = String(booking._id).slice(-6).toUpperCase();
  const scheduledTime = [booking.scheduledDateLocal, booking.scheduledTimeLocal]
    .filter(Boolean)
    .join(" ");
  const earnings = Number(booking.technicianAmount) > 0
    ? Number(booking.technicianAmount).toFixed(0)
    : null;

  await mapWithConcurrency(profiles, 5, async (profile) => {
    if (!profile.userId) return;
    try {
      await notify({
        eventType: "SCHEDULED_POOL_JOB_AVAILABLE",
        recipientId: profile._id,
        recipientType: "technician",
        data: {
          bookingId: String(booking._id),
          bookingCode,
          serviceName: service?.serviceName || "Service",
          scheduledTime: scheduledTime || booking.slotLabel || "",
          slotLabel: booking.slotLabel || null,
          earnings,
        },
        source: { type: "booking", id: String(booking._id) },
        correlationId: String(booking._id),
        idempotencyKey: `scheduled_pool_available:${booking._id}:${profile._id}`,
      });
      if (io) {
        emitJobsChanged(io, profile._id, {
          action: "scheduled_pool_available",
          bookingId: String(booking._id),
        });
      }
    } catch (error) {
      console.warn(
        `[SCHEDULED_POOL_NOTIFY] technician=${profile._id} booking=${booking._id} failed: ${error.message}`
      );
    }
  });
};

/**
 * Unifies the logic for matching and broadcasting a booking to technicians.
 * Used by both Booking Creation (single) and Checkout (cart).
 *
 * @param {string} bookingId - The ID of the booking to process
 * @param {Object} io - Socket.io instance for real-time notifications
 * @param {string} [traceId] - Optional trace ID for end-to-end tracking
 */
// Bumped whenever a booking is (re)matched: created, released, re-broadcast,
// re-assigned. GPS-triggered technician scans use it to skip work when no
// booking changed since their last scan (see technicianLocation.js).
let openJobsVersion = 0;
let openJobsChangedAt = Date.now();
export const getOpenJobsVersion = () => openJobsVersion;
export const markOpenJobsChanged = () => {
  openJobsVersion += 1;
  openJobsChangedAt = Date.now();
};
export const getOpenJobsChangedAt = () => openJobsChangedAt;

export const matchAndBroadcastBooking = async (bookingId, io, traceId) => {
  markOpenJobsChanged();
  const trc = traceId || `trc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const matchStartTime = Date.now();
  
  recordMetric(METRIC_KEYS.MATCHING_STARTED);
  
  // 🔒 MATCHING LEASE — prevents duplicate matching for same booking across workers
  // Uses the same lease pattern as bookingCron.js for consistency
  const leaseClaimed = await ServiceBooking.findOneAndUpdate(
    {
      _id: bookingId,
      $or: [{ matchingLeaseUntil: null }, { matchingLeaseUntil: { $lte: new Date() } }],
    },
    { $set: { matchingLeaseUntil: new Date(Date.now() + MATCH_LEASE_TTL_MS), matchingLeaseOwner: trc } },
    { returnDocument: "after", select: "_id matchingLeaseOwner" }
  );
  
  if (!leaseClaimed) {
    recordMetric(METRIC_KEYS.MATCHING_LEASE_CONFLICT);
    console.log(`🔒 [MATCH LEASE] Booking ${bookingId} already being matched by another worker, skipping`);
    return {
      success: true,
      count: 0,
      outcome: "MATCH_IN_PROGRESS",
      retryable: true,
      message: "Matching already in progress",
    };
  }
  
  recordMetric(METRIC_KEYS.MATCHING_LEASE_ACQUIRED);

  // Heartbeat: extend the lease between expensive stages without hiding the
  // work duration. A crash still releases via TTL.
  const extendMatchLease = async (stage) => {
    const res = await ServiceBooking.updateOne(
      { _id: bookingId, matchingLeaseOwner: trc },
      { $set: { matchingLeaseUntil: new Date(Date.now() + MATCH_LEASE_TTL_MS) } }
    ).catch(() => null);
    if (res && res.matchedCount === 0) {
      console.warn(`⚠️ [MATCH LEASE] Lost lease before stage=${stage} booking=${bookingId} trace=${trc}`);
    }
    return Boolean(res && res.matchedCount > 0);
  };
  
  let matchThrew = false;
  try {
    const booking = await ServiceBooking.findById(bookingId);
    if (!booking) {
      console.error(`❌ matchAndBroadcastBooking: Booking ${bookingId} not found`);
      recordMetric(METRIC_KEYS.MATCHING_ERROR);
      return { success: false, count: 0, outcome: "BOOKING_NOT_FOUND", retryable: false, message: "Booking not found" };
    }

    if (!["pending", "broadcasted"].includes(normalizeBookingStatus(booking.status))) {
      // Already processed or cancelled — terminal, never retry the outbox row.
      return {
        success: false,
        count: 0,
        outcome: "BOOKING_NOT_DISPATCHABLE",
        retryable: false,
        message: `Booking status is ${booking.status}`,
      };
    }

    if (booking.bookingType === "schedule" && booking.scheduledPool?.enabled === true) {
      notifyScheduledPoolEntry({ booking, io }).catch((error) => {
        console.warn(`[SCHEDULED_POOL_NOTIFY] booking=${bookingId} failed: ${error.message}`);
      });
      return {
        success: true,
        count: 0,
        outcome: "SCHEDULED_POOL",
        retryable: false,
        message: "Booking is in the scheduled job pool",
      };
    }

    if (isBookingPastAutoCancel(booking)) {
      return {
        success: false,
        count: 0,
        outcome: "BOOKING_EXPIRED",
        retryable: false,
        message: "Booking auto-cancel deadline has passed",
      };
    }

    // Scheduled offers only enter dispatch inside their lead window. The
    // re-broadcast cron retries pending bookings once the window opens.
    if (!isDispatchWindowOpen(booking)) {
      return {
        success: true,
        count: 0,
        outcome: "DISPATCH_NOT_DUE",
        retryable: false,
        message: "Scheduled dispatch window has not opened yet",
      };
    }

    const service = await Service.findById(booking.serviceId);
    if (!service) {
      console.error(`❌ matchAndBroadcastBooking: Service ${booking.serviceId} not found`);
      return { success: false, count: 0, outcome: "SERVICE_NOT_FOUND", retryable: false, message: "Service not found" };
    }

    // Resolve Location for Matching
    // Booking now has 'location' GeoJSON and 'addressSnapshot'
    // We prioritize the GeoJSON coordinates.
    let latitude, longitude;

    if (booking.location && booking.location.coordinates) {
      // GeoJSON is [lng, lat]
      longitude = booking.location.coordinates[0];
      latitude = booking.location.coordinates[1];
    } else if (booking.addressSnapshot) {
      latitude = booking.addressSnapshot.latitude;
      longitude = booking.addressSnapshot.longitude;
    }

    if ((latitude === undefined || latitude === null) || (longitude === undefined || longitude === null)) {
      console.error(`❌ matchAndBroadcastBooking: No coordinates for booking ${bookingId}. Location:`, JSON.stringify(booking.location), "Snapshot:", JSON.stringify(booking.addressSnapshot));
      return { success: false, count: 0, outcome: "INVALID_BOOKING_LOCATION", retryable: false, message: "No coordinates for booking" };
    }

    // 0. Check Service Availability at Customer Location
    let targetDistrictId = booking.districtId;
    if (!targetDistrictId && booking.cityZoneId) {
      const zone = await CityZone.findById(booking.cityZoneId).select("operationalCityId").lean();
      if (zone?.operationalCityId) targetDistrictId = zone.operationalCityId;
    }
    if (!targetDistrictId && Number.isFinite(latitude) && Number.isFinite(longitude)) {
      const city = await resolveOperationalCityFromCoordinates(latitude, longitude);
      if (city?._id) targetDistrictId = city._id;
    }

    console.log(`\n======================================================================`);
    console.log(`🎯 [JOB MATCHING & BROADCAST PIPELINE] traceId=${trc}`);
    console.log(`   🆔 Booking ID: ${bookingId}`);
    console.log(`   🛠 Service: ${service.serviceName || booking.serviceId} (ID: ${booking.serviceId})`);
    console.log(`   📍 Customer GPS: [${longitude}, ${latitude}]`);
    console.log(`   🏢 District ID: ${targetDistrictId || "N/A"} | Zone ID: ${booking.cityZoneId || "N/A"}`);
    console.log(`   📏 Max Search Radius: 10 KM (10,000 meters)`);

    const avail = await resolveServiceAvailability({
      serviceId: booking.serviceId,
      districtId: targetDistrictId,
      cityZoneId: booking.cityZoneId,
    });

    if (!avail.available) {
      console.log(`⚠️ matchAndBroadcastBooking: Service ${booking.serviceId} unavailable at customer location (${avail.reason || avail.code})`);
      console.log(`======================================================================\n`);
      return {
        success: false,
        count: 0,
        outcome: "SERVICE_UNAVAILABLE",
        retryable: false,
        message: `Service unavailable at customer location (${avail.reason || avail.code})`,
      };
    }

    const eligibilityContext = {
      jobDistrictId: targetDistrictId ? String(targetDistrictId) : null,
      jobZoneId: booking.cityZoneId ? String(booking.cityZoneId) : null,
      serviceAvailability: avail,
      traceId: trc,
    };

    // 1. Find Technicians (prefilter at platform-max ceiling; the
    // per-technician effective radius gates authoritatively below).
    const isScheduledBooking = booking.bookingType === "schedule";
    const bookingAddress = {
      ...(booking.addressSnapshot || {}),
      latitude: booking.addressSnapshot?.latitude ?? booking.location?.coordinates?.[1],
      longitude: booking.addressSnapshot?.longitude ?? booking.location?.coordinates?.[0],
    };
    const eligibleTechnicians = await findEligibleTechniciansForService({
      serviceId: booking.serviceId,
      address: bookingAddress,
      radiusMeters: MAX_PREFILTER_RADIUS_M,
      enableGeo: !isScheduledBooking,
      limit: isScheduledBooking ? SCHEDULED_CANDIDATE_CAP : MATCH_CANDIDATE_LIMIT,
      bookingType: booking.bookingType,
      cityZoneId: booking.cityZoneId,
    });

    await extendMatchLease("prefilter");

    let technicianIds = eligibleTechnicians.map((t) => (t?._id ?? t).toString());

    recordMetric(METRIC_KEYS.TECHS_FOUND, technicianIds.length);

    if (technicianIds.length === 0) {
      console.log(`   ⚠️ [RADIUS SCAN] 0 technicians found within 10 km of customer GPS [${longitude}, ${latitude}] for Booking ${bookingId}`);
      let noFreshGps = false;
      let noSkilledTechnicians = false;
      let noOnlineTechnicians = false;
      let staleOnlineCount = 0;
      try {
        const sampleTechs = await TechnicianProfile.find({
          workStatus: "approved",
          "availability.isOnline": true,
          "location.coordinates.0": { $type: "number" },
        }).select("_id location skills primaryDistrictId cityZoneId locationUpdatedAt").limit(5).lean();

        if (sampleTechs.length > 0) {
          console.log(`   📍 Distances of online technicians to Customer GPS [${longitude}, ${latitude}]:`);
          for (const st of sampleTechs) {
            const sCoords = st.location.coordinates;
            const dist = haversineMeters({ latitude, longitude }, { latitude: sCoords[1], longitude: sCoords[0] });
            const status = dist <= 10000 ? "✅ WITHIN" : "❌ EXCEEDS";
            const gps = getGpsState(st, "BROADCAST");
            console.log(`      • Tech ${st._id}: GPS [${sCoords[0]}, ${sCoords[1]}] | Distance: ${(dist / 1000).toFixed(2)} km (${Math.round(dist)}m) -> ${status} 10 km radius limit | GPS ${gps.reason || "FRESH"} (${gps.ageSeconds ?? "?"}s)`);
          }
        } else {
          console.log(`   ℹ️ No online approved technicians found in the system.`);
        }

        const cutoff = stalenessCutoff();
        const serviceSkill = {
          "skills.serviceId": { $in: [booking.serviceId, String(booking.serviceId)] },
        };
        const onlineBase = {
          workStatus: "approved",
          profileComplete: true,
          trainingCompleted: true,
          "availability.isOnline": true,
          ...serviceSkill,
        };
        const [skilledCount, onlineSkillCount, freshOnlineCount] = await Promise.all([
          TechnicianProfile.countDocuments({
            workStatus: "approved",
            ...serviceSkill,
          }),
          TechnicianProfile.countDocuments(onlineBase),
          TechnicianProfile.countDocuments({
            ...onlineBase,
            "location.coordinates.0": { $type: "number" },
            "location.coordinates.1": { $type: "number" },
            locationUpdatedAt: { $gte: cutoff },
          }),
        ]);
        noSkilledTechnicians = skilledCount === 0;
        noOnlineTechnicians = !noSkilledTechnicians && onlineSkillCount === 0;
        noFreshGps = !noSkilledTechnicians && !noOnlineTechnicians && freshOnlineCount === 0;
        staleOnlineCount = Math.max(0, onlineSkillCount - freshOnlineCount);
        if (noFreshGps) {
          recordMetric(METRIC_KEYS.TECHS_FILTERED_GPS_STALE, staleOnlineCount);
        }
      } catch (e) {}
      console.log(`======================================================================\n`);
      return {
        success: true,
        count: 0,
        outcome: "NO_ELIGIBLE_TECHNICIANS",
        retryable: false,
        stage: "prefilter",
        reason: noSkilledTechnicians
          ? "NO_SKILLED_TECHNICIANS"
          : noOnlineTechnicians
            ? "NO_ONLINE_TECHNICIANS"
            : noFreshGps
              ? "NO_FRESH_GPS"
              : undefined,
        reasonTally: noSkilledTechnicians
          ? { NO_SKILLED_TECHNICIANS: 1 }
          : noOnlineTechnicians
            ? { NO_ONLINE_TECHNICIANS: 1 }
            : noFreshGps
              ? { GPS_STALE: staleOnlineCount }
              : undefined,
        message: noSkilledTechnicians
          ? "No approved technicians have this service skill"
          : noOnlineTechnicians
            ? "No online technicians have this service skill"
            : noFreshGps
              ? "No online technicians with fresh GPS"
              : "No technicians found",
      };
    }

    // 🏘 ZONE FILTER — only technicians in the same zone as the booking
    if (booking.cityZoneId) {
      technicianIds = await filterByBookingZone(technicianIds, bookingId);
      if (technicianIds.length === 0) {
        console.log(`⚠️ No technicians in zone for booking ${bookingId}`);
        recordMetric(METRIC_KEYS.TECHS_FILTERED_ZONE);
        return {
          success: true,
          count: 0,
          outcome: "NO_ELIGIBLE_TECHNICIANS",
          retryable: false,
          stage: "zone",
          message: "No technicians in your zone",
        };
      }
      recordMetric(METRIC_KEYS.TECHS_FILTERED_ZONE, technicianIds.length);
    }

    await extendMatchLease("zone");

    // Declined offers stay suppressed for the booking (default) so a
    // re-broadcast cannot spam technicians who already said no.
    if (isScheduledBooking) {
      const rejectedFilter = { bookingId: booking._id, status: "rejected" };
      if (REOFFER_DECLINED_AFTER_MINUTES > 0) {
        rejectedFilter.respondedAt = {
          $gte: new Date(Date.now() - REOFFER_DECLINED_AFTER_MINUTES * 60 * 1000),
        };
      }
      const rejected = await JobBroadcast.find(rejectedFilter)
        .select("technicianId")
        .lean();
      if (rejected.length) {
        const rejectedSet = new Set(rejected.map((r) => String(r.technicianId)));
        technicianIds = technicianIds.filter((id) => !rejectedSet.has(String(id)));
      }
    }

    // Hard slot guard: never offer a scheduled slot to a technician who
    // already holds it, and never offer instant work during a committed slot.
    if (technicianIds.length) {
      const slotQuery = {
        technicianId: { $in: technicianIds.map((id) => new mongoose.Types.ObjectId(id)) },
        active: true,
      };
      if (isScheduledBooking && booking.slotKey) {
        slotQuery.slotKey = booking.slotKey;
      } else {
        const now = new Date();
        slotQuery.slotStartAt = { $lte: now };
        slotQuery.slotEndAt = { $gt: now };
      }
      const busySlotTechIds = await TechnicianSlot.find(slotQuery)
        .distinct("technicianId");
      if (busySlotTechIds.length) {
        const busy = new Set(busySlotTechIds.map(String));
        technicianIds = technicianIds.filter((id) => !busy.has(String(id)));
        if (!technicianIds.length) {
          return {
            success: true,
            count: 0,
            outcome: "NO_ELIGIBLE_TECHNICIANS",
            retryable: false,
            stage: "slot_conflict",
            message: "All matching technicians already hold this slot",
          };
        }
      }
    }

    // Load full profiles and queues for candidates
    const [techProfiles, queueMap, kycDocs] = await Promise.all([
      TechnicianProfile.find({ _id: { $in: technicianIds } })
        .select("_id userId location serviceBaseLocation locationUpdatedAt workStatus profileComplete trainingCompleted availability notificationPreferences skills primaryDistrictId primaryCityId enabledDistrictIds allowedCityIds cityZoneId enabledCityZoneIds serviceRadiusKm")
        .lean(),
      loadCommittedQueues(technicianIds),
      TechnicianKyc.find({ technicianId: { $in: technicianIds } })
        .select("technicianId verificationStatus bankVerified bankVerificationStatus kycVerified")
        .lean(),
    ]);
    const profileById = new Map(techProfiles.map((t) => [String(t._id), t]));
    eligibilityContext.kycByTechId = new Map(kycDocs.map((k) => [String(k.technicianId), k]));
    // One Redis MGET for every candidate's last ping instead of one GET each.
    // Scheduled offers don't read GPS, so skip the call for them. If Redis is
    // down the map is empty and each candidate falls back to its own lookup.
    const redisPingByTechId = isScheduledBooking ? null : await getTechLastPings(technicianIds);
    // Build userId map for correct room targeting
    const techUserIds = new Map(techProfiles.map((t) => [String(t._id), String(t.userId)]));

    let offerRows = [];
    const validCandidateIds = [];
    const candidateReasons = {};
    const bumpReason = (reason) => {
      candidateReasons[reason] = (candidateReasons[reason] || 0) + 1;
    };

    // Bounded concurrency: availability and booking context are resolved once
    // above and shared; each candidate still gets the full authoritative gate.
    const evaluations = await mapWithConcurrency(
      technicianIds,
      MATCH_EVAL_CONCURRENCY,
      async (techId) => {
        const techProfile = profileById.get(String(techId));
        const hasOrigin = Boolean(
          techProfile?.serviceBaseLocation?.coordinates ||
          techProfile?.location?.coordinates
        );
        if (!techProfile || (!hasOrigin && !isScheduledBooking)) {
          bumpReason("MISSING_LOCATION");
          matchDebugLog(`REJECT TECHNICIAN`, JSON.stringify({
            technicianId: techId,
            bookingId: booking._id,
            reasons: ["MISSING_LOCATION"]
          }));
          return null;
        }

        const eligibility = await evaluateTechnicianEligibility({
          technician: techProfile,
          booking,
          mode: "BROADCAST",
          context: redisPingByTechId && redisPingByTechId.size > 0
            ? { ...eligibilityContext, redisPingMs: redisPingByTechId.get(String(techId)) ?? null }
            : eligibilityContext,
        });

        if (!eligibility.eligible) {
          for (const reason of eligibility.reasons) bumpReason(reason);
          matchDebugLog(`REJECT TECHNICIAN`, JSON.stringify({
            technicianId: techId,
            bookingId: booking._id,
            reasons: eligibility.reasons
          }));
          recordMetric(METRIC_KEYS.TECHS_FILTERED_OTHER);
          return null;
        }
        recordMetric(METRIC_KEYS.TECHS_ELIGIBLE);

        const feasibility = evaluateJobFeasibility({
          techLocation: getTechnicianOrigin(techProfile, booking.bookingType)?.location || null,
          candidateJob: booking,
          queue: queueMap.get(String(techId)),
        });

        if (!feasibility.feasible) {
          bumpReason(feasibility.reason || "FEASIBILITY_FAILED");
          matchDebugLog(`REJECT TECHNICIAN`, JSON.stringify({
            technicianId: techId,
            bookingId: booking._id,
            reasons: [feasibility.reason || "FEASIBILITY_FAILED"]
          }));
          recordMetric(METRIC_KEYS.TECHS_FILTERED_FEASIBILITY);
          return null;
        }

        return { techId, eligibility, feasibility };
      }
    );

    for (const evaluated of evaluations) {
      if (!evaluated) continue;
      offerRows.push({
        bookingId: booking._id,
        technicianId: evaluated.techId,
        distanceAtOffer: evaluated.eligibility.details.distanceMeters,
        feasibilitySnapshot: evaluated.feasibility,
      });
      validCandidateIds.push(evaluated.techId);
    }

    technicianIds = validCandidateIds;

    // Per-technician scheduled caps: active offers and accepted jobs today.
    if (isScheduledBooking && technicianIds.length) {
      const now = new Date();
      const targetDay = booking.scheduledAt ? new Date(booking.scheduledAt) : now;
      const dayStart = startOfBusinessDayUtc(targetDay);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      const [activeOfferCounts, dailyCounts] = await Promise.all([
        JobBroadcast.aggregate([
          {
            $match: {
              technicianId: { $in: technicianIds.map((id) => new mongoose.Types.ObjectId(id)) },
              bookingId: { $ne: booking._id },
              status: "sent",
              expiresAt: { $gt: now },
            },
          },
          { $group: { _id: "$technicianId", count: { $sum: 1 } } },
        ]),
        TechnicianSlot.aggregate([
          {
            $match: {
              technicianId: { $in: technicianIds.map((id) => new mongoose.Types.ObjectId(id)) },
              active: true,
              slotStartAt: { $gte: dayStart, $lt: dayEnd },
            },
          },
          { $group: { _id: "$technicianId", count: { $sum: 1 } } },
        ]),
      ]);
      const activeOfferMap = new Map(activeOfferCounts.map((r) => [String(r._id), r.count]));
      const dailyMap = new Map(dailyCounts.map((r) => [String(r._id), r.count]));
      const offerById = new Map(offerRows.map((o) => [String(o.technicianId), o]));
      const cappedIds = technicianIds.filter((id) => {
        const prefs = profileById.get(String(id))?.notificationPreferences || {};
        const maxOffers = prefs.maxActiveScheduledOffers ?? 5;
        const maxDaily = prefs.maxScheduledJobsPerDay ?? MAX_SCHEDULED_JOBS_PER_DAY_DEFAULT;
        return (activeOfferMap.get(String(id)) || 0) < maxOffers
          && (dailyMap.get(String(id)) || 0) < maxDaily;
      });
      if (cappedIds.length !== technicianIds.length) {
        console.log(`📊 [TRACE] ${trc} SCHEDULED_CAPS bookingId=${bookingId} dropped=${technicianIds.length - cappedIds.length}`);
      }
      technicianIds = cappedIds;
      offerRows = cappedIds.map((id) => offerById.get(String(id))).filter(Boolean);
    }

    let waveKeepIds = null;
    if (isWaveBooking(booking) && technicianIds.length > 0) {
      const ringM = getWaveMaxDistanceMeters(booking);
      const offerById = new Map(offerRows.map((o) => [String(o.technicianId), o]));
      const distOf = (id) => {
        const d = offerById.get(String(id))?.distanceAtOffer;
        return Number.isFinite(d) ? d : Infinity;
      };
      const byDistance = [...technicianIds].sort((a, b) => distOf(a) - distOf(b));
      const inWave = byDistance.filter((id, idx) => distOf(id) <= ringM || idx < WAVE_MIN_TECHS);
      if (inWave.length < byDistance.length) {
        console.log(`🌊 [TRACE] ${trc} WAVE bookingId=${bookingId} ring=${Math.round(ringM)}m offered=${inWave.length}/${byDistance.length}`);
        scheduleNextWave(bookingId, booking, io);
      }
      // Technicians from an earlier wave who still hold a live offer keep it
      // (not superseded) and are not notified again; only new ones are sent.
      const liveOffers = await JobBroadcast.find({
        bookingId: booking._id,
        technicianId: { $in: inWave.map((id) => new mongoose.Types.ObjectId(id)) },
        status: "sent",
        expiresAt: { $gt: new Date() },
      }).select("technicianId").lean();
      const liveSet = new Set(liveOffers.map((o) => String(o.technicianId)));
      waveKeepIds = inWave;
      const newIds = inWave.filter((id) => !liveSet.has(String(id)));
      if (newIds.length === 0) {
        console.log(`🌊 [TRACE] ${trc} WAVE_NO_NEW bookingId=${bookingId} live=${liveSet.size}`);
        return {
          success: true,
          count: 0,
          outcome: "WAVE_NO_NEW_TECHNICIANS",
          retryable: false,
          message: "Current offer wave already sent",
        };
      }
      technicianIds = newIds;
      offerRows = newIds.map((id) => offerById.get(String(id))).filter(Boolean);
    }

    console.log(`📊 [TRACE] ${trc} CANDIDATE_FUNNEL bookingId=${bookingId}`, JSON.stringify({
      candidates: evaluations.length,
      eligible: technicianIds.length,
      reasons: candidateReasons,
    }));

    await extendMatchLease("eligibility");

    if (technicianIds.length === 0) {
      console.log(`⏱ [TRACE] ${trc} NO_FEASIBLE_TECHS bookingId=${bookingId}`);
      // Only the worker that still owns the lease for the same slot may
      // expire offers; a concurrent reschedule/re-broadcast owns the newer
      // generation and must not be clobbered by this stale scan.
      const stillCurrent = await ServiceBooking.exists({
        _id: booking._id,
        matchingLeaseOwner: trc,
        scheduledAt: booking.scheduledAt || null,
      });
      if (stillCurrent) {
        await supersedeStaleOffers({
          bookingId: booking._id,
          keepTechnicianIds: [],
          reason: "rebroadcast_no_candidates",
        }).catch((err) =>
          console.warn(`[TRACE] ${trc} supersede offers failed: ${err.message}`)
        );
      }
      return {
        success: true,
        count: 0,
        outcome: "NO_ELIGIBLE_TECHNICIANS",
        retryable: false,
        stage: "eligibility",
        reasonTally: candidateReasons,
        message: "No feasible technicians",
      };
    }

    // 🤝 Offer audit rows — one bulkWrite for the whole candidate set
    await upsertTechnicianOffers({
      bookingId: booking._id,
      offers: offerRows,
      channel: "broadcast",
    });

    // 3. Create JobBroadcast Records + Update Booking Status + Create DispatchOutbox
    // All in a single transaction for atomicity.
    // NOTE: jobDataPayload is constructed BEFORE the transaction so the
    // DispatchOutbox rows inside the transaction can reference it (B-01 TDZ fix).
    const jobLocation = resolveBookingJobLocation(booking);
    const jobDataPayload = buildJobDispatchPayload({
      bookingId: booking._id,
      serviceId: service._id,
      serviceName: service.serviceName,
      serviceType: service.serviceType,
      description: service.description,
      duration: service.duration,
      durationMinutes: service.durationMinutes ?? booking.estimatedDurationMinutes ?? 60,
      quantity: Math.max(1, Math.floor(Number(booking.quantity) || 1)),
      ...buildJobScheduleFields(booking),
      customerName: jobLocation.customerName,
      customerMobile: jobLocation.customerMobile,
      baseAmount: booking.baseAmount,
      address: jobLocation.address,
      city: jobLocation.city,
      state: jobLocation.state,
      pincode: jobLocation.pincode,
      customerStatusLabel: booking.customerStatusLabel || null,
      ...buildTechnicianMoneyFields(booking),
    }, { latitude, longitude });
    const session = await mongoose.startSession();
    let broadcastMap = new Map();
    await extendMatchLease("transaction-start");
    
    try {
      await session.withTransaction(async () => {
        // 3b FIRST. Update Booking Status
        // H25: guarded claim — the booking must still be unassigned and
        // dispatchable. Without the filter, a booking accepted/cancelled/
        // expired between the eligibility scan and this transaction would be
        // flipped back to broadcasted AND technicians notified for a dead
        // job. On a miss NOTHING else is written (no broadcast flips, no
        // outbox rows) and section 4 is skipped: no notify without claim.
        const bookingClaim = await ServiceBooking.updateOne(
          {
            _id: booking._id,
            status: { $in: ["pending", "broadcasted"] },
            technicianId: null,
            matchingLeaseOwner: trc,
            scheduledAt: booking.scheduledAt || null,
          },
          {
            $set: { status: "broadcasted", broadcastedAt: new Date(), assignmentStatus: "broadcasted" },
            $inc: { activeBroadcastVersion: 1, version: 1 },
          },
          { session }
        );
        // Set on the final committed attempt (withTransaction re-runs this
        // whole callback on transient errors, overwriting the flag each
        // time, so it always reflects the attempt that actually committed).
        session.__broadcastClaimLost = (bookingClaim.matchedCount || 0) === 0;
        if (session.__broadcastClaimLost) return;

        // 3a. Create/update JobBroadcast records
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const bulkOps = technicianIds.map(technicianId => ({
          updateOne: {
            filter: { bookingId: booking._id, technicianId },
            update: { 
              status: "sent", 
              expiresAt,
              purgeAt: offerPurgeAt(expiresAt),
              $inc: { version: 1 },
            },
            upsert: true
          }
        }));
        await JobBroadcast.bulkWrite(bulkOps, { session });

        // 3c. Create DispatchOutbox entries for FCM retry (inside transaction)
        // Use version from JobBroadcast after bulkWrite
        const broadcastRows = await JobBroadcast.find({
          bookingId: booking._id,
          technicianId: { $in: technicianIds },
        }).select("_id version technicianId").session(session).lean();
        
        broadcastMap = new Map(
          broadcastRows.map(b => [b.technicianId ? b.technicianId.toString() : "", b])
        );

        // Idempotent outbox enqueue: $setOnInsert upsert scoped to the live
        // (pending/inflight) window of the partial unique index. A retried
        // broadcast must NEVER throw inside the transaction — even a caught
        // duplicate-key aborts the txn server-side, and committing an aborted
        // txn makes withTransaction retry forever (P1 root cause).
        const outboxOps = technicianIds.map((techId) => {
          const b = broadcastMap.get(String(techId));
          const techOffer = offerRows.find(
            (offer) => String(offer.technicianId) === String(techId)
          );
          const distanceMeters =
            techOffer?.distanceAtOffer != null
              ? Math.round(techOffer.distanceAtOffer)
              : null;
          const effectiveRadiusMeters = getEffectiveRadiusMeters(
            profileById.get(String(techId))
          );
          return {
            updateOne: {
              filter: {
                bookingId: booking._id,
                technicianId: techId,
                kind: "job_new",
                status: { $in: ["pending", "inflight"] },
              },
              update: {
                $setOnInsert: {
                  bookingId: booking._id,
                  technicianId: techId,
                  kind: "job_new",
                  broadcastId: b?._id || null,
                  version: b?.version || 1,
                  payload: {
                    ...buildJobDispatchPayload(jobDataPayload, {
                      latitude,
                      longitude,
                      distanceMeters,
                      effectiveRadiusMeters,
                    }),
                    traceId: trc,
                  },
                  status: "pending",
                  nextAttemptAt: new Date(),
                },
              },
              upsert: true,
            },
          };
        });
        if (outboxOps.length) {
          await DispatchOutbox.bulkWrite(outboxOps, { session, ordered: false });
        }

        // Drop offers for technicians who are no longer candidates. Their
        // old broadcasts become stale, so the dispatch worker skips them
        // instead of delivering a dead job after the re-broadcast.
        await supersedeStaleOffers({
          bookingId: booking._id,
          keepTechnicianIds: waveKeepIds || technicianIds,
          session,
          reason: "superseded_by_rebroadcast",
        });
      });
    } finally {
      await session.endSession();
    }

    // H25: no durable claim → no notifications. The booking was assigned,
    // cancelled, or expired between the eligibility scan and the commit;
    // emitting job:new now would hand technicians a valid-looking offer
    // for a dead job (their accept would only 409). The outbox worker
    // independently skips non-dispatchable bookings as a second layer.
    if (session.__broadcastClaimLost) {
      console.log(`📭 [TRACE] ${trc} BROADCAST_CLAIM_LOST bookingId=${bookingId} — skipping notify`);
      return {
        success: true,
        count: 0,
        outcome: "BROADCAST_CLAIM_LOST",
        retryable: false,
        message: "Booking no longer dispatchable",
      };
    }

    recordMetric(METRIC_KEYS.BROADCAST_CREATED, technicianIds.length);
    recordHistogram(METRIC_KEYS.MATCHING_LATENCY_MS, Date.now() - matchStartTime);

    // DispatchOutbox is the single delivery path for socket + push. The
    // worker reserves the dedupe key once, preventing direct/outbox double
    // emits and keeping the payload identical across retries.
    wakeDispatchWorker();
    console.log(`📤 [TRACE] ${trc} DISPATCH_OUTBOX_COMMITTED bookingId=${bookingId} techCount=${technicianIds.length}`);
    recordMetric(METRIC_KEYS.OUTBOX_CREATED, technicianIds.length);

    // 📍 Cursor bump for every matched technician (Socket Analysis Fix #5)
    try {
      await TechnicianProfile.updateMany(
        { _id: { $in: technicianIds } },
        { $set: { lastJobsChangeAt: new Date() } }
      );
      // 🛰 Push: every matched tech's feed changed (anti-polling fix).
      technicianIds.forEach((techId) => {
        const userId = techUserIds.get(String(techId));
        emitJobsChanged(io, techId, { userId });
      });
    } catch (e) {
      console.error("❌ matchAndBroadcastBooking: cursor bump failed:", e.message);
    }

    console.log(`🚀 [TRACE] ${trc} MATCH_SUCCESS bookingId=${bookingId} techCount=${technicianIds.length}`);
    technicianIds.forEach((tid, i) => {
      const offer = offerRows.find(o => String(o.technicianId) === String(tid));
      const distanceLabel = offer?.distanceAtOffer != null
        ? `${(offer.distanceAtOffer / 1000).toFixed(2)} km (${Math.round(offer.distanceAtOffer)}m)`
        : "within service area";
      console.log(`   [${i + 1}] Tech ${tid} -> Distance: ${distanceLabel}`);
    });
    console.log(`======================================================================\n`);
    return {
      success: true,
      count: technicianIds.length,
      outcome: "BROADCASTED",
      retryable: false,
      reasonTally: candidateReasons,
    };

  } catch (error) {
    matchThrew = true;
    console.error("❌ matchAndBroadcastBooking Error:", error);
    recordMetric(METRIC_KEYS.MATCHING_ERROR);
    return {
      success: false,
      count: 0,
      outcome: "MATCH_ERROR",
      retryable: true,
      error: error.message,
    };
  } finally {
    // 🔓 Release matching lease (and record that a full matching run finished)
    await ServiceBooking.updateOne(
      { _id: bookingId, matchingLeaseOwner: trc },
      {
        $set: {
          matchingLeaseUntil: null,
          matchingLeaseOwner: null,
          ...(matchThrew ? {} : { initialMatchAt: new Date() }),
        },
      }
    ).catch(() => {});
  }
};
