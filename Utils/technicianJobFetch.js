import mongoose from "mongoose";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import Service from "../Schemas/Service.js";

// F3: service + category details change rarely but were re-populated on every
// job-list request. Keep each service (with its category) for 60 s.
const SERVICE_CACHE_TTL_MS = 60 * 1000;
const serviceCache = new Map(); // serviceId -> { at, doc|null }
const attachCachedServices = async (bookings) => {
    const now = Date.now();
    const ids = [...new Set(bookings.map((b) => (b.serviceId ? String(b.serviceId) : null)).filter(Boolean))];
    const missing = ids.filter((id) => {
        const hit = serviceCache.get(id);
        return !hit || now - hit.at >= SERVICE_CACHE_TTL_MS;
    });
    if (missing.length) {
        const docs = await Service.find({ _id: { $in: missing } }).populate({ path: "categoryId" }).lean();
        const byId = new Map(docs.map((d) => [String(d._id), d]));
        for (const id of missing) serviceCache.set(id, { at: now, doc: byId.get(id) || null });
    }
    if (serviceCache.size > 2000) {
        for (const [key, value] of serviceCache) {
            if (now - value.at >= SERVICE_CACHE_TTL_MS) serviceCache.delete(key);
        }
    }
    for (const booking of bookings) {
        if (!booking.serviceId) continue;
        // Same shape populate produced: the service doc, or null if it no longer exists.
        booking.serviceId = serviceCache.get(String(booking.serviceId))?.doc ?? null;
    }
};
import { resolveOperationalCityFromCoordinates } from "./technicianMatching.js";
import { evaluateTechnicianEligibility, getTechnicianCoverageState } from "../Services/technicianEligibilityService.js";
import { checkTechnicianActivation } from "./technicianActivation.js";
import { getGpsState } from "./locationConfig.js";
import { getTechLastPing } from "./technicianGeo.js";
import { bookingDeadlineFilter } from "./bookingStatus.js";
import {
    buildJobScheduleFields,
    buildTechnicianMoneyFields,
    resolveBookingJobLocation,
} from "./jobPayload.js";

/**
 * Canonical technician job-feed fetch shared by REST (`my-jobs`) and Socket.IO
 * (`technician:get_jobs`). Returns both the job DTOs and explicit feed metadata
 * so clients can distinguish an empty area from ACCOUNT_OFFLINE /
 * ACCOUNT_NOT_ACTIVE / COVERAGE_PENDING / LOCATION_REQUIRED.
 */
