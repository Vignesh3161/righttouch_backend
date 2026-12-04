import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianSlot from "../Schemas/TechnicianSlot.js";
import SlotHold from "../Schemas/SlotHold.js";
import SlotCapacity from "../Schemas/SlotCapacity.js";
import Service from "../Schemas/Service.js";
import {
  BUSINESS_TIMEZONE,
  generateScheduleDays,
  generateTimeSlots,
  getSlotDurationMinutes,
  getSlotWindow,
  scheduleBookingWindow,
} from "../Utils/slots.js";
import { getSlotConfig, getSlotConfigVersion } from "../Utils/slotConfig.js";
import {
  SLOT_AVAILABILITY_ENABLED,
  SLOT_TRAVEL_BUFFER_MINUTES,
  MAX_SCHEDULED_JOBS_PER_DAY_DEFAULT,
} from "../Utils/schedulingConfig.js";

const CACHE_TTL_MS = 30 * 1000;
const DEFAULT_DURATION_MINUTES = 60;
const LIMITED_THRESHOLD = 3;

const cache = new Map();

// Scheduled slot discovery keys strictly by config, mode, service, city/district, zone, and hour —
// never by live GPS coordinates.
const cacheKey = ({ serviceId, districtId, cityZoneId, checkTechnicianAvailability, now }) =>
  `${getSlotConfigVersion()}|${checkTechnicianAvailability ? "tech" : "open"}|${serviceId}|${districtId || "-"}|${cityZoneId || "-"}|${new Date(now).toISOString().slice(0, 13)}`;

const availabilityLabel = (count) => {
  if (count <= 0) return "UNAVAILABLE";
  if (count < LIMITED_THRESHOLD) return "LIMITED";
  return "AVAILABLE";
};

/**
 * Shared scheduled technician discovery helper.
 * Scheduled slot availability is governed by approval/KYC/training, service skill,
 * and approved city/zone permissions (`enabledDistrictIds` / `allowedCityIds` /
 * `enabledCityZoneIds`). It intentionally ignores live GPS, online status, and
 * customer-to-technician radius checks (those apply to instant booking only).
 */
const queryApprovedKycTechnicianIds = async (techIds) => {
  if (!techIds.length) return [];
  const kyc = await TechnicianKyc.find({
    technicianId: { $in: techIds },
    $and: [
      { $or: [{ verificationStatus: "approved" }, { kycVerified: true }] },
      { $or: [{ bankVerified: true }, { bankVerificationStatus: "approved" }] },
    ],
  })
    .select("technicianId")
    .lean();

  const approved = new Set(kyc.map((k) => String(k.technicianId)));
  return techIds.map(String).filter((id) => approved.has(id));
};

const buildAreaTechnicianQuery = ({ districtId = null, cityZoneId = null } = {}) => {
  const query = {
    workStatus: "approved",
    profileComplete: true,
    trainingCompleted: true,
    "notificationPreferences.scheduledOffersEnabled": { $ne: false },
  };

  if (districtId && mongoose.Types.ObjectId.isValid(districtId)) {
    const districtObjectId = new mongoose.Types.ObjectId(districtId);
    query.$and = [
      {
        $or: [
          { enabledDistrictIds: districtObjectId },
          { allowedCityIds: districtObjectId },
        ],
      },
    ];
  }

  if (cityZoneId && mongoose.Types.ObjectId.isValid(cityZoneId)) {
    query.$and = query.$and || [];
    query.$and.push({
      enabledCityZoneIds: new mongoose.Types.ObjectId(cityZoneId),
    });
  }

  return query;
};

export const findEligibleTechnicianIds = async ({
  serviceId,
  districtId = null,
  cityZoneId = null,
} = {}) => {
  const serviceObjectId = mongoose.Types.ObjectId.isValid(serviceId)
    ? new mongoose.Types.ObjectId(serviceId)
    : null;
  if (!serviceObjectId) return [];

  const query = buildAreaTechnicianQuery({ districtId, cityZoneId });
  query.$or = [
    { "skills.serviceId": serviceObjectId },
    { "skills.serviceId": String(serviceId) },
  ];

  const technicians = await TechnicianProfile.find(query)
    .select("_id")
    .limit(1000)
    .lean();
  if (!technicians.length) return [];

  return queryApprovedKycTechnicianIds(technicians.map((t) => t._id));
};

/**
 * Distinct eligible technician count across all services in the given city/zone
 * for zone-level slot capacity (`globalKey`).
 */
export const countEligibleTechniciansForArea = async ({
  districtId = null,
  cityZoneId = null,
} = {}) => {
  const query = buildAreaTechnicianQuery({ districtId, cityZoneId });
  query["skills.0"] = { $exists: true };

  const technicians = await TechnicianProfile.find(query)
    .select("_id")
    .limit(1000)
    .lean();
  if (!technicians.length) return 0;

  const approvedIds = await queryApprovedKycTechnicianIds(technicians.map((t) => t._id));
  return approvedIds.length;
};

