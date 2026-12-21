/**
 * 🗺️ TECHNICIAN GEO LAYER — Redis GEO + MongoDB 2dsphere Hybrid
 * 
 * Uses Redis GEOSEARCH for fast candidate pre-filtering (sub-ms),
 * then MongoDB $nearSphere for exact matching with full filters.
 * Falls back gracefully to MongoDB-only if Redis unavailable.
 */

import { createClient } from "redis";

export const GEO_KEY = "tech_locations";

const CONNECT_RETRY_MS = 30000;

let redisClient = null;
let isGeoAvailable = false;
let connectPromise = null;
let lastConnectAttempt = 0;

async function getRedisClient() {
  if (redisClient?.isReady) {
    isGeoAvailable = true;
    return redisClient;
  }

  if (connectPromise) return connectPromise;
  // Existing client is auto-reconnecting; fall back instead of opening a second one.
  if (redisClient?.isOpen) return null;
  if (Date.now() - lastConnectAttempt < CONNECT_RETRY_MS) return null;
  lastConnectAttempt = Date.now();

  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  const client = createClient({
    url: redisUrl,
    socket: {
      connectTimeout: 1000,
      reconnectStrategy: (retries) => (retries > 2 ? false : Math.min(retries * 100, 3000)),
    },
  });

  client.on('error', (err) => {
    console.warn('[Redis GEO] Client error:', err.message);
    isGeoAvailable = false;
  });

  connectPromise = client
    .connect()
    .then(() => {
      redisClient = client;
      isGeoAvailable = true;
      client.unref();
      console.log('[Redis GEO] Connected');
      return client;
    })
    .catch((err) => {
      console.warn('[Redis GEO] Connection failed, using MongoDB-only:', err.message);
      isGeoAvailable = false;
      client.disconnect().catch(() => {});
      return null;
    })
    .finally(() => {
      connectPromise = null;
    });

  return connectPromise;
}

export const ensureConnected = async () => {
  const client = await getRedisClient();
  return { ok: Boolean(client), available: isGeoAvailable };
};

/** Upsert technician position in Redis GEO */
export const geoAdd = async (technicianId, longitude, latitude) => {
  try {
    const client = await getRedisClient();
    if (!client) return { ok: true, skipped: true };

    await client.geoAdd(GEO_KEY, { longitude, latitude, member: technicianId.toString() });
    return { ok: true };
  } catch (err) {
    console.warn('[Redis GEO] geoAdd failed:', err.message);
    isGeoAvailable = false;
    return { ok: false, error: err.message };
  }
};

/** Radius search in Redis — returns technician IDs within radius */
export const geoSearch = async (longitude, latitude, radiusMeters = 10000, limit = 100) => {
  try {
    const client = await getRedisClient();
    if (!client) return null;

    const results = await client.geoSearchWith(
      GEO_KEY,
      { longitude, latitude },
      { radius: radiusMeters, unit: 'M' },
      ['WITHCOORD', 'WITHDIST'],
      // ASC so COUNT keeps the NEAREST technicians, not an arbitrary subset.
      { SORT: 'ASC', COUNT: limit }
    );

    return results.map((r) => ({
      technicianId: r.member,
      distanceMeters: r.distance != null ? Math.round(parseFloat(r.distance)) : null,
      coordinates: r.coordinates
        ? [parseFloat(r.coordinates.longitude), parseFloat(r.coordinates.latitude)]
        : [longitude, latitude],
    }));
  } catch (err) {
    console.warn('[Redis GEO] geoSearch failed:', err.message);
    isGeoAvailable = false;
    return null;
  }
};

/** Remove technician position from Redis GEO */
export const geoRemove = async (technicianId) => {
  try {
    const client = await getRedisClient();
    if (!client) return { ok: true, skipped: true };

    await client.zRem(GEO_KEY, technicianId.toString());
    return { ok: true };
  } catch (err) {
    console.warn('[Redis GEO] geoRemove failed:', err.message);
    isGeoAvailable = false;
    return { ok: false, error: err.message };
  }
};

export const geoAvailable = async () => isGeoAvailable;

const PING_KEY_PREFIX = "tech_last_ping:";

/** Store technician's last ping epoch ms in Redis (best-effort; falls back to Mongo). */
export const setTechLastPing = async (technicianId, timestampMs = Date.now(), ttlSeconds = 360) => {
  try {
    const client = await getRedisClient();
    if (!client) return { ok: true, skipped: true };

    const key = `${PING_KEY_PREFIX}${technicianId}`;
    await client.set(key, String(Math.floor(timestampMs)), {
      EX: Math.max(60, Math.floor(ttlSeconds)),
    });
    return { ok: true };
  } catch (err) {
    console.warn('[Redis GEO] setTechLastPing failed:', err.message);
    return { ok: false, error: err.message };
  }
};

/** Read technician's last ping epoch ms from Redis; returns null if unavailable/missing. */
export const getTechLastPing = async (technicianId) => {
  try {
    const client = await getRedisClient();
    if (!client || !technicianId) return null;
    const raw = await client.get(`${PING_KEY_PREFIX}${technicianId}`);
    if (!raw) return null;
    const ms = Number(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch (err) {
    return null;
  }
};

/** Batch-read last ping epoch ms for multiple technicians from Redis. */
export const getTechLastPings = async (technicianIds = []) => {
  const result = new Map();
  if (!technicianIds.length) return result;
  try {
    const client = await getRedisClient();
    if (!client) return result;
    const keys = technicianIds.map((id) => `${PING_KEY_PREFIX}${id}`);
    const values = await client.mGet(keys);
    technicianIds.forEach((id, idx) => {
      const ms = Number(values?.[idx]);
      if (Number.isFinite(ms) && ms > 0) result.set(String(id), ms);
    });
    return result;
  } catch (err) {
    return result;
  }
};

/**
 * Remove GEO members whose heartbeat key (`tech_last_ping:<id>`, 6 min TTL)
 * has expired — technicians who closed the app without going offline. They
 * stay out of the Redis radius pre-filter until their next ping re-adds them.
 * Mongo `availability.isOnline` is NOT touched: a missing ping never forces a
 * technician offline. Matching already re-checks freshness in Mongo, so this
 * only stops stale members from taking COUNT slots in GEOSEARCH.
 */
export const pruneStaleGeoMembers = async ({ batchSize = 200 } = {}) => {
  try {
    const client = await getRedisClient();
    if (!client) return { ok: true, skipped: true, removed: 0 };

    const members = [];
    for await (const item of client.zScanIterator(GEO_KEY, { COUNT: 500 })) {
      const member = typeof item === "string" ? item : item?.value;
      if (member) members.push(member);
    }

    let removed = 0;
    for (let i = 0; i < members.length; i += batchSize) {
      const chunk = members.slice(i, i + batchSize);
      const pings = await client.mGet(chunk.map((id) => `${PING_KEY_PREFIX}${id}`));
      const stale = chunk.filter((_, idx) => !pings?.[idx]);
      if (stale.length) {
        removed += await client.zRem(GEO_KEY, stale);
      }
    }
    return { ok: true, checked: members.length, removed };
  } catch (err) {
    console.warn('[Redis GEO] pruneStaleGeoMembers failed:', err.message);
    return { ok: false, error: err.message, removed: 0 };
  }
};

export default {
  pruneStaleGeoMembers,
  ensureConnected,
  geoAdd,
  geoSearch,
  geoRemove,
  geoAvailable,
  setTechLastPing,
  getTechLastPing,
  getTechLastPings,
};
