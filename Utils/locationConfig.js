// Centralized location/staleness configuration
// Single source of truth for all GPS freshness thresholds

export const STALENESS_SECONDS = (() => {
  const raw = Number(process.env.LOCATION_STALENESS_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw : 90;
})();

// Aligned with presence sweeper (300s idle offline + 60s sweep interval = 360s)
// so an un-swept offer can still be accepted within the live session window.
export const ACCEPT_GRACE_SECONDS = 6 * 60; // 6 minutes (360s) for accept

export const MAX_GPS_ACCURACY_METERS = (() => {
  const raw = Number(process.env.MAX_GPS_ACCURACY_METERS);
  return Number.isFinite(raw) && raw > 0 ? raw : 200;
})();

export const STALENESS_CUTOFF = () => new Date(Date.now() - STALENESS_SECONDS * 1000);
export const stalenessCutoff = STALENESS_CUTOFF; // camelCase alias

export const ACCEPT_STALENESS_CUTOFF = () => new Date(Date.now() - ACCEPT_GRACE_SECONDS * 1000);

const resolveTimestampMs = (tech, redisPingMs = null) => {
  const mongoMs = tech?.locationUpdatedAt ? new Date(tech.locationUpdatedAt).getTime() : null;
  const validMongo = Number.isFinite(mongoMs) ? mongoMs : null;
  const validRedis = Number.isFinite(redisPingMs) ? redisPingMs : null;
  if (validMongo != null && validRedis != null) return Math.max(validMongo, validRedis);
  return validRedis ?? validMongo;
};

// GPS freshness check with mode-specific threshold
// mode: "BROADCAST" = 90s, "ACCEPT" = 6min (360s), "FETCH" = 90s
export function checkGpsFreshness(tech, mode = "BROADCAST", redisPingMs = null, nowMs = Date.now()) {
  if (STALENESS_SECONDS <= 0) return true;
  const timestampMs = resolveTimestampMs(tech, redisPingMs);
  if (timestampMs == null) return false;

  const threshold = mode === "ACCEPT" ? ACCEPT_GRACE_SECONDS : STALENESS_SECONDS;
  return nowMs - timestampMs <= threshold * 1000;
}

// GPS validity check (rejects Null Island [0, 0] and out-of-range values)
export function checkGpsValid(tech) {
  const coords = tech?.location?.coordinates;
  return Array.isArray(coords) && coords.length === 2 &&
    Number.isFinite(coords[0]) && Number.isFinite(coords[1]) &&
    !(coords[0] === 0 && coords[1] === 0) &&
    coords[1] >= -90 && coords[1] <= 90 &&
    coords[0] >= -180 && coords[0] <= 180;
}

export function checkGpsStale(tech, mode = "BROADCAST", redisPingMs = null) {
  return !checkGpsFreshness(tech, mode, redisPingMs);
}

export function normalizeCoordinates(latitude, longitude, options = {}) {
  if (
    latitude === null ||
    latitude === undefined ||
    latitude === "" ||
    longitude === null ||
    longitude === undefined ||
    longitude === ""
  ) {
    return { valid: false, reason: "INVALID_COORDINATES" };
  }

  const lat = Number(latitude);
  const lng = Number(longitude);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    (lat === 0 && lng === 0) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return { valid: false, reason: "INVALID_COORDINATES" };
  }

  if (options?.isMocked === true || options?.isMocked === "true") {
    return { valid: false, reason: "MOCK_GPS_DETECTED" };
  }

  const maxAccuracy = Number.isFinite(Number(options?.maxAccuracyMeters))
    ? Number(options.maxAccuracyMeters)
    : MAX_GPS_ACCURACY_METERS;

  if (options?.accuracy !== undefined && options?.accuracy !== null && options?.accuracy !== "") {
    const acc = Number(options.accuracy);
    if (!Number.isFinite(acc) || acc < 0 || acc > maxAccuracy) {
      return {
        valid: false,
        reason: "GPS_INACCURATE",
        accuracy: Number.isFinite(acc) ? acc : null,
        maxAccuracyMeters: maxAccuracy,
      };
    }
  }

  return {
    valid: true,
    latitude: lat,
    longitude: lng,
    accuracy:
      options?.accuracy !== undefined && options?.accuracy !== null && options?.accuracy !== ""
        ? Number(options.accuracy)
        : null,
  };
}

/**
 * Structured GPS state used by eligibility diagnostics. Keeps the canonical
 * 90s (BROADCAST/FETCH) and 6m (ACCEPT) thresholds while exposing WHY a
 * technician failed so operators can distinguish missing fix / missing
 * timestamp / stale fix / malformed coordinates.
 */
export function getGpsState(tech, mode = "BROADCAST", redisPingMs = null, nowMs = Date.now()) {
  const thresholdSeconds =
    mode === "ACCEPT" ? ACCEPT_GRACE_SECONDS : STALENESS_SECONDS;
  const valid = checkGpsValid(tech);
  const timestampMs = resolveTimestampMs(tech, redisPingMs);
  const validTimestamp = timestampMs != null && Number.isFinite(timestampMs);
  const ageMs = validTimestamp ? Math.max(0, nowMs - timestampMs) : null;
  const fresh =
    thresholdSeconds <= 0 || (ageMs != null && ageMs <= thresholdSeconds * 1000);

  let reason = null;
  if (!valid) reason = "MISSING_LOCATION";
  else if (!validTimestamp) reason = "GPS_TIMESTAMP_MISSING";
  else if (!fresh) reason = "GPS_STALE";

  return {
    valid,
    fresh,
    hasTimestamp: validTimestamp,
    ageMs,
    ageSeconds: ageMs != null ? Math.round(ageMs / 1000) : null,
    thresholdSeconds,
    reason,
  };
}