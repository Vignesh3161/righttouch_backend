import mongoose from "mongoose";
import CityZone from "../Schemas/CityZone.js";
import Service from "../Schemas/Service.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import { writeAuditLog } from "../Utils/audit.js";
import {
  sanitizePolygon,
  assertZonePlacement,
  seedZoneServices,
  setZoneServicesForZone,
  removeZoneServiceMapping,
  deleteZoneCascade,
  recordPolygonVersion,
  withZoneWriteTransaction,
  normalizeZoneServiceMode,
  ZONE_SERVICE_MODES,
} from "../Services/zoneWriteService.js";
import { grantZoneToDistrictTechnicians } from "../Services/technicianDistrictService.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const isOwnerOrAdmin = (req) => ["Owner", "Admin"].includes(req.user?.role);
const isOwner = (req) => String(req.user?.role || "").toLowerCase() === "owner";
const isValidObjectId = (v) => mongoose.Types.ObjectId.isValid(v);

// Strict boolean parsing — Boolean("false") === true is a classic bug,
// so string query/body values must be parsed explicitly.
const parseBoolean = (v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(s)) return true;
    if (["false", "0", "no", "n", "off"].includes(s)) return false;
  }
  return Boolean(v);
};

/* =====================================================
   LIST CITY ZONES
   ===================================================== */
export const listCityZones = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { operationalCityId, active } = req.query;
    const filter = {};
    if (operationalCityId && !isValidObjectId(operationalCityId)) {
      return res.status(400).json({ success: false, message: "Invalid operationalCityId", result: [] });
    }
    const scopedDistrictIds = resolveScopedDistrictIds(req, operationalCityId || null);
    if (scopedDistrictIds) {
      filter.operationalCityId =
        scopedDistrictIds.length === 1 ? scopedDistrictIds[0] : { $in: scopedDistrictIds };
    }
    if (active !== undefined && active !== "") filter.active = parseBoolean(active);

    const zones = await CityZone.find(filter)
      .populate("operationalCityId", "name")
      .sort({ updatedAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: "City zones fetched",
      result: zones,
      meta: { count: zones.length },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   GET SINGLE CITY ZONE
   ===================================================== */
export const getCityZone = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid zone ID", result: {} });
    }

    const zone = await CityZone.findById(id)
      .populate("operationalCityId", "name")
      .lean();

    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId?._id || zone.operationalCityId, "zone");

    return res.status(200).json({ success: true, result: zone });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   CREATE CITY ZONE
   ===================================================== */
