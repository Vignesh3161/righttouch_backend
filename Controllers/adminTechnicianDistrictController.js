import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";
import technicianDistrictService from "../Services/technicianDistrictService.js";
import { emitTechnicianStateChanged } from "../Utils/technicianRealtime.js";
import {
  assertDistrictInScope,
  assertTechnicianInAdminDistrict,
} from "../Utils/districtScope.js";

// Coverage changes must reach the technician instantly and re-run dispatch so
// newly granted districts start receiving offers (and revoked ones stop).
const refreshTechnicianCoverage = async ({ technicianId, districtId, io, action }) => {
  await emitTechnicianStateChanged({ technicianId, action }).catch(() => {});
  try {
    const { revalidateTechniciansForService } = await import("../Utils/technicianLocation.js");
    await revalidateTechniciansForService(null, districtId || null, null, io);
  } catch (err) {
    console.error("District coverage revalidation error:", err.message);
  }
  try {
    const { broadcastPendingJobsToTechnician } = await import("../Utils/technicianMatching.js");
    await broadcastPendingJobsToTechnician(technicianId, io);
  } catch (err) {
    console.error("District coverage broadcast error:", err.message);
  }
};

const isOwnerOrAdmin = (req) => ["Owner", "Admin"].includes(req.user?.role);
const isValidObjectId = (v) => mongoose.Types.ObjectId.isValid(v);
// Path params arrive as strings — a frontend null/undefined id becomes the
// literal strings "null"/"undefined" (e.g. DELETE .../districts/null).
// Detect those explicitly so the error tells the caller what actually
// happened instead of a generic "Invalid ID".
const isMissingId = (v) =>
  v === undefined ||
  v === null ||
  ["", "null", "undefined"].includes(String(v).trim().toLowerCase());

const idError = (res, code, message) =>
  res.status(400).json({ success: false, code, message, result: {} });

const buildDistrictCoverageResponse = async (technicianId, message, grantedDistrictId = null) => {
  const updatedPermissions = await technicianDistrictService.listTechnicianDistrictPermissions(technicianId);
  const enabledDistricts = updatedPermissions.filter((d) => d.isEnabled !== false);
  const allowedDistricts = enabledDistricts.map((d) => ({
    _id: d.districtId,
    id: d.districtId,
    name: d.name || "",
    code: d.code || "",
    city: d.city || "",
    state: d.state || "",
    isEnabled: true,
    active: d.active,
    isActive: d.isActive,
    isJobEnabled: d.isJobEnabled,
    activeZonesCount: d.activeZonesCount,
    hasActiveZone: d.hasActiveZone,
  }));
  const validDistricts = allowedDistricts.filter(
    (d) => d.isActive !== false && d.isJobEnabled !== false && d.hasActiveZone
  );
  const grantedItem = grantedDistrictId
    ? allowedDistricts.find((d) => String(d.districtId || d._id) === String(grantedDistrictId))
    : null;
  const warning =
    grantedItem && !grantedItem.hasActiveZone
      ? `District "${grantedItem.name || "Selected"}" currently has 0 active zones in Zone Management. Add or activate at least one zone before work approval.`
      : null;

  return {
    success: true,
    message,
    warning,
    result: {
      allowedDistricts,
      enabledDistrictIds: allowedDistricts.map((d) => d.id),
      permissions: updatedPermissions,
      hasValidCoverage: validDistricts.length > 0,
      coveragePending: validDistricts.length === 0,
      warning,
    },
    allowedDistricts,
  };
};