export const fetchTechnicianJobsFeed = async (technicianProfileId) => {
    const techId = new mongoose.Types.ObjectId(technicianProfileId);

    // 1. Fetch current technician profile and state
    const technician = await TechnicianProfile.findById(technicianProfileId)
        .select("location locationUpdatedAt serviceBaseLocation availability notificationPreferences workStatus profileComplete trainingCompleted primaryDistrictId primaryCityId enabledDistrictIds allowedCityIds enabledCityZoneIds skills serviceRadiusKm")
        .lean();

    const coverage = getTechnicianCoverageState(technician);
    const baseMeta = {
        blocked: false,
        reason: null,
        message: null,
        coveragePending: coverage.coveragePending,
        coverageStatus: coverage.status,
        allowedDistrictCount: coverage.allowedDistrictCount,
        allowedZoneCount: coverage.allowedZoneCount,
    };
    const blockedFeed = (reason, message, extra = {}) => ({
        jobs: [],
        meta: {
            ...baseMeta,
            blocked: true,
            reason,
            message,
            ...extra,
        },
    });

    if (!technician) {
        return blockedFeed("ACCOUNT_NOT_ACTIVE", "Technician profile not found");
    }

    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
        return blockedFeed("ACCOUNT_NOT_ACTIVE", activation.message || "Your account is not active yet.");
    }

    if (!technician.availability?.isOnline) {
        return blockedFeed(
            "ACCOUNT_OFFLINE",
            "You are currently offline. Please go online to see and accept new jobs."
        );
    }

    if (coverage.coveragePending) {
        return blockedFeed(
            "COVERAGE_PENDING",
            "Your service area coverage is pending. Please contact support to enable your district and zone before receiving jobs.",
            { coveragePending: true, coverageStatus: "COVERAGE_PENDING" }
        );
    }

    // 2. Location validity & freshness gate (<= 90s for fetch).
    // A stable service base location is enough for scheduled offers; instant
    // offers are still filtered per-booking by the eligibility engine.
    let fetchRedisPing = null; // set only when the GPS gate below read it
    const baseCoords = technician.serviceBaseLocation?.coordinates;
    const hasBaseLocation = Array.isArray(baseCoords)
        && baseCoords.length === 2
        && Number.isFinite(baseCoords[0])
        && Number.isFinite(baseCoords[1]);
    if (!hasBaseLocation) {
        const techCoords = technician.location?.coordinates;
        if (!Array.isArray(techCoords) || techCoords.length < 2 || !Number.isFinite(techCoords[0]) || !Number.isFinite(techCoords[1])) {
            console.log(`[fetchJobsInternal] Tech ${technicianProfileId} has invalid/missing GPS coordinates. Hiding jobs.`);
            return blockedFeed(
                "LOCATION_REQUIRED",
                "Turn on location access so we can find jobs near you."
            );
        }

        const redisPingMs = await getTechLastPing(technicianProfileId);
        fetchRedisPing = { value: redisPingMs };
        const gps = getGpsState(technician, "FETCH", redisPingMs);
        if (!gps.valid) {
            console.log(`[fetchJobsInternal] Tech ${technicianProfileId} has invalid/missing GPS coordinates. Hiding jobs.`);
            return blockedFeed(
                "LOCATION_REQUIRED",
                "Turn on location access so we can find jobs near you."
            );
        }
        if (!gps.fresh) {
            console.log(`[fetchJobsInternal] Tech ${technicianProfileId} GPS is stale or missing timestamp (${technician.locationUpdatedAt || "none"}, reason=${gps.reason}, age=${gps.ageSeconds}s, threshold=${gps.thresholdSeconds}s). Hiding jobs.`);
            return blockedFeed(
                "LOCATION_REQUIRED",
                "Your location is out of date. Refresh your GPS to see nearby jobs."
            );
        }
    }

    // 3. Busy check: current work and accepted instant jobs hide instant offers.
    const activeJob = await ServiceBooking.findOne({
        technicianId: techId,
        $or: [
            { status: { $in: ["on_the_way", "reached", "in_progress"] } },
            { status: { $in: ["accepted", "ACCEPTED"] }, bookingType: "instant" },
        ],
    }).select("_id status bookingType");

    const kyc = await TechnicianKyc.findOne({ technicianId: techId })
        .select("verificationStatus bankVerified bankVerificationStatus kycVerified")
        .lean();

    // 4. Find active unexpired broadcasts
    const broadcasts = await JobBroadcast.find({
        technicianId: techId,
        status: { $in: ["sent"] },
        $or: [
            { expiresAt: { $gt: new Date() } },
            { expiresAt: { $exists: false }, createdAt: { $gt: new Date(Date.now() - 2 * 60 * 60 * 1000) } }
        ]
    }).select("bookingId createdAt expiresAt version").lean();

    if (!broadcasts.length) return { jobs: [], meta: baseMeta };

    const now = new Date();
    const activeSlots = await TechnicianSlot.find({
        technicianId: techId,
        active: true,
        slotEndAt: { $gt: now },
    }).select("slotKey slotStartAt slotEndAt role bookingId").lean();
    const committedSlotKeys = new Set(activeSlots.map((slot) => String(slot.slotKey)));
    const currentSlot = activeSlots.find(
        (slot) => new Date(slot.slotStartAt) <= now && new Date(slot.slotEndAt) > now
    );
    const backupBookingIds = new Set(
        activeSlots
            .filter((slot) => slot.role === "backup" && slot.bookingId)
            .map((slot) => String(slot.bookingId))
    );

    const bookingIds = broadcasts.map(b => b.bookingId);

    // 5. Query candidate unassigned bookings
    const bookings = await ServiceBooking.find({
        _id: { $in: bookingIds },
        $and: [
            {
                $or: [
                    {
                        status: { $in: ["pending", "broadcasted"] },
                        technicianId: null,
                        dispatchEligibleAt: { $not: { $gt: new Date() } },
                    },
                    {
                        _id: { $in: [...backupBookingIds].map((id) => new mongoose.Types.ObjectId(id)) },
                        status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
                    },
                ],
            },
            bookingDeadlineFilter(),
        ],
    })
        .populate([
            { path: "customerId", select: "fname lname mobileNumber" },
            { path: "addressId", select: "name phone addressLine city state pincode latitude longitude" },
        ])
        .sort({ createdAt: -1 })
        .lean();
    await attachCachedServices(bookings);

    const validJobs = [];
    // Per-request memos: this technician's district/zone, their Redis ping and
    // each service's availability are the same for every job in this list.
    const fetchGeoCache = new Map();
    const fetchAvailabilityCache = new Map();
    const broadcastByBookingId = new Map(broadcasts.map((br) => [String(br.bookingId), br]));

    for (const booking of bookings) {
        const bookingIdStr = String(booking._id);
        const isBackupOffer = backupBookingIds.has(bookingIdStr);

        // Backup offers start now, like instant ones.
        if (activeJob && (isBackupOffer || booking.bookingType !== "schedule")) {
            continue;
        }

        if (booking.bookingType === "schedule" &&
            technician.notificationPreferences?.scheduledOffersEnabled === false) {
            continue;
        }

        if (!isBackupOffer && booking.bookingType === "schedule" && booking.slotKey &&
            committedSlotKeys.has(String(booking.slotKey))) {
            continue;
        }
        if (booking.bookingType === "instant" && currentSlot) {
            continue;
        }

        // Use unified eligibility check for fetch mode (same as broadcast)
        const eligibility = await evaluateTechnicianEligibility({
            technician,
            booking: isBackupOffer ? { ...booking, technicianId: null } : booking,
            mode: "BROADCAST",
            context: {
                technicianKyc: kyc,
                techGeoCache: fetchGeoCache,
                availabilityCache: fetchAvailabilityCache,
                ...(fetchRedisPing ? { redisPingMs: fetchRedisPing.value } : {}),
            },
        });

        if (!eligibility.eligible) {
            console.log(`[fetchJobsInternal] 🚫 EXCLUDED job:`, {
                technicianId: String(techId),
                bookingId: bookingIdStr,
                reasons: eligibility.reasons,
                distanceMeters: eligibility.details.distanceMeters,
                effectiveRadiusMeters: eligibility.details.effectiveRadiusMeters,
            });
            continue;
        }

        // All checks passed -> Eligible for display in Jobs.jsx
        const distanceMeters = eligibility.details.distanceMeters;
        const distanceKm = distanceMeters != null ? (distanceMeters / 1000).toFixed(1) : null;
        const customerName = booking.addressSnapshot?.name ||
            (booking.customerId ? `${booking.customerId.fname || ''} ${booking.customerId.lname || ''}`.trim() : "Customer");

        const broadcastRow = broadcastByBookingId.get(bookingIdStr);
        const jobLocation = resolveBookingJobLocation(booking);

        validJobs.push({
            bookingId: booking._id,
            ...buildJobScheduleFields(booking),
            serviceName: booking.serviceId?.serviceName || "Service",
            serviceType: booking.serviceId?.serviceType || "General",
            description: booking.serviceId?.description || "",
            duration: booking.serviceId?.duration || "Flexible",
            quantity: Math.max(1, Math.floor(Number(booking.quantity) || 1)),
            customerName: customerName,
            customerMobile: booking.customerId?.mobileNumber || jobLocation.customerMobile || "",
            address: jobLocation.address,
            city: jobLocation.city,
            state: jobLocation.state,
            pincode: jobLocation.pincode,
            latitude: jobLocation.latitude,
            longitude: jobLocation.longitude,
            distanceStr: distanceKm != null ? `${distanceKm} km` : null,
            distanceKm: distanceKm != null ? Number(distanceKm) : null,
            distanceMeters: distanceMeters != null ? Math.round(distanceMeters) : null,
            jobRadiusKm: Number((eligibility.details.effectiveRadiusMeters / 1000).toFixed(1)),
            maxRadiusKm: Number((eligibility.details.effectiveRadiusMeters / 1000).toFixed(1)),
            maxAllowedMeters: eligibility.details.effectiveRadiusMeters,
            ...buildTechnicianMoneyFields(booking),
            service: booking.serviceId || null,
            faultProblem: booking.faultProblem,
            createdAt: booking.createdAt,
            broadcastedAt: booking.broadcastedAt,
            version: broadcastRow?.version || 1,
            expiresAt: broadcastRow?.expiresAt || null,
            isBackupOffer,
            bookingStatus: booking.status,
        });
    }

    if (validJobs.length > 0) {
        console.log(`[fetchJobsInternal] ✅ Found ${validJobs.length} eligible job(s) for tech ${techId}:`);
        validJobs.forEach((job, idx) => {
            console.log(`   📍 Job [${idx + 1}]: ID ${job.bookingId} (${job.serviceName}) | Distance: ${job.distanceStr} (Radius: ${job.jobRadiusKm} km limit)`);
        });
    } else {
        console.log(`[fetchJobsInternal] Returning 0 eligible jobs for tech ${techId}`);
    }
    return { jobs: validJobs, meta: baseMeta };
};

/**
 * Backward-compatible list-only wrapper. Prefer fetchTechnicianJobsFeed when
 * callers need the blocked/coverage metadata.
 */
export const fetchTechnicianJobsInternal = async (technicianProfileId) => {
    const { jobs } = await fetchTechnicianJobsFeed(technicianProfileId);
    return jobs;
};
