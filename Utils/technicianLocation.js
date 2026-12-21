import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import User from "../Schemas/User.js";
import TechnicianLocationHistory from "../Schemas/TechnicianLocationHistory.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import { broadcastPendingJobsToTechnician, getOpenJobsVersion } from "./technicianMatching.js";
import { geoAdd, setTechLastPing } from "./technicianGeo.js";
import { resolveZoneFromCoordinates } from "./resolveZoneFromCoordinates.js";
import { getDistrictFromCoordinates } from "../Services/districtService.js";
import { recordLocationUpdate } from "./socketMetrics.js";
import { evaluateTechnicianEligibility } from "../Services/technicianEligibilityService.js";
import { emitJobExpired, emitJobsChanged } from "./sendNotification.js";
import { emitCustomerLocationUpdate, haversineKm, estimateEtaMinutes } from "./customerRealtime.js";
import { emitAdminDashboardEvent } from "./adminRealtime.js";
import { SOCKET_EVENTS } from "./socketConstants.js";
import { STALENESS_SECONDS, normalizeCoordinates } from "./locationConfig.js";
import { writeAuditLog } from "./audit.js";

const STATIONARY_MONGO_WRITE_INTERVAL_MS = 20 * 1000;
const STATIONARY_HISTORY_INTERVAL_MS = 60 * 1000;
const lastHistoryWriteByTech = new Map();
const lastCustomerEmitByBooking = new Map();
const CUSTOMER_LOCATION_EMIT_INTERVAL_MS = 15 * 1000;
// Admin dashboard live GPS badge: throttled, movement-only notifications so a
// fleet of technicians cannot flood the privileged socket room.
const lastAdminLocationEmitByTech = new Map();
const ADMIN_LOCATION_EMIT_INTERVAL_MS = 60 * 1000;

// ⚡ GPS hot-path load shedding (behaviour-preserving):
// A stationary technician pings every ~5s. Zone/district resolution and the
// active-booking lookup cannot change while they stand still, so those Mongo
// reads run on a >10m move, or at most once per interval when stationary.
// Cached results are reused in between.
const STATIONARY_ZONE_REFRESH_MS = 60 * 1000;
const STATIONARY_ACTIVE_BOOKING_REFRESH_MS = CUSTOMER_LOCATION_EMIT_INTERVAL_MS;
const lastZoneResolveByTech = new Map(); // techId -> { at, districtId, zoneId }
const lastActiveBookingCheckByTech = new Map(); // techId -> at (ms)

// G3: re-check a technician's live offers after a real move (>100 m since the
// last re-check) or once a minute, instead of on every >10 m move.
const REVALIDATE_MIN_MOVE_M = 100;
const REVALIDATE_MAX_INTERVAL_MS = 60 * 1000;
const lastRevalidateByTech = new Map(); // techId -> { at, lat, lng }

const HISTORY_MIN_MOVE_M = 25;
const HISTORY_MOVING_INTERVAL_MS = 15 * 1000;
const lastHistoryPosByTech = new Map(); // techId -> { at, lat, lng }

// T3: a GPS-triggered job scan is skipped when the technician moved <200 m
// since their last scan AND no booking was (re)matched since then. A full
// scan still runs at least every 5 minutes, and every forced/restored scan.
const SCAN_SKIP_MAX_MOVE_M = 200;
const SCAN_FORCE_INTERVAL_MS = 5 * 60 * 1000;
const lastScanByTech = new Map(); // techId -> { at, lat, lng, jobsVersion }

const metersBetween = (lat1, lng1, lat2, lng2) => {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

// Technician card (name, mobile, photo, rating) sent with each customer
// live-tracking update. It was re-read with a populate every 15s per active
// job; keep it for 60s per technician instead.
const TRACKING_CARD_TTL_MS = 60 * 1000;
const trackingCardByTech = new Map(); // techId -> { at, card }
const getTechnicianTrackingCard = async (technicianProfileId) => {
    const key = String(technicianProfileId);
    const hit = trackingCardByTech.get(key);
    if (hit && Date.now() - hit.at < TRACKING_CARD_TTL_MS) return hit.card;
    const card = await TechnicianProfile.findById(technicianProfileId)
        .select("userId profileImage rating")
        .populate({ path: "userId", select: "fname lname mobileNumber" })
        .lean();
    trackingCardByTech.set(key, { at: Date.now(), card });
    return card;
};

// Throttle maps are keyed per technician/booking and were never cleared.
// Drop entries untouched for 30 min so long-running processes don't grow.
const THROTTLE_MAP_IDLE_MS = 30 * 60 * 1000;
const throttleMapSweeper = setInterval(() => {
    const cutoff = Date.now() - THROTTLE_MAP_IDLE_MS;
    const sweep = (map, getMs) => {
        for (const [key, value] of map) {
            if (getMs(value) < cutoff) map.delete(key);
        }
    };
    sweep(lastHistoryWriteByTech, (v) => v);
    sweep(lastCustomerEmitByBooking, (v) => v);
    sweep(lastAdminLocationEmitByTech, (v) => v);
    sweep(lastActiveBookingCheckByTech, (v) => v);
    sweep(lastZoneResolveByTech, (v) => v?.at || 0);
    sweep(trackingCardByTech, (v) => v?.at || 0);
    sweep(lastRevalidateByTech, (v) => v?.at || 0);
    sweep(lastCapturedAtByTech, (v) => v || 0);
    sweep(lastHistoryPosByTech, (v) => v?.at || 0);
    sweep(lastScanByTech, (v) => v?.at || 0);
}, 10 * 60 * 1000);
throttleMapSweeper.unref?.();

/**
 * Common logic to update technician location from HTTP or Socket.
 * Includes rate limiting, coordinate/accuracy/mock validation, Redis heartbeat,
 * throttled Mongo writes, and guarded auto-restore from `gps_stale`.
 *
 * @param {String} technicianProfileId
 * @param {Number} latitude
 * @param {Number} longitude
 * @param {Object} io - Socket.io instance
 * @param {String} [via] - "socket" (default) | "http" — for metrics
 * @param {Object} [options] - { accuracy, isMocked }
 * @returns {Object} result
 */
// Fix 4: newest app-side capture time seen per technician (optional
// `capturedAt` from the app). Pings captured earlier are ignored.
const lastCapturedAtByTech = new Map(); // techId -> capturedAt ms
const parseCapturedAt = (value) => {
    if (value == null || value === "") return null;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return Math.min(ms, Date.now()); // a fast phone clock can't block later pings
};

// Fix 3: one location update per technician at a time. A ping that arrives
// while one is running waits; if several wait, only the newest is processed
// and every waiter gets that result.
const locationUpdateQueueByTech = new Map(); // techId -> { pending: {args, promise, resolve, reject} | null }

export const handleLocationUpdate = (technicianProfileId, ...rest) => {
    const key = String(technicianProfileId);
    const entry = locationUpdateQueueByTech.get(key);
    if (!entry) {
        const fresh = { pending: null };
        locationUpdateQueueByTech.set(key, fresh);
        return runLocationQueue(key, fresh, [technicianProfileId, ...rest]);
    }
    if (entry.pending) {
        entry.pending.args = [technicianProfileId, ...rest];
        return entry.pending.promise;
    }
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    entry.pending = { args: [technicianProfileId, ...rest], promise, resolve, reject };
    return promise;
};

const runLocationQueue = async (key, entry, args) => {
    try {
        return await handleLocationUpdateOnce(...args);
    } finally {
        const next = entry.pending;
        if (next) {
            entry.pending = null;
            runLocationQueue(key, entry, next.args).then(next.resolve, next.reject);
        } else {
            locationUpdateQueueByTech.delete(key);
        }
    }
};

const handleLocationUpdateOnce = async (
    technicianProfileId,
    latitude,
    longitude,
    io,
    via = "socket",
    options = {}
) => {
    recordLocationUpdate(via);

    const capturedAt = parseCapturedAt(options?.capturedAt);
    if (capturedAt != null) {
        const techKey = String(technicianProfileId);
        const lastCaptured = lastCapturedAtByTech.get(techKey) || 0;
        if (capturedAt < lastCaptured) {
            return {
                success: true,
                locationUpdated: false,
                matchCalculation: false,
                memo: "Older ping ignored",
            };
        }
        lastCapturedAtByTech.set(techKey, capturedAt);
    }

    const coords = normalizeCoordinates(latitude, longitude, {
        accuracy: options?.accuracy,
        isMocked: options?.isMocked,
    });
    if (!coords.valid) {
        if (coords.reason === "MOCK_GPS_DETECTED") {
            await writeAuditLog({
                actor: technicianProfileId,
                actorRole: "Technician",
                action: "MOCK_GPS_DETECTED",
                targetType: "TechnicianProfile",
                targetId: technicianProfileId,
                reason: "Mock GPS location rejected on live ping",
                metadata: { via, latitude, longitude, accuracy: options?.accuracy ?? null },
            }).catch(() => {});
        }
        const err = new Error(
            coords.reason === "GPS_INACCURATE"
                ? `GPS accuracy (${coords.accuracy ?? "?"}m) exceeds ${coords.maxAccuracyMeters}m threshold`
                : coords.reason === "MOCK_GPS_DETECTED"
                    ? "Mock GPS locations are not permitted"
                    : "Invalid coordinates: latitude must be [-90,90], longitude [-180,180], and not (0,0)"
        );
        err.code = coords.reason || "INVALID_COORDINATES";
        err.statusCode = 400;
        err.details = {
            accuracy: coords.accuracy ?? null,
            maxAccuracyMeters: coords.maxAccuracyMeters ?? null,
        };
        throw err;
    }
    latitude = coords.latitude;
    longitude = coords.longitude;

    const profile = await TechnicianProfile.findById(technicianProfileId).select(
        "userId location locationUpdatedAt lastMatchingAt availability workStatus trainingCompleted profileComplete cityZoneId zoneMismatch currentDistrictId currentCityZoneId"
    );
    if (!profile) throw new Error("Technician profile not found");

    // A location/heartbeat ping updates coordinates and freshness ONLY.
    // Online status is owned exclusively by the explicit availability action
    // (go-online / go-offline), so an intentionally-offline technician never
    // flips online just by moving. The ONE exception is recovery from a
    // system-induced gps_stale offline: a fresh ping proves the app is active
    // again, so the technician is restored online automatically below ONLY if
    // all verification and account checks pass.
    let isOnlineNow = profile.availability?.isOnline === true;
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const techIdStr = String(technicianProfileId);

    const [oldLng, oldLat] = profile.location?.coordinates || [0, 0];

    // 1. Distance Gate (Moved > 10 meters)
    const toRad = deg => (deg * Math.PI) / 180;
    const R = 6371000; // meters
    const dLat = toRad(latitude - oldLat);
    const dLng = toRad(longitude - oldLng);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(oldLat)) * Math.cos(toRad(latitude)) *
        Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const dist = R * c;

    const neverUpdated = !profile.location || !Array.isArray(profile.location.coordinates) || profile.location.coordinates.length < 2;
    const significantMove = neverUpdated || dist > 10;
    const lastMongoUpdateMs = profile.locationUpdatedAt ? new Date(profile.locationUpdatedAt).getTime() : 0;
    const shouldWriteMongoFreshness =
        significantMove ||
        !lastMongoUpdateMs ||
        nowMs - lastMongoUpdateMs >= STATIONARY_MONGO_WRITE_INTERVAL_MS;

    // ♻️ Recover technicians that were auto-offlined for stale GPS. An
    // explicit go-offline, logout, KYC revoke, suspension, or training revoke
    // sets a non-restorable offlineReason, so only `gps_stale` can auto-restore.
    let restoredOnline = false;
    if (
        !isOnlineNow &&
        profile.availability?.offlineReason === "gps_stale" &&
        profile.workStatus === "approved" &&
        profile.trainingCompleted === true
    ) {
        const [userDoc, kycDoc] = await Promise.all([
            profile.userId
                ? User.findById(profile.userId).select("status").lean()
                : Promise.resolve(null),
            TechnicianKyc.findOne({ technicianId: technicianProfileId })
                .select("verificationStatus kycVerified bankVerified bankVerificationStatus")
                .lean(),
        ]);

        const userActive = !profile.userId || userDoc?.status === "Active";
        const kycApproved = Boolean(
            kycDoc && (kycDoc.verificationStatus === "approved" || kycDoc.kycVerified === true)
        );
        const bankApproved = Boolean(
            kycDoc && (kycDoc.bankVerified === true || kycDoc.bankVerificationStatus === "approved")
        );

        if (userActive && kycApproved && bankApproved) {
            await TechnicianProfile.updateOne(
                { _id: technicianProfileId, "availability.isOnline": false, "availability.offlineReason": "gps_stale" },
                {
                    $set: {
                        "availability.isOnline": true,
                        "availability.offlineReason": null,
                        "availability.offlineAt": null,
                        locationUpdatedAt: nowDate,
                        ...(significantMove ? { location: { type: "Point", coordinates: [longitude, latitude] } } : {}),
                    },
                }
            );
            isOnlineNow = true;
            restoredOnline = true;
            await writeAuditLog({
                actor: profile.userId || technicianProfileId,
                actorRole: "Technician",
                action: "TECHNICIAN_AUTO_RESTORED_ONLINE",
                targetType: "TechnicianProfile",
                targetId: technicianProfileId,
                before: {
                    isOnline: false,
                    offlineReason: profile.availability?.offlineReason || null,
                    offlineAt: profile.availability?.offlineAt || null,
                },
                after: {
                    isOnline: true,
                    offlineReason: null,
                    offlineAt: null,
                },
                reason: "Fresh GPS ping recovered technician from gps_stale offline",
                metadata: { via, latitude, longitude, accuracy: coords.accuracy },
            }).catch(() => {});
            console.log(`♻️ Tech ${technicianProfileId} restored online after fresh GPS ping (was gps_stale)`);
        }
    }

    // Store fresh ping timestamp in Redis on every ping (best-effort; non-blocking)
    setTechLastPing(technicianProfileId, nowMs).catch(() => {});

    if (!restoredOnline) {
        if (significantMove) {
            await TechnicianProfile.updateOne(
                { _id: technicianProfileId },
                {
                    location: {
                        type: "Point",
                        coordinates: [longitude, latitude],
                    },
                    locationUpdatedAt: nowDate,
                }
            );
            console.log(`📍 Tech ${technicianProfileId} moved ${dist.toFixed(1)}m. Location updated (online status unchanged).`);
        } else if (shouldWriteMongoFreshness) {
            // Throttled stationary freshness stamp (every ~20s) to cut MongoDB write load
            await TechnicianProfile.updateOne(
                { _id: technicianProfileId },
                { locationUpdatedAt: nowDate }
            );
        }
    }

    // 🗺 Redis GEO hot path — upsert position for sub-ms radius pre-filtering
    // during matching. Only online technicians participate in matching; an
    // intentionally-offline technician must stay out of the geo index even
    // though they keep pinging their location. Best-effort: never blocks.
    if (isOnlineNow) {
        geoAdd(technicianProfileId, longitude, latitude).catch(() => {});
    }

    // 🚕 CUSTOMER LIVE TRACKING — if this technician is on an active job,
    // forward the fresh ping to the customer's rooms (throttled). The customer
    // booking detail screen renders status + ETA from this without polling.
    const lastActiveCheck = lastActiveBookingCheckByTech.get(techIdStr) || 0;
    const shouldCheckActiveBooking =
        significantMove || nowMs - lastActiveCheck >= STATIONARY_ACTIVE_BOOKING_REFRESH_MS;
    if (isOnlineNow && shouldCheckActiveBooking) {
        lastActiveBookingCheckByTech.set(techIdStr, nowMs);
        try {
            const activeBooking = await ServiceBooking.findOne({
                technicianId: technicianProfileId,
                status: { $in: ["accepted", "on_the_way", "reached", "in_progress"] },
            })
                .select("_id customerId status addressSnapshot")
                .sort({ updatedAt: -1 })
                .lean();

            if (activeBooking) {
                const bookingKey = String(activeBooking._id);
                const lastEmit = lastCustomerEmitByBooking.get(bookingKey) || 0;
                if (significantMove || nowMs - lastEmit >= CUSTOMER_LOCATION_EMIT_INTERVAL_MS) {
                    lastCustomerEmitByBooking.set(bookingKey, nowMs);

                    const techForEvent = await getTechnicianTrackingCard(technicianProfileId);

                    const destLat = activeBooking.addressSnapshot?.latitude;
                    const destLng = activeBooking.addressSnapshot?.longitude;
                    const distanceKm =
                        destLat != null && destLng != null
                            ? haversineKm(latitude, longitude, destLat, destLng)
                            : null;

                    emitCustomerLocationUpdate({
                        io,
                        customerId: activeBooking.customerId,
                        bookingId: activeBooking._id,
                        technician: techForEvent,
                        location: { latitude, longitude },
                        status: activeBooking.status,
                        distanceKm,
                        etaMinutes: distanceKm != null ? estimateEtaMinutes(distanceKm) : null,
                        accuracy: coords.accuracy,
                        locationUpdatedAt: nowDate,
                    });
                }
            }
        } catch (customerEmitErr) {
            console.error("Customer location emit error:", customerEmitErr.message);
        }
    }

    // 🖥 ADMIN LIVE GPS — throttled movement notifications keep the dashboard's
    // online/GPS badges current without polling every technician row.
    if (isOnlineNow && (significantMove || restoredOnline)) {
        const lastAdminEmit = lastAdminLocationEmitByTech.get(techIdStr) || 0;
        if (restoredOnline || nowMs - lastAdminEmit >= ADMIN_LOCATION_EMIT_INTERVAL_MS) {
            lastAdminLocationEmitByTech.set(techIdStr, nowMs);
            emitAdminDashboardEvent(SOCKET_EVENTS.TECH_LOCATION_UPDATE, {
                technicianId: techIdStr,
                userId: profile.userId ? String(profile.userId) : null,
                isOnline: true,
                latitude,
                longitude,
                accuracy: coords.accuracy ?? null,
                locationUpdatedAt: nowDate.toISOString(),
                restoredOnline,
            });
        }
    }

    // 🏘 ZONE & DISTRICT RESOLUTION — resolve current physical district and zone from live GPS.
    // B-14: includeInactive so GPS inside a DEACTIVATED zone still records
    // that zone (truthful location state) instead of collapsing to null
    // (which is indistinguishable from outside-coverage). Inactive zones
    // never authorize dispatch — eligibility re-resolves live separately.
    try {
        const cachedZone = lastZoneResolveByTech.get(techIdStr);
        const shouldResolveZone =
            significantMove ||
            !cachedZone ||
            nowMs - cachedZone.at >= STATIONARY_ZONE_REFRESH_MS;

        let resolvedDistrictId;
        let resolvedZoneId;
        if (shouldResolveZone) {
            const { zone: currentZone } = await resolveZoneFromCoordinates(latitude, longitude, { includeInactive: true });
            resolvedDistrictId = currentZone?.operationalCityId || null;
            resolvedZoneId = currentZone?._id || null;

            if (!resolvedDistrictId) {
                const gpsDistrict = await getDistrictFromCoordinates(latitude, longitude);
                resolvedDistrictId = gpsDistrict?._id || null;
            }
            lastZoneResolveByTech.set(techIdStr, {
                at: nowMs,
                districtId: resolvedDistrictId,
                zoneId: resolvedZoneId,
            });
        } else {
            resolvedDistrictId = cachedZone.districtId;
            resolvedZoneId = cachedZone.zoneId;
        }

        const districtChanged = String(resolvedDistrictId || "") !== String(profile.currentDistrictId || "");
        const zoneChanged = String(resolvedZoneId || "") !== String(profile.currentCityZoneId || "");
        if (districtChanged || zoneChanged) {
            await TechnicianProfile.updateOne(
                { _id: technicianProfileId },
                {
                    $set: {
                        currentDistrictId: resolvedDistrictId,
                        currentCityZoneId: resolvedZoneId,
                    },
                }
            );
        }

        // Throttle location history inserts when stationary (at most once per 60s; always on >10m move)
        // Fix 6: while moving, save a point after 25 m or 15 s (was every >10 m
        // move, often every ping); still once a minute when stationary.
        const lastHistMs = lastHistoryWriteByTech.get(techIdStr) || 0;
        const lastHistPos = lastHistoryPosByTech.get(techIdStr);
        const movedSinceHistM = lastHistPos
            ? metersBetween(lastHistPos.lat, lastHistPos.lng, latitude, longitude)
            : Infinity;
        const shouldWriteHistory =
            movedSinceHistM >= HISTORY_MIN_MOVE_M ||
            (significantMove && nowMs - lastHistMs >= HISTORY_MOVING_INTERVAL_MS) ||
            nowMs - lastHistMs >= STATIONARY_HISTORY_INTERVAL_MS;
        if (shouldWriteHistory) {
            lastHistoryWriteByTech.set(techIdStr, nowMs);
            lastHistoryPosByTech.set(techIdStr, { at: nowMs, lat: latitude, lng: longitude });
            TechnicianLocationHistory.create({
                technicianId: technicianProfileId,
                location: {
                    type: "Point",
                    coordinates: [longitude, latitude],
                },
                timestamp: nowDate,
                districtId: resolvedDistrictId || null,
                cityZoneId: resolvedZoneId || null,
                source: via,
            }).catch((histErr) => console.error("Location history record error:", histErr.message));
        }

        if (profile.cityZoneId && shouldResolveZone) {
            // Re-read fresh profile state from DB so concurrent location updates
            // don't cause stale-mismatch races. This is cheap (single doc read)
            // and ensures the flag always reflects the true latest state.
            const freshProfile = await TechnicianProfile.findById(technicianProfileId).select("zoneMismatch cityZoneId locationUpdatedAt").lean();
            const insideZone = resolvedZoneId && String(resolvedZoneId) === String(freshProfile.cityZoneId);
            const currentlyMismatched = freshProfile.zoneMismatch === true;

            if (!insideZone && !currentlyMismatched) {
                // Drifted outside → flag mismatch
                await TechnicianProfile.updateOne(
                    { _id: technicianProfileId },
                    { $set: { zoneMismatch: true, zoneMismatchSince: new Date() } }
                );
                console.log(`⚠️ Tech ${technicianProfileId} drifted outside zone ${profile.cityZoneId}`);
            } else if (insideZone && currentlyMismatched) {
                // Back inside → clear mismatch
                await TechnicianProfile.updateOne(
                    { _id: technicianProfileId },
                    { $set: { zoneMismatch: false, zoneMismatchSince: null } }
                );
                console.log(`✅ Tech ${technicianProfileId} returned to zone ${profile.cityZoneId}`);
            }
        }
    } catch (zoneErr) {
        // Zone check is best-effort — never block location updates
        console.error("Zone/District location resolution error:", zoneErr.message);
    }

    // 🔄 GPS STALENESS CHECK — if GPS is stale, revalidate broadcasts
    if (isOnlineNow && STALENESS_SECONDS > 0 && profile.locationUpdatedAt) {
      const stalenessCutoff = new Date(Date.now() - STALENESS_SECONDS * 1000);
      if (new Date(profile.locationUpdatedAt) < stalenessCutoff) {
        console.log(`⚠️ Tech ${technicianProfileId} GPS is stale, revalidating broadcasts`);
        // userId never changes; reuse the profile loaded at the top of this ping.
        const userId = profile.userId ? String(profile.userId) : undefined;
        await revalidateActiveBroadcasts(technicianProfileId, latitude, longitude, io, userId);
      }
    }

    // 🔄 REVALIDATE ACTIVE BROADCASTS — if technician moved, check if they're still
    // eligible for previously broadcast jobs. Expire ones they no longer qualify for.
    if (significantMove && isOnlineNow) {
      const lastReval = lastRevalidateByTech.get(techIdStr);
      const movedSinceReval = lastReval
        ? metersBetween(lastReval.lat, lastReval.lng, latitude, longitude)
        : Infinity;
      if (
        !lastReval ||
        movedSinceReval > REVALIDATE_MIN_MOVE_M ||
        nowMs - lastReval.at >= REVALIDATE_MAX_INTERVAL_MS
      ) {
        lastRevalidateByTech.set(techIdStr, { at: nowMs, lat: latitude, lng: longitude });
        const userId = profile.userId ? String(profile.userId) : undefined;
        await revalidateActiveBroadcasts(technicianProfileId, latitude, longitude, io, userId);
      }
    }

    // 2. Rate Limit Gate (Job matching once every 30 seconds, bypassed when
    // recovering online or explicitly forced by client live refresh)
    const lastMatch = profile.lastMatchingAt ? new Date(profile.lastMatchingAt).getTime() : 0;
    const now = Date.now();
    const secondsSinceLastMatch = (now - lastMatch) / 1000;
    const shouldForceMatch = restoredOnline || options?.forceMatching === true;

    // T3: nothing changed since this technician's last scan → skip the scan.
    const lastScan = lastScanByTech.get(techIdStr);
    const jobsVersionNow = getOpenJobsVersion();
    const unchangedSinceLastScan =
        !shouldForceMatch &&
        lastScan &&
        lastScan.jobsVersion === jobsVersionNow &&
        now - lastScan.at < SCAN_FORCE_INTERVAL_MS &&
        metersBetween(lastScan.lat, lastScan.lng, latitude, longitude) < SCAN_SKIP_MAX_MOVE_M;

    if (isOnlineNow && unchangedSinceLastScan && secondsSinceLastMatch >= 30) {
        return {
            success: true,
            locationUpdated: significantMove || neverUpdated,
            matchCalculation: false,
            memo: "No job changes since last scan",
        };
    }

    if (isOnlineNow && (shouldForceMatch || secondsSinceLastMatch >= 30)) {
        lastScanByTech.set(techIdStr, { at: now, lat: latitude, lng: longitude, jobsVersion: jobsVersionNow });
        console.log(`🔍 Tech ${technicianProfileId}: Triggering job matching (last match ${secondsSinceLastMatch.toFixed(0)}s ago${shouldForceMatch ? ", forced" : ""})`);

        // Update lastMatchingAt BEFORE calculation to prevent race conditions
        await TechnicianProfile.updateOne(
            { _id: technicianProfileId },
            { lastMatchingAt: new Date() }
        );

        // Fix 2: the job-list request passes deferMatching so it can answer
        // first; new offers still reach the app through the socket/push.
        if (options?.deferMatching === true) {
            broadcastPendingJobsToTechnician(technicianProfileId, io).catch((err) =>
                console.error("Deferred job matching error:", err.message)
            );
            return {
                success: true,
                locationUpdated: significantMove || neverUpdated,
                matchCalculation: true,
                deferred: true,
            };
        }

        // Perform calculation
        const matchResult = await broadcastPendingJobsToTechnician(technicianProfileId, io);
        return {
            success: matchResult.success ?? true,
            locationUpdated: significantMove || neverUpdated,
            matchCalculation: true,
            jobsFound: matchResult.count || 0,
            message: matchResult.message || (matchResult.count > 0 ? "Jobs found" : "No matching jobs nearby")
        };
    }

    return {
        success: true,
        locationUpdated: significantMove || neverUpdated,
        matchCalculation: false,
        memo: "Matching rate limited (30s)"
    };
};