/* =====================================================
   GET TECHNICIAN DISTRICT PERMISSIONS
   GET /api/admin/technicians/:technicianId/districts
===================================================== */
export const getTechnicianDistricts = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { technicianId } = req.params;
    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Invalid technician ID", result: {} });
    }

    const profile = await TechnicianProfile.findById(technicianId)
      .populate("primaryCityId", "name city state country active isRegistrationEnabled isJobEnabled")
      .populate("primaryDistrictId", "name city state country active isRegistrationEnabled isJobEnabled")
      .lean();

    if (!profile) {
      return res.status(404).json({ success: false, message: "Technician profile not found", result: {} });
    }
    await assertTechnicianInAdminDistrict(req, profile);

    const permissions = await TechnicianDistrictPermission.find({ technicianId })
      .populate("districtId", "name city state country active isRegistrationEnabled isJobEnabled")
      .populate("enabledBy", "name email")
      .populate("disabledBy", "name email")
      .lean();

    // Orphaned rows: permission references a district that was deleted
    // (populated districtId === null). They must NOT be rendered as removable
    // district chips — the UI has no districtId to send, which is exactly how
    // DELETE .../districts/null happens. Surface them separately instead.
    const orphanedPermissions = permissions.filter((p) => !p.districtId);
    const activePermissions = permissions.filter((p) => p.districtId);

    const registrationDistrict = profile.primaryCityId || profile.primaryDistrictId || null;
    const registrationDistrictId = registrationDistrict?._id || registrationDistrict || null;
    const primaryDistrictPermission = registrationDistrictId
      ? activePermissions.find(
          (p) =>
            p.districtId &&
            String(p.districtId._id || p.districtId) === String(registrationDistrictId)
        ) || null
      : null;
    const allowedDistrictIds = await technicianDistrictService.getAllowedDistrictsForTechnician(profile);

    return res.status(200).json({
      success: true,
      message: "Technician district permissions fetched",
      result: {
        technicianId,
        registrationDistrict,
        primaryDistrict: registrationDistrict,
        primaryDistrictHasPermission: Boolean(primaryDistrictPermission?.isEnabled),
        primaryDistrictPermission,
        additionalPermissions: activePermissions,
        orphanedPermissions,
        allowedDistrictIds,
        coveragePending: allowedDistrictIds.length === 0,
      },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message, result: {} });
  }
};

/* =====================================================
   ADD TECHNICIAN ADDITIONAL DISTRICT PERMISSION
   POST /api/admin/technicians/:technicianId/districts
===================================================== */
export const addTechnicianDistrictPermission = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { technicianId } = req.params;
    const { districtId } = req.body;

    if (!isValidObjectId(technicianId)) {
      return idError(res, "INVALID_TECHNICIAN_ID", "Invalid technician ID");
    }
    if (isMissingId(districtId)) {
      return idError(res, "MISSING_DISTRICT_ID", "districtId is required in the request body");
    }
    if (!isValidObjectId(districtId)) {
      return idError(res, "INVALID_DISTRICT_ID", "Invalid district ID");
    }
    assertDistrictInScope(req, districtId, "district");

    const result = await technicianDistrictService.addDistrictPermission({
      technicianId,
      districtId,
      adminUserId: req.user.userId,
      adminRole: req.user.role,
    });

    await refreshTechnicianCoverage({
      technicianId,
      districtId,
      io: req.io,
      action: "district_permission_granted",
    });

    const payload = await buildDistrictCoverageResponse(technicianId, result.message, districtId);
    return res.status(200).json(payload);
  } catch (err) {
    return res
      .status(err.statusCode || 400)
      .json({ success: false, code: err.code || "DISTRICT_PERMISSION_ERROR", message: err.message, result: {} });
  }
};

/* =====================================================
   TOGGLE / ENABLE / DISABLE TECHNICIAN DISTRICT PERMISSION
   PATCH /api/admin/technicians/:technicianId/districts/:districtId
===================================================== */
export const toggleTechnicianDistrictPermission = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { technicianId, districtId } = req.params;
    const { isEnabled } = req.body;

    if (!isValidObjectId(technicianId)) {
      return idError(res, "INVALID_TECHNICIAN_ID", "Invalid technician ID");
    }
    if (isMissingId(districtId)) {
      return idError(
        res,
        "MISSING_DISTRICT_ID",
        "districtId path param is missing (got 'null'/empty). The UI likely tried to toggle the primary district or an orphaned permission whose district was deleted — refresh permissions and retry with a real district ID."
      );
    }
    if (!isValidObjectId(districtId)) {
      return idError(res, "INVALID_DISTRICT_ID", "Invalid district ID");
    }
    assertDistrictInScope(req, districtId, "district");
    if (isEnabled === undefined) {
      return res.status(400).json({ success: false, message: "isEnabled boolean parameter is required", result: {} });
    }

    const result = await technicianDistrictService.toggleDistrictPermission({
      technicianId,
      districtId,
      isEnabled: Boolean(isEnabled),
      adminUserId: req.user.userId,
      adminRole: req.user.role,
    });

    await refreshTechnicianCoverage({
      technicianId,
      districtId,
      io: req.io,
      action: isEnabled ? "district_permission_enabled" : "district_permission_disabled",
    });

    const payload = await buildDistrictCoverageResponse(
      technicianId,
      result.message,
      isEnabled ? districtId : null
    );
    return res.status(200).json(payload);
  } catch (err) {
    return res
      .status(err.statusCode || 400)
      .json({ success: false, code: err.code || "DISTRICT_PERMISSION_ERROR", message: err.message, result: {} });
  }
};

