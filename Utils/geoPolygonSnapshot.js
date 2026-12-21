/**
 * In-memory "which active district / zone contains this point" lookup.
 *
 * Booking matching and eligibility used to run one `$geoIntersects` query per
 * candidate technician (district + zone). District and zone polygons change
 * rarely, so a snapshot of the ACTIVE polygons is kept in memory and points
 * are tested in code.
 *
 * Exactness: MongoDB tests polygons with spherical edges; this file uses a
 * planar test. To guarantee the SAME answer as MongoDB, the in-memory result
 * is only used when it is unambiguous:
 *   - the point is more than BORDER_SAFETY_M from every polygon edge, and
 *   - at most one polygon contains it, and
 *   - every polygon is a well-formed Polygon / MultiPolygon.
 * Otherwise the caller falls back to the original MongoDB query.
 *
 * The snapshot refreshes every SNAPSHOT_TTL_MS and is cleared immediately by
 * invalidateGeoPolygonSnapshot() (called from invalidateOperationalPolygonCache,
 * which every district/zone write path already calls).
 */
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";

const SNAPSHOT_TTL_MS = 60 * 1000;
const BORDER_SAFETY_M = 200;
const EARTH_M_PER_DEG_LAT = 111320;
const MAX_EDGE_M = 50 * 1000; // ~10 m max arc/line gap at Indian latitudes

let snapshot = null; // { at, cities: [...], zones: [...] }
let loading = null;
let generation = 0;

export const invalidateGeoPolygonSnapshot = () => {
  snapshot = null;
  generation += 1;
};

// Returns array of rings-lists: [[outerRing, hole1, ...], ...] or null if malformed.
const toPolygons = (geometry) => {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null;
  const polys =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
      ? geometry.coordinates
      : null;
  if (!polys || polys.length === 0) return null;
  for (const rings of polys) {
    if (!Array.isArray(rings) || rings.length === 0) return null;
    for (const ring of rings) {
      if (!Array.isArray(ring) || ring.length < 4) return null;
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return null;
        // MongoDB treats edges as great-circle arcs; on very long edges the arc
        // drifts more than BORDER_SAFETY_M from the straight line used here.
        // Such polygons always go to MongoDB instead.
        if (i > 0) {
          const prev = ring[i - 1];
          const cosLat = Math.cos((((pt[1] + prev[1]) / 2) * Math.PI) / 180);
          const dx = (pt[0] - prev[0]) * cosLat * EARTH_M_PER_DEG_LAT;
          const dy = (pt[1] - prev[1]) * EARTH_M_PER_DEG_LAT;
          if (Math.sqrt(dx * dx + dy * dy) > MAX_EDGE_M) return null;
        }
      }
    }
  }
  return polys;
};

const prepare = (docs) =>
  docs.map((doc) => {
    const polygons = toPolygons(doc.polygon);
    return { doc, polygons };
  });

const loadSnapshot = async () => {
  if (snapshot && Date.now() - snapshot.at < SNAPSHOT_TTL_MS) return snapshot;
  if (loading) return loading;
  const startedGen = generation;
  loading = (async () => {
    const [cities, zones] = await Promise.all([
      OperationalCity.find({ active: true }).select("_id name cityId polygon").lean(),
      CityZone.find({ active: true }).select("_id polygon").lean(),
    ]);
    const next = { at: Date.now(), cities: prepare(cities), zones: prepare(zones) };
    // Don't install a snapshot that was being loaded while an edit invalidated it.
    if (startedGen === generation) snapshot = next;
    return next;
  })().finally(() => {
    loading = null;
  });
  return loading;
};

const ringContains = (ring, x, y) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

// Distance in metres from (x=lng, y=lat) to segment a-b, local equirectangular.
const segmentDistanceM = (x, y, a, b, cosLat) => {
  const ax = (a[0] - x) * cosLat * EARTH_M_PER_DEG_LAT, ay = (a[1] - y) * EARTH_M_PER_DEG_LAT;
  const bx = (b[0] - x) * cosLat * EARTH_M_PER_DEG_LAT, by = (b[1] - y) * EARTH_M_PER_DEG_LAT;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = ax + t * dx, py = ay + t * dy;
  return Math.sqrt(px * px + py * py);
};

// { contains, nearBorder }
const testPolygons = (polygons, lng, lat) => {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let contains = false;
  let nearBorder = false;
  for (const rings of polygons) {
    for (const ring of rings) {
      for (let i = 0; i < ring.length - 1; i++) {
        if (segmentDistanceM(lng, lat, ring[i], ring[i + 1], cosLat) <= BORDER_SAFETY_M) {
          nearBorder = true;
          break;
        }
      }
      if (nearBorder) break;
    }
    if (nearBorder) break;
    const [outer, ...holes] = rings;
    if (ringContains(outer, lng, lat) && !holes.some((h) => ringContains(h, lng, lat))) {
      contains = true;
    }
  }
  return { contains, nearBorder };
};

// { decided: true, doc|null } or { decided: false } (caller must query Mongo)
const resolve = (entries, lng, lat) => {
  const matches = [];
  for (const entry of entries) {
    if (!entry.polygons) return { decided: false };
    const { contains, nearBorder } = testPolygons(entry.polygons, lng, lat);
    if (nearBorder) return { decided: false };
    if (contains) matches.push(entry.doc);
  }
  if (matches.length > 1) return { decided: false }; // overlapping polygons: let Mongo pick
  return { decided: true, doc: matches[0] || null };
};

const validPoint = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;

/** Active OperationalCity containing the point, as { _id, name, cityId }, or undefined when undecided. */
export const lookupActiveCity = async (latitude, longitude) => {
  const lat = Number(latitude), lng = Number(longitude);
  if (!validPoint(lat, lng)) return undefined;
  try {
    const snap = await loadSnapshot();
    const r = resolve(snap.cities, lng, lat);
    if (!r.decided) return undefined;
    if (!r.doc) return null;
    return { _id: r.doc._id, name: r.doc.name, cityId: r.doc.cityId };
  } catch {
    return undefined;
  }
};

/** Active CityZone containing the point, as { _id }, or undefined when undecided. */
export const lookupActiveZone = async (latitude, longitude) => {
  const lat = Number(latitude), lng = Number(longitude);
  if (!validPoint(lat, lng)) return undefined;
  try {
    const snap = await loadSnapshot();
    const r = resolve(snap.zones, lng, lat);
    if (!r.decided) return undefined;
    return r.doc ? { _id: r.doc._id } : null;
  } catch {
    return undefined;
  }
};

export const __testing = { ringContains, testPolygons, resolve, BORDER_SAFETY_M };