/**
 * Revalidate active JobBroadcasts when technician location changes.
 * If technician is no longer eligible for a broadcast job, expire it and notify client.
 * Exported so it can be triggered from other events (service availability, permissions, work status changes).
 */
export async function revalidateActiveBroadcasts(technicianProfileId, latitude, longitude, io, userId = null) {
  const startTime = Date.now();
  console.log("[REVALIDATE_START]", {
    technicianId: technicianProfileId,
    latitude,
    longitude,
    timestamp: new Date().toISOString()
  });

  try {
    // Get active broadcasts for this technician
    const broadcasts = await JobBroadcast.find({
      technicianId: technicianProfileId,
      status: "sent",
      expiresAt: { $gt: new Date() },
    }).select("bookingId version").lean();

    console.log("[REVALIDATE_BROADCASTS_LOADED]", {
      technicianId: technicianProfileId,
      count: broadcasts.length,
      broadcastIds: broadcasts.map(b => String(b.bookingId))
    });

    if (!broadcasts.length) {
      console.log("[REVALIDATE_COMPLETE]", { technicianId: technicianProfileId, action: "NONE", reason: "no_active_broadcasts", durationMs: Date.now() - startTime });
      return;
    }

    // Get technician profile with all fields needed for eligibility check
    const tech = await TechnicianProfile.findById(technicianProfileId).lean();
    if (!tech) {
      console.log("[REVALIDATE_COMPLETE]", { technicianId: technicianProfileId, action: "NONE", reason: "technician_not_found", durationMs: Date.now() - startTime });
      return;
    }

    // Get bookings for these broadcasts
    const bookingIds = broadcasts.map(b => b.bookingId);
    const bookings = await ServiceBooking.find({
      _id: { $in: bookingIds },
      status: { $in: ["pending", "broadcasted"] },
      technicianId: null,
    }).lean();

    console.log("[REVALIDATE_BOOKINGS_LOADED]", {
      technicianId: technicianProfileId,
      bookingCount: bookings.length,
      bookingIds: bookings.map(b => String(b._id))
    });

    if (!bookings.length) {
      console.log("[REVALIDATE_COMPLETE]", { technicianId: technicianProfileId, action: "NONE", reason: "no_valid_bookings", durationMs: Date.now() - startTime });
      return;
    }

    const bookingById = new Map(bookings.map(b => [String(b._id), b]));
    const expiredBroadcasts = [];

    for (const broadcast of broadcasts) {
      const booking = bookingById.get(String(broadcast.bookingId));
      if (!booking) continue;

      // Check eligibility with current location
      const eligibility = await evaluateTechnicianEligibility({
        technician: tech,
        booking,
        mode: "BROADCAST",
      });

      console.log("[ELIGIBILITY_RESULT]", {
        technicianId: technicianProfileId,
        bookingId: String(booking._id),
        broadcastId: String(broadcast._id),
        eligible: eligibility.eligible,
        reasons: eligibility.reasons,
        distanceMeters: eligibility.details?.distanceMeters,
        effectiveRadiusMeters: eligibility.details?.effectiveRadiusMeters,
        gpsFresh: eligibility.details?.gpsFresh,
        online: eligibility.details?.online,
        zonePermission: eligibility.details?.zonePermission,
        districtPermission: eligibility.details?.districtPermission,
        currentDistrictMatch: eligibility.details?.currentDistrictMatch,
        currentZoneMatch: eligibility.details?.currentZoneMatch,
        serviceAvailable: eligibility.details?.serviceAvailable,
        hasSkill: eligibility.details?.hasSkill,
        verified: eligibility.details?.verified
      });

      if (!eligibility.eligible) {
        expiredBroadcasts.push({
          bookingId: broadcast.bookingId,
          broadcastId: broadcast._id,
          reasons: eligibility.reasons
        });
      }
    }

    if (expiredBroadcasts.length > 0) {
      const expiredBookingIds = expiredBroadcasts.map(e => e.bookingId);
      const expiredBroadcastIds = expiredBroadcasts.map(e => e.broadcastId);

      // Expire the broadcasts with atomic condition (status: "sent") to prevent race conditions
      const updateResult = await JobBroadcast.updateMany(
        { 
          _id: { $in: expiredBroadcastIds },
          status: "sent"  // Atomic condition - only expire if still in "sent" state
        },
        { 
          $set: { 
            status: "expired",
            expiredAt: new Date(),
            expiredReason: expiredBroadcasts.map(e => e.reasons.join(", ")).join("; ")
          } 
        }
      );

      console.log("[REVALIDATE_ACTION]", {
        technicianId: technicianProfileId,
        action: "EXPIRE",
        expiredCount: expiredBroadcasts.length,
        matchedCount: updateResult.matchedCount,
        modifiedCount: updateResult.modifiedCount,
        bookingIds: expiredBookingIds.map(String),
        reasons: expiredBroadcasts.flatMap(e => e.reasons)
      });

      // Notify technician via socket that jobs are no longer available
      if (io) {
        for (const expired of expiredBroadcasts) {
          emitJobExpired(io, technicianProfileId, { 
            bookingId: expired.bookingId, 
            broadcastId: expired.broadcastId,
            expiresAt: new Date(), 
            reason: "no_longer_eligible",
            reasons: expired.reasons,
            userId
          });
        }
        // Also emit jobs_changed to trigger feed refresh
        emitJobsChanged(io, technicianProfileId, { userId });
      }
    } else {
      console.log("[REVALIDATE_ACTION]", {
        technicianId: technicianProfileId,
        action: "KEEP",
        checkedCount: broadcasts.length,
        message: "All broadcasts still eligible"
      });
    }

    console.log("[REVALIDATE_COMPLETE]", { 
      technicianId: technicianProfileId, 
      durationMs: Date.now() - startTime,
      expiredCount: expiredBroadcasts.length
    });
  } catch (err) {
    console.error("[REVALIDATE_ERROR]", { 
      technicianId: technicianProfileId, 
      error: err.message,
      stack: err.stack,
      durationMs: Date.now() - startTime
    });
  }
}