/* =====================================================
   REMOVE TECHNICIAN DISTRICT PERMISSION
   DELETE /api/admin/technicians/:technicianId/districts/:districtId
===================================================== */
export const removeTechnicianDistrictPermission = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only" });
    }
    const { technicianId, districtId } = req.params;

    if (!isValidObjectId(technicianId)) {
      return idError(res, "INVALID_TECHNICIAN_ID", "Invalid technician ID");
    }
    if (isMissingId(districtId)) {
      return idError(
        res,
        "MISSING_DISTRICT_ID",
        "districtId path param is missing (got 'null'/empty). The UI likely tried to remove the primary district (which can never be removed this way) or an orphaned permission whose district was deleted — refresh permissions and retry with a real district ID."
      );
    }
    if (!isValidObjectId(districtId)) {
      return idError(res, "INVALID_DISTRICT_ID", "Invalid district ID");
    }
    assertDistrictInScope(req, districtId, "district");

    const result = await technicianDistrictService.removeDistrictPermission({
      technicianId,
      districtId,
      adminUserId: req.user.userId,
      adminRole: req.user.role,
    });

    await refreshTechnicianCoverage({
      technicianId,
      districtId,
      io: req.io,
      action: "district_permission_removed",
    });

    const payload = await buildDistrictCoverageResponse(technicianId, result.message);
    return res.status(200).json(payload);
  } catch (err) {
    return res
      .status(err.statusCode || 400)
      .json({ success: false, code: err.code || "DISTRICT_PERMISSION_ERROR", message: err.message, result: {} });
  }
};

/**
 * PATCH /admin/technicians/:technicianId/service-radius  { serviceRadiusKm }
 * Sets how far (straight-line km) a technician is offered INSTANT jobs.
 * Scheduled jobs keep using approved district/zone, not this radius.
 */
export const updateTechnicianServiceRadius = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only", result: {} });
    }
    const { technicianId } = req.params;
    if (isMissingId(technicianId) || !isValidObjectId(technicianId)) {
      return idError(res, "INVALID_TECHNICIAN_ID", "Valid technicianId is required");
    }
    const raw = Number(req.body?.serviceRadiusKm);
    if (!Number.isFinite(raw) || raw < 1 || raw > 100) {
      return res.status(400).json({ success: false, message: "Service radius must be between 1 and 100 km", result: {} });
    }
    const serviceRadiusKm = Math.round(raw * 10) / 10;

    const tech = await TechnicianProfile.findById(technicianId).select("_id serviceRadiusKm primaryDistrictId enabledDistrictIds allowedCityIds primaryCityId").lean();
    if (!tech) {
      return res.status(404).json({ success: false, message: "Technician profile not found", result: {} });
    }
    await assertTechnicianInAdminDistrict(req, tech);

    const before = Number(tech.serviceRadiusKm) || 10;
    await TechnicianProfile.updateOne({ _id: technicianId }, { $set: { serviceRadiusKm } });

    const { writeAuditLog } = await import("../Utils/audit.js");
    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "TECHNICIAN_SERVICE_RADIUS_UPDATED",
      targetType: "TechnicianProfile",
      targetId: technicianId,
      before: { serviceRadiusKm: before },
      after: { serviceRadiusKm },
      reason: String(req.body?.reason || "").trim() || null,
    }).catch(() => {});

    // A bigger radius can reach jobs that are open right now; a smaller one
    // must withdraw live offers that are now out of range.
    const io = req.io || req.app?.get?.("io") || null;
    (async () => {
      await emitTechnicianStateChanged({ technicianId, action: "service_radius_updated" }).catch(() => {});
      try {
        const { revalidateActiveBroadcasts } = await import("../Utils/technicianLocation.js");
        const fresh = await TechnicianProfile.findById(technicianId).select("location userId").lean();
        const coords = fresh?.location?.coordinates;
        if (Array.isArray(coords) && coords.length === 2 && revalidateActiveBroadcasts) {
          await revalidateActiveBroadcasts(technicianId, coords[1], coords[0], io, fresh.userId ? String(fresh.userId) : undefined);
        }
      } catch (err) {
        console.error("Service radius revalidation error:", err.message);
      }
      try {
        const { broadcastPendingJobsToTechnician } = await import("../Utils/technicianMatching.js");
        await broadcastPendingJobsToTechnician(technicianId, io);
      } catch (err) {
        console.error("Service radius broadcast error:", err.message);
      }
    })();

    return res.status(200).json({
      success: true,
      message: `Service radius set to ${serviceRadiusKm} km`,
      result: { technicianId, serviceRadiusKm, previousServiceRadiusKm: before },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, result: {} });
  }
};