export const createCityZone = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }

    const {
      operationalCityId,
      name,
      zoneCode,
      active = true,
      description,
      serviceMode = "INHERIT",
      grantMode = "DISTRICT_PERMISSION",
    } = req.body;
    const polygon = req.body.polygon;

    const normalizedServiceMode = normalizeZoneServiceMode(serviceMode);
    if (
      serviceMode != null &&
      String(serviceMode).trim().toUpperCase() !== normalizedServiceMode
    ) {
      return res.status(400).json({
        success: false,
        message: `serviceMode must be one of: ${ZONE_SERVICE_MODES.join(", ")}`,
        result: {},
      });
    }
    const normalizedGrantMode = String(grantMode || "DISTRICT_PERMISSION").trim().toUpperCase();
    if (!["DISTRICT_PERMISSION", "ALL_APPROVED", "NONE"].includes(normalizedGrantMode)) {
      return res.status(400).json({
        success: false,
        message: "grantMode must be one of: DISTRICT_PERMISSION, ALL_APPROVED, NONE",
        result: {},
      });
    }

    if (!operationalCityId || !isValidObjectId(operationalCityId)) {
      return res.status(400).json({ success: false, message: "Valid operationalCityId is required", result: {} });
    }
    assertDistrictInScope(req, operationalCityId, "district");
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: "name is required", result: {} });
    }
    if (!zoneCode || !zoneCode.trim()) {
      return res.status(400).json({ success: false, message: "zoneCode is required", result: {} });
    }

    // B-05 canonical geometry validation (same sanitizer as the geofence path).
    const validation = sanitizePolygon(polygon);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: "Invalid GeoJSON Polygon", errors: validation.errors, result: {} });
    }

    // B-05 canonical placement: district containment + overlap vs active zones.
    const placement = await assertZonePlacement({
      sanitizedPolygon: validation.sanitizedPolygon,
      districtId: operationalCityId,
    });
    if (!placement.ok) {
      return res.status(placement.status === 404 ? 404 : placement.status).json({
        success: false,
        code: placement.code,
        message: placement.message,
        result: {},
      });
    }

    const actorId = req.user?.userId || req.user?._id || null;
    let zone;
    let seeded = { total: 0, enabled: 0, disabled: 0, mode: normalizedServiceMode };
    let granted = 0;
    try {
      const out = await withZoneWriteTransaction(async (session) => {
        const docs = await CityZone.create(
          [
            {
              operationalCityId,
              name: name.trim(),
              zoneCode: zoneCode.trim().toUpperCase(),
              polygon: validation.sanitizedPolygon,
              active: parseBoolean(active),
              serviceMode: normalizedServiceMode,
              description: description || null,
            },
          ],
          session ? { session } : {}
        );
        const created = Array.isArray(docs) ? docs[0] : docs;
        const seededResult = await seedZoneServices({
          zone: created,
          serviceMode: normalizedServiceMode,
          actorId,
          session,
        });
        await recordPolygonVersion(
          {
            entityType: "CITY_ZONE",
            entityId: created._id,
            polygon: validation.sanitizedPolygon,
            changedBy: actorId,
            changeReason: "Initial CityZone Creation",
          },
          session
        );
        let grantedCount = 0;
        if (created.active !== false) {
          const grantResult = await grantZoneToDistrictTechnicians({
            zoneId: created._id,
            districtId: operationalCityId,
            adminUserId: actorId,
            reason: "Auto-granted on zone creation",
            session,
          });
          grantedCount = grantResult.granted;
        }
        return { created, seeded, granted: grantedCount };
      });
      zone = out.result.created;
      seeded = out.result.seeded;
      granted = out.result.granted;
    } catch (e) {
      if (e.code === 11000) {
        return res.status(409).json({ success: false, message: "Zone code already exists", result: {} });
      }
      throw e;
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "CITY_ZONE_CREATED",
      targetType: "CityZone",
      targetId: zone._id,
      after: {
        name: zone.name,
        zoneCode: zone.zoneCode,
        active: zone.active,
        serviceMode: seeded.mode,
        seededServices: seeded,
        grantedTechnicians: granted,
      },
    });

    return res.status(201).json({
      success: true,
      message: `City zone created (${seeded.enabled} services enabled, ${seeded.disabled} disabled)`,
      result: {
        ...zone.toObject(),
        seededServices: seeded,
        seededDisabledServices: seeded.disabled,
        grantedTechnicians: granted,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: "Zone code already exists", result: {} });
    }
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   UPDATE CITY ZONE
   ===================================================== */