/**
 * Revalidate broadcasts affected by a service/availability/district change.
 *
 * B-12/B-18: booking-centric (not per-technician scans). Candidate bookings
 * in scope are loaded once, their sent broadcasts collected, the DISTINCT
 * technicians loaded as COMPLETE documents (projection-only techs caused
 * false ineligibility: missing skills/status/online flags), then each
 * (tech, booking) pair is evaluated with the canonical eligibility fn.
 * Expiry is conditional on status "sent" (atomic); repeated runs are
 * idempotent. serviceId/districtId are nullable for district-wide or
 * global-service sweeps.
 */
export async function revalidateTechniciansForService(serviceId, districtId, cityZoneId, io) {
  const startTime = Date.now();
  console.log("[REVALIDATE_SERVICE_START]", {
    serviceId: serviceId ? String(serviceId) : null,
    districtId: districtId ? String(districtId) : null,
    cityZoneId: cityZoneId ? String(cityZoneId) : null,
    timestamp: new Date().toISOString()
  });

  try {
    const bookingFilter = {
      status: { $in: ["pending", "broadcasted"] },
      technicianId: null,
    };
    if (serviceId) bookingFilter.serviceId = serviceId;
    if (districtId) bookingFilter.districtId = districtId;
    if (cityZoneId && mongoose.Types.ObjectId.isValid(String(cityZoneId))) {
      bookingFilter.cityZoneId = cityZoneId;
    }

    const bookings = await ServiceBooking.find(bookingFilter).select("_id serviceId districtId cityZoneId").lean();
    if (!bookings.length) {
      console.log("[REVALIDATE_SERVICE_COMPLETE]", { durationMs: Date.now() - startTime, bookingCount: 0, action: "NONE" });
      return { expired: 0 };
    }
    const bookingById = new Map(bookings.map((b) => [String(b._id), b]));

    const broadcasts = await JobBroadcast.find({
      bookingId: { $in: bookings.map((b) => b._id) },
      status: "sent",
      expiresAt: { $gt: new Date() },
    }).select("_id bookingId technicianId version").lean();
    if (!broadcasts.length) {
      console.log("[REVALIDATE_SERVICE_COMPLETE]", { durationMs: Date.now() - startTime, bookingCount: bookings.length, action: "NONE" });
      return { expired: 0 };
    }

    // B-18: COMPLETE technician documents — every field the eligibility
    // function consumes (status, online, skills, GPS, permissions, radius).
    const techIds = [...new Set(broadcasts.map((b) => String(b.technicianId)))];
    const techDocs = await TechnicianProfile.find({ _id: { $in: techIds } }).lean();
    const techById = new Map(techDocs.map((t) => [String(t._id), t]));

    let expired = 0;
    const toExpire = [];
    for (const broadcast of broadcasts) {
      const booking = bookingById.get(String(broadcast.bookingId));
      const tech = techById.get(String(broadcast.technicianId));
      if (!booking || !tech) continue;
      const eligibility = await evaluateTechnicianEligibility({ technician: tech, booking, mode: "BROADCAST" });
      if (!eligibility.eligible) toExpire.push({ broadcast, reasons: eligibility.reasons });
    }

    if (toExpire.length) {
      const ids = toExpire.map((e) => e.broadcast._id);
      const updateResult = await JobBroadcast.updateMany(
        { _id: { $in: ids }, status: "sent" },
        { $set: { status: "expired", expiredAt: new Date(), expiredReason: "service_disabled" } }
      );
      expired = updateResult.modifiedCount ?? toExpire.length;
      console.log("[REVALIDATE_SERVICE_ACTION]", {
        action: "EXPIRE", checkedCount: broadcasts.length, expiredCount: toExpire.length,
        matchedCount: updateResult.matchedCount, modifiedCount: updateResult.modifiedCount,
      });
      if (io) {
        for (const { broadcast } of toExpire) {
          const tech = techById.get(String(broadcast.technicianId));
          const userId = tech?.userId ? String(tech.userId) : undefined;
          emitJobExpired(io, broadcast.technicianId, {
            bookingId: broadcast.bookingId, broadcastId: broadcast._id,
            expiresAt: new Date(), reason: "service_disabled", reasons: ["SERVICE_DISABLED"], userId,
          });
          emitJobsChanged(io, broadcast.technicianId, { userId });
        }
      }
    } else {
      console.log("[REVALIDATE_SERVICE_ACTION]", { action: "KEEP", checkedCount: broadcasts.length });
    }

    console.log("[REVALIDATE_SERVICE_COMPLETE]", {
      durationMs: Date.now() - startTime, bookingCount: bookings.length,
      broadcastCount: broadcasts.length, totalExpired: expired,
    });
    return { expired };
  } catch (err) {
    console.error("[REVALIDATE_SERVICE_ERROR]", {
      serviceId: serviceId ? String(serviceId) : null,
      error: err.message, stack: err.stack, durationMs: Date.now() - startTime
    });
    return { expired: 0, error: err.message };
  }
}

