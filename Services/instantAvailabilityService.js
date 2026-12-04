import mongoose from "mongoose";
import Service from "../Schemas/Service.js";
import { findEligibleTechniciansForService } from "../Utils/technicianMatching.js";

const MAX_PRECHECK_LIMIT = 20;

const toCoordinate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
};

export const checkInstantAvailability = async ({
  serviceId,
  latitude,
  longitude,
  cityZoneId = null,
  address = null,
  limit = 1,
} = {}) => {
  if (!serviceId || !mongoose.Types.ObjectId.isValid(serviceId)) {
    return { available: false, eligibleCount: 0, reason: "INVALID_SERVICE_ID" };
  }

  const service = await Service.findById(serviceId).select("_id isActive").lean();
  if (!service || service.isActive === false) {
    return { available: false, eligibleCount: 0, reason: "SERVICE_UNAVAILABLE" };
  }

  const lat = toCoordinate(address?.latitude ?? latitude);
  const lng = toCoordinate(address?.longitude ?? longitude);
  if (lat === null || lng === null) {
    return { available: false, eligibleCount: 0, reason: "LOCATION_REQUIRED" };
  }

  const boundedLimit = Math.max(
    1,
    Math.min(Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 1, MAX_PRECHECK_LIMIT)
  );

  const candidates = await findEligibleTechniciansForService({
    serviceId,
    address: {
      ...(address || {}),
      latitude: lat,
      longitude: lng,
      cityZoneId: cityZoneId || address?.cityZoneId || null,
    },
    enableGeo: true,
    limit: boundedLimit,
    bookingType: "instant",
    cityZoneId: cityZoneId || address?.cityZoneId || null,
  });

  const eligibleCount = Array.isArray(candidates) ? candidates.length : 0;
  return {
    available: eligibleCount > 0,
    eligibleCount,
    reason: eligibleCount > 0 ? null : "NO_ELIGIBLE_TECHNICIAN",
  };
};

export const buildInstantUnavailableResponse = ({ serviceId, serviceName = null, availability }) => ({
  success: false,
  message: "No technicians are currently available for this service. Please try again shortly or schedule it for later.",
  code: "NO_ELIGIBLE_TECHNICIAN",
  result: {
    services: [
      {
        serviceId: String(serviceId),
        serviceName,
        available: false,
        eligibleCount: availability?.eligibleCount ?? 0,
        reason: availability?.reason || "NO_ELIGIBLE_TECHNICIAN",
      },
    ],
  },
});