export const updateCityZone = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid zone ID", result: {} });
    }

    const existing = await CityZone.findById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, existing.operationalCityId, "zone");

    const update = {};
    if (req.body.name !== undefined) {
      if (!String(req.body.name).trim()) {
        return res.status(400).json({ success: false, message: "name cannot be empty", result: {} });
      }
      update.name = String(req.body.name).trim();
    }
    if (req.body.zoneCode !== undefined) {
      if (!String(req.body.zoneCode).trim()) {
        return res.status(400).json({ success: false, message: "zoneCode cannot be empty", result: {} });
      }
      update.zoneCode = String(req.body.zoneCode).trim().toUpperCase();
    }
    if (req.body.active !== undefined) update.active = parseBoolean(req.body.active);
    if (req.body.description !== undefined) update.description = req.body.description || null;
    if (req.body.serviceMode !== undefined) {
      const mode = normalizeZoneServiceMode(req.body.serviceMode);
      if (String(req.body.serviceMode).trim().toUpperCase() !== mode) {
        return res.status(400).json({
          success: false,
          message: `serviceMode must be one of: ${ZONE_SERVICE_MODES.join(", ")}`,
          result: {},
        });
      }
      update.serviceMode = mode;
    }
    let sanitizedPolygon = null;
    if (req.body.polygon !== undefined) {
      // B-05 canonical geometry validation (same sanitizer as the geofence path).
      const validation = sanitizePolygon(req.body.polygon);
      if (!validation.valid) {
        return res.status(400).json({ success: false, message: "Invalid GeoJSON Polygon", errors: validation.errors, result: {} });
      }
      sanitizedPolygon = validation.sanitizedPolygon;
      // B-05 canonical placement recheck (excluding self) on geometry change.
      const placement = await assertZonePlacement({
        sanitizedPolygon,
        districtId: existing.operationalCityId,
        excludeZoneId: id,
      });
      if (!placement.ok) {
        return res.status(placement.status === 404 ? 404 : placement.status).json({
          success: false,
          code: placement.code,
          message: placement.message,
          result: {},
        });
      }
      update.polygon = sanitizedPolygon;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update", result: {} });
    }

    const actorId = req.user?.userId || req.user?._id || null;
    const {
      result: { updated: zone },
    } = await withZoneWriteTransaction(async (session) => {
      const opts = { returnDocument: "after", runValidators: true, ...(session ? { session } : {}) };
      const updated = await CityZone.findByIdAndUpdate(id, update, opts);
      if (sanitizedPolygon) {
        await recordPolygonVersion(
          {
            entityType: "CITY_ZONE",
            entityId: id,
            polygon: sanitizedPolygon,
            changedBy: actorId,
            changeReason: "CityZone Boundary Update",
          },
          session
        );
      }
      return { updated };
    });

    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId?._id || zone.operationalCityId, "zone");

    if (existing.active === false && zone.active === true) {
      await grantZoneToDistrictTechnicians({
        zoneId: zone._id,
        districtId: zone.operationalCityId,
        adminUserId: actorId,
        reason: "Auto-granted on zone re-activation",
      }).catch((err) => console.error("Zone reactivation permission grant failed:", err.message));
    }

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "CITY_ZONE_UPDATED",
      targetType: "CityZone",
      targetId: zone._id,
      before: {
        name: existing.name,
        zoneCode: existing.zoneCode,
        active: existing.active,
        serviceMode: existing.serviceMode,
      },
      after: {
        name: zone.name,
        zoneCode: zone.zoneCode,
        active: zone.active,
        serviceMode: zone.serviceMode,
      },
    });

    return res.status(200).json({
      success: true,
      message: "City zone updated",
      result: zone,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: "Zone code already exists", result: {} });
    }
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   DELETE CITY ZONE
   ===================================================== */
export const deleteCityZone = async (req, res) => {
  try {
    if (!isOwner(req)) {
      return res.status(403).json({ success: false, message: "Owner access only" });
    }
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid zone ID", result: {} });
    }

    const existingZone = await CityZone.findById(id).select("operationalCityId").lean();
    if (!existingZone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, existingZone.operationalCityId, "zone");

    const zone = await deleteZoneCascade({
      zoneId: id,
      actorId: req.user?.userId || req.user?._id || null,
      io: req.io,
    });
    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId?._id || zone.operationalCityId, "zone");

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "CITY_ZONE_DELETED",
      targetType: "CityZone",
      targetId: id,
      before: { name: zone.name, zoneCode: zone.zoneCode },
    });

    return res.status(200).json({ success: true, message: "City zone deleted", result: {} });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        success: false,
        code: err.code,
        message: err.message,
        details: err.details || undefined,
        result: {},
      });
    }
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   ZONE-SERVICE MAPPING — LIST
   ===================================================== */