/**
 * B-12 enable-direction recovery: re-run matching for recent unassigned
 * bookings in scope so newly eligible technicians receive offers.
 * Bounded (default 25, most recent first); matchAndBroadcastBooking is
 * lease-guarded and upsert-idempotent, so repeated runs never duplicate
 * offers or revive terminal broadcasts (only pending/broadcasted,
 * unassigned bookings are considered).
 */
export const AVAILABILITY_BACKFILL_LIMIT = 25;

export async function backfillBroadcastsForScope({ serviceId = null, districtId = null, cityZoneId = null, limit = AVAILABILITY_BACKFILL_LIMIT, io = null } = {}) {
  const filter = {
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    "scheduledPool.enabled": { $ne: true },
  };
  if (serviceId) filter.serviceId = serviceId;
  if (districtId) filter.districtId = districtId;
  if (cityZoneId && mongoose.Types.ObjectId.isValid(String(cityZoneId))) filter.cityZoneId = cityZoneId;

  const bookings = await ServiceBooking.find(filter).sort({ createdAt: -1 }).limit(limit).select("_id").lean();
  let backfilled = 0;
  const { matchAndBroadcastBooking } = await import("./technicianMatching.js");
  for (const b of bookings) {
    try {
      const res = await matchAndBroadcastBooking(String(b._id), io);
      if (res?.success && res?.count > 0) backfilled += 1;
    } catch (err) {
      console.error("[BACKFILL_ERROR]", { bookingId: String(b._id), error: err.message });
    }
  }
  console.log("[BACKFILL_COMPLETE]", { bookingCount: bookings.length, backfilled });
  return { considered: bookings.length, backfilled };
}