export const countEligibleTechniciansForSlot = async ({
  serviceId,
  districtId = null,
  cityZoneId = null,
}) => {
  const ids = await findEligibleTechnicianIds({
    serviceId,
    districtId,
    cityZoneId,
  });
  return ids.length;
};

export const assertServiceFitsSlot = (durationMinutes) => {
  const duration = Number(durationMinutes) > 0 ? Number(durationMinutes) : DEFAULT_DURATION_MINUTES;
  const slotDurationMinutes = getSlotDurationMinutes();
  const required = duration + SLOT_TRAVEL_BUFFER_MINUTES;
  if (required > slotDurationMinutes) {
    const error = new Error(
      `This service takes ${duration} minutes plus a ${SLOT_TRAVEL_BUFFER_MINUTES}-minute travel buffer, which exceeds the ${slotDurationMinutes}-minute scheduled slot. Book it as an instant service instead.`
    );
    error.statusCode = 400;
    error.code = "SERVICE_DURATION_EXCEEDS_SLOT";
    throw error;
  }
  return true;
};

const countConfirmedSlots = async (slotKeys, techIds) => {
  if (!slotKeys.length || !techIds.length) return new Map();
  const rows = await TechnicianSlot.find({
    slotKey: { $in: slotKeys },
    active: true,
    technicianId: { $in: techIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("slotKey technicianId")
    .lean();
  const bySlot = new Map();
  for (const row of rows) {
    if (!bySlot.has(row.slotKey)) bySlot.set(row.slotKey, new Set());
    bySlot.get(row.slotKey).add(String(row.technicianId));
  }
  return bySlot;
};

const countActiveHolds = async (slotKeys, serviceId, districtId, cityZoneId) => {
  if (!slotKeys.length) return new Map();
  const query = {
    slotKey: { $in: slotKeys },
    active: true,
    status: "held",
    serviceId: new mongoose.Types.ObjectId(serviceId),
  };
  if (districtId && mongoose.Types.ObjectId.isValid(districtId)) {
    query.districtId = new mongoose.Types.ObjectId(districtId);
  }
  if (cityZoneId && mongoose.Types.ObjectId.isValid(cityZoneId)) {
    query.cityZoneId = new mongoose.Types.ObjectId(cityZoneId);
  }
  const rows = await SlotHold.aggregate([
    { $match: query },
    { $group: { _id: "$slotKey", count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id, row.count]));
};

const capacityKeyPart = (value) => (value ? String(value) : "none");

/**
 * Count configured-capacity usage for each slot. Capacity is scoped to the
 * district/zone when known; without a zone we cannot attribute usage to the
 * customer's area, so slots remain visible and final enforcement happens at
 * booking time.
 */
const countConfiguredCapacityUsage = async ({
  slotKeys,
  serviceId,
  districtId = null,
  cityZoneId = null,
}) => {
  if (!slotKeys.length) return new Map();
  const hasDistrict = Boolean(districtId && mongoose.Types.ObjectId.isValid(districtId));
  const hasZone = Boolean(cityZoneId && mongoose.Types.ObjectId.isValid(cityZoneId));
  if (!hasDistrict && !hasZone) return new Map();

  const scope = `${capacityKeyPart(districtId)}:${capacityKeyPart(cityZoneId)}`;
  const keyToSlot = new Map();
  for (const slotKey of slotKeys) {
    keyToSlot.set(`g:${slotKey}:${scope}`, slotKey);
    if (serviceId && mongoose.Types.ObjectId.isValid(serviceId)) {
      keyToSlot.set(`s:${slotKey}:${serviceId}:${scope}`, slotKey);
    }
  }

  const rows = await SlotCapacity.find({ key: { $in: [...keyToSlot.keys()] } })
    .select("key held confirmed")
    .lean();

  const usedBySlot = new Map();
  for (const row of rows) {
    const slotKey = keyToSlot.get(row.key);
    if (!slotKey) continue;
    const used = Math.max(0, Number(row.held) || 0) + Math.max(0, Number(row.confirmed) || 0);
    usedBySlot.set(slotKey, Math.max(usedBySlot.get(slotKey) || 0, used));
  }
  return usedBySlot;
};

/**
 * Indicative scheduled-slot availability for the bookable days.
 *
 * Default mode uses Admin-configured capacity and does not inspect technician
 * supply. Legacy mode (`checkTechnicianAvailability: true`) reports supply and
 * is retained for diagnostics/tests. Booking creation independently
 * hard-blocks when the slot is full (SLOT_BUSY).
 */
export const getSlotAvailability = async ({
  serviceId = null,
  districtId = null,
  cityZoneId = null,
  latitude = null,
  longitude = null,
  checkTechnicianAvailability = false,
  now = new Date(),
  tz = BUSINESS_TIMEZONE,
} = {}) => {
  const checkTechs = Boolean(checkTechnicianAvailability);
  const slotCapacity = getSlotConfig().slotCapacity;
  if (checkTechs && (!SLOT_AVAILABILITY_ENABLED || !serviceId)) return null;
  if (checkTechs && !mongoose.Types.ObjectId.isValid(serviceId)) return null;

  const normalizedServiceId =
    serviceId && mongoose.Types.ObjectId.isValid(serviceId) ? String(serviceId) : "all";
  const key = cacheKey({
    serviceId: normalizedServiceId,
    districtId,
    cityZoneId,
    checkTechnicianAvailability: checkTechs,
    now,
  });
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  let durationMinutes = DEFAULT_DURATION_MINUTES;
  if (serviceId && mongoose.Types.ObjectId.isValid(serviceId)) {
    const service = await Service.findById(serviceId)
      .select("durationMinutes")
      .lean();
    if (!service && checkTechs) return null;
    if (service && Number(service.durationMinutes) > 0) {
      durationMinutes = Number(service.durationMinutes);
    }
  }
  const fits = durationMinutes + SLOT_TRAVEL_BUFFER_MINUTES <= getSlotDurationMinutes();

  const { from, to } = scheduleBookingWindow(now, tz);
  const days = generateScheduleDays(now, tz);
  const slotKeys = [];
  for (const day of days) {
    for (const slot of generateTimeSlots()) {
      slotKeys.push(`${day.fullDate}|${slot.value}`);
    }
  }

  let techIds = [];
  let confirmedBySlot = new Map();
  let holdsBySlot = new Map();
  let capacityUsedBySlot = new Map();
  if (checkTechs) {
    techIds = await findEligibleTechnicianIds({
      serviceId,
      districtId,
      cityZoneId,
    });
    [confirmedBySlot, holdsBySlot] = await Promise.all([
      countConfirmedSlots(slotKeys, techIds),
      countActiveHolds(slotKeys, serviceId, districtId, cityZoneId),
    ]);
  } else {
    capacityUsedBySlot = await countConfiguredCapacityUsage({
      slotKeys,
      serviceId,
      districtId,
      cityZoneId,
    });
  }

  const dayMap = {};
  let totalAvailableSlots = 0;
  for (const day of days) {
    const daySlots = {};
    for (const slot of generateTimeSlots()) {
      const window = getSlotWindow(day.fullDate, slot.value, tz);
      if (!window || window.slotStartAt < from || window.slotStartAt > to) continue;
      const slotKey = window.slotKey;
      let count = null;
      let remaining = null;
      let slotStatus = fits ? "AVAILABLE" : "UNAVAILABLE";
      let reason = null;
      if (checkTechs) {
        const confirmed = confirmedBySlot.get(slotKey)?.size || 0;
        const holds = holdsBySlot.get(slotKey) || 0;
        count = fits ? Math.max(0, techIds.length - confirmed - holds) : 0;
        slotStatus = availabilityLabel(count);
        if (count > 0) totalAvailableSlots += 1;
      } else if (fits) {
        const used = capacityUsedBySlot.get(slotKey) || 0;
        remaining = Math.max(0, slotCapacity - used);
        slotStatus = availabilityLabel(remaining);
        if (remaining > 0) totalAvailableSlots += 1;
        else reason = "SLOT_FULL";
      }
      if (!fits) reason = "SERVICE_DURATION_EXCEEDS_SLOT";
      daySlots[slot.value] = {
        slotKey,
        slotStartAt: window.slotStartAt,
        slotEndAt: window.slotEndAt,
        label: slot.label,
        technicianCount: count,
        slotCapacity: checkTechs ? null : slotCapacity,
        remainingCapacity: remaining,
        availability: slotStatus,
        ...(reason ? { reason } : {}),
      };
    }
    dayMap[day.fullDate] = daySlots;
  }

  const value = {
    enabled: true,
    generatedAt: now.toISOString(),
    serviceId: serviceId ? String(serviceId) : null,
    districtId: districtId ? String(districtId) : null,
    cityZoneId: cityZoneId ? String(cityZoneId) : null,
    technicianCount: checkTechs ? techIds.length : null,
    technicianCheckSkipped: !checkTechs,
    slotCapacity: checkTechs ? null : slotCapacity,
    maxScheduledJobsPerDay: MAX_SCHEDULED_JOBS_PER_DAY_DEFAULT,
    totalAvailableSlots,
    available: checkTechs
      ? fits && techIds.length > 0 && totalAvailableSlots > 0
      : fits && totalAvailableSlots > 0,
    blocking: checkTechs,
    capacityBlocking: !checkTechs,
    limitedThreshold: LIMITED_THRESHOLD,
    days: dayMap,
  };

  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (cache.size > 500) {
    for (const [cacheEntryKey, entry] of cache) {
      if (entry.expiresAt <= Date.now()) cache.delete(cacheEntryKey);
    }
  }
  return value;
};

export const clearSlotAvailabilityCache = () => cache.clear();