export const listZoneServiceMappings = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { zoneId, serviceId, active } = req.query;
    const filter = {};
    if (zoneId) {
      if (!isValidObjectId(zoneId)) {
        return res.status(400).json({ success: false, message: "Invalid zoneId", result: [] });
      }
      if (shouldEnforceDistrictScope(req)) {
        const z = await CityZone.findById(zoneId).select("operationalCityId").lean();
        if (!z) {
          return res.status(404).json({ success: false, message: "City zone not found", result: [] });
        }
        assertDistrictInScope(req, z.operationalCityId, "zone");
      }
      filter.zoneId = zoneId;
    } else if (shouldEnforceDistrictScope(req)) {
      const scopedDistrictIds = resolveScopedDistrictIds(req);
      const scopedZoneIds = await CityZone.find({
        operationalCityId: { $in: scopedDistrictIds },
      }).distinct("_id");
      filter.zoneId = { $in: scopedZoneIds };
    }
    if (serviceId) {
      if (!isValidObjectId(serviceId)) {
        return res.status(400).json({ success: false, message: "Invalid serviceId", result: [] });
      }
      filter.serviceId = serviceId;
    }
    if (active !== undefined && active !== "") filter.active = parseBoolean(active);

    const mappings = await ZoneServiceMapping.find(filter)
      .populate("zoneId", "name zoneCode")
      .populate("serviceId", "serviceName")
      .sort({ updatedAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      result: mappings,
      meta: { count: mappings.length },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   ZONE-SERVICE MAPPING — CREATE (BULK)
   ===================================================== */
export const createZoneServiceMappings = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }

    const { zoneId, serviceIds } = req.body;
    if (!zoneId || !isValidObjectId(zoneId)) {
      return res.status(400).json({ success: false, message: "Valid zoneId is required", result: {} });
    }
    if (!Array.isArray(serviceIds) || serviceIds.length === 0) {
      return res.status(400).json({ success: false, message: "serviceIds array is required", result: {} });
    }

    const zone = await CityZone.findById(zoneId).lean();
    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId?._id || zone.operationalCityId, "zone");

    const validServiceIds = serviceIds.filter((id) => isValidObjectId(id));
    if (validServiceIds.length === 0) {
      return res.status(400).json({ success: false, message: "No valid serviceIds provided", result: {} });
    }

    const availabilityResult = await setZoneServicesForZone({
      districtId: zone.operationalCityId,
      cityZoneId: zone._id,
      serviceIds: validServiceIds,
      enabled: true,
      actorId: req.user?.userId || null,
    });

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ZONE_SERVICE_MAPPINGS_CREATED",
      targetType: "ZoneServiceMapping",
      targetId: zoneId,
      after: { zoneCode: zone.zoneCode, serviceCount: validServiceIds.length },
    });

    // B-12: newly mapped services may newly authorize offers — backfill.
    const { backfillBroadcastsForScope } = await import("../Utils/technicianLocation.js");
    await backfillBroadcastsForScope({ districtId: zone.operationalCityId, cityZoneId: zone._id, io: req.io })
      .catch((e) => console.warn("mapping create backfill warning:", e.message));

    return res.status(201).json({
      success: true,
      message: "Zone-service mappings created",
      result: {
        serviceCount: validServiceIds.length,
        availability: availabilityResult,
      },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   ZONE-SERVICE MAPPING — DELETE
   ===================================================== */
export const deleteZoneServiceMapping = async (req, res) => {
  try {
    if (!isOwner(req)) {
      return res.status(403).json({ success: false, message: "Owner access only" });
    }

    const { zoneId, serviceId } = req.params;
    if (!isValidObjectId(zoneId) || !isValidObjectId(serviceId)) {
      return res.status(400).json({ success: false, message: "Invalid zoneId or serviceId", result: {} });
    }

    const zone = await CityZone.findById(zoneId).select("operationalCityId").lean();
    if (!zone?.operationalCityId) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId, "zone");

    // Delete the mandatory mapping and every zone-level override in one
    // transaction so the resolver cannot resurrect the service via fallback.
    const removed = await removeZoneServiceMapping({
      serviceId,
      districtId: zone.operationalCityId,
      cityZoneId: zone._id,
    });
    if (!removed.mapping) {
      return res.status(404).json({ success: false, message: "Mapping not found", result: {} });
    }

    // B-12: deleting the mandatory mapping invalidates live offers — expire.
    const { revalidateTechniciansForService } = await import("../Utils/technicianLocation.js");
    await revalidateTechniciansForService(serviceId, zone.operationalCityId, zoneId, req.io)
      .catch((e) => console.warn("mapping delete revalidation warning:", e.message));

    return res.status(200).json({ success: true, message: "Zone-service mapping deleted", result: {} });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   BULK TOGGLE — enable/disable all services in a zone
   ===================================================== */
export const toggleZoneServices = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }

    const { zoneId } = req.params;
    const { active } = req.body;

    if (!isValidObjectId(zoneId)) {
      return res.status(400).json({ success: false, message: "Invalid zone ID", result: {} });
    }
    if (typeof active === "string") {
      // Accept "true"/"false" strings from form/query clients
      const parsed = parseBoolean(active);
      req.body.active = parsed;
    }
    const targetActive = req.body.active;
    if (typeof targetActive !== "boolean") {
      return res.status(400).json({ success: false, message: "active must be a boolean", result: {} });
    }

    const zone = await CityZone.findById(zoneId).select("_id operationalCityId").lean();
    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: {} });
    }
    assertDistrictInScope(req, zone.operationalCityId?._id || zone.operationalCityId, "zone");

    // Upsert a mapping for every active service so legacy zones with no
    // mapping rows can still be bulk-enabled/disabled by the admin.
    const activeServices = await Service.find({ isActive: true }).select("_id").lean();
    let result = { modifiedCount: 0, upsertedCount: 0 };
    if (activeServices.length) {
      result = await ZoneServiceMapping.bulkWrite(
        activeServices.map((svc) => ({
          updateOne: {
            filter: { zoneId, serviceId: svc._id },
            update: {
              $set: { active: targetActive },
              $setOnInsert: {
                zoneId,
                serviceId: svc._id,
                approvedBy: req.user?.userId || null,
                approvedAt: new Date(),
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    }

    // Keep the ServiceAvailability ZONE overrides in sync so the unified
    // resolver (ZoneServiceMapping + ServiceAvailability) stays consistent
    // for both zoneRestricted and non-restricted services.
    try {
      const ServiceAvailability = mongoose.model("ServiceAvailability");
      const mappings = await ZoneServiceMapping.find({ zoneId }).select("serviceId").lean();
      if (mappings.length) {
        const ops = mappings.map((m) => ({
          updateOne: {
            filter: {
              serviceId: m.serviceId,
              districtId: zone.operationalCityId,
              cityZoneId: new mongoose.Types.ObjectId(zoneId),
              scope: "ZONE",
            },
            update: {
              $set: {
                serviceId: m.serviceId,
                districtId: zone.operationalCityId,
                cityZoneId: new mongoose.Types.ObjectId(zoneId),
                scope: "ZONE",
                status: targetActive ? "ENABLED" : "DISABLED",
                updatedBy: req.user?.userId || null,
              },
            },
            upsert: true,
          },
        }));
        await ServiceAvailability.bulkWrite(ops, { ordered: false });
      }
    } catch (e) {
      console.warn("toggleZoneServices sync warning:", e.message);
    }

    // B-12: bulk mapping flips revalidate (disable) or backfill (enable).
    if (targetActive) {
      const { backfillBroadcastsForScope } = await import("../Utils/technicianLocation.js");
      await backfillBroadcastsForScope({ districtId: zone.operationalCityId, cityZoneId: zone._id, io: req.io })
        .catch((e) => console.warn("mapping bulk-enable backfill warning:", e.message));
    } else {
      const { revalidateTechniciansForService } = await import("../Utils/technicianLocation.js");
      await revalidateTechniciansForService(null, zone.operationalCityId, zone._id, req.io)
        .catch((e) => console.warn("mapping bulk-disable revalidation warning:", e.message));
    }

    return res.status(200).json({
      success: true,
      message: `${targetActive ? "Enabled" : "Disabled"} ${(result.modifiedCount || 0) + (result.upsertedCount || 0)} service mappings`,
      result: { modifiedCount: (result.modifiedCount || 0) + (result.upsertedCount || 0) },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};

/* =====================================================
   ZONE TECHNICIAN CANDIDATES — techs physically inside the zone
   polygon but NOT yet Admin-approved (required architecture:
   registration ≠ approval; admin approves via
   POST /api/admin/technicians/:technicianId/city-zones)
   ===================================================== */
export const listZoneTechnicianCandidates = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { zoneId } = req.params;
    if (!isValidObjectId(zoneId)) {
      return res.status(400).json({ success: false, message: "Invalid zone ID", result: [] });
    }
    const zone = await CityZone.findById(zoneId).select("_id name zoneCode polygon active operationalCityId").lean();
    if (!zone) {
      return res.status(404).json({ success: false, message: "City zone not found", result: [] });
    }
    assertDistrictInScope(req, zone.operationalCityId, "zone");
    if (!zone.polygon) {
      return res.status(400).json({ success: false, message: "Zone has no polygon", result: [] });
    }
    const TechnicianProfile = mongoose.model("TechnicianProfile");
    const zoneObjId = new mongoose.Types.ObjectId(zoneId);
    // Techs whose live GPS is inside the zone but who lack approval
    const candidates = await TechnicianProfile.find({
      location: { $geoIntersects: { $geometry: zone.polygon } },
      enabledCityZoneIds: { $ne: zoneObjId },
    })
      .select("_id userId location cityZoneId currentCityZoneId enabledCityZoneIds workStatus availability")
      .populate("userId", "fname lname mobileNumber")
      .limit(100)
      .lean();
    const approvedCount = await TechnicianProfile.countDocuments({ enabledCityZoneIds: zoneObjId });
    return res.status(200).json({
      success: true,
      message: "Zone technician candidates fetched (registration ≠ approval)",
      result: candidates,
      meta: { candidateCount: candidates.length, approvedCount, zoneActive: zone.active },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
  }
};
