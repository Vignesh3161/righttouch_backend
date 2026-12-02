import mongoose from "mongoose";
import OperationalCity from "../Schemas/OperationalCity.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";

const createScopeError = (message, statusCode = 403, code = "DISTRICT_ACCESS_DENIED", details = undefined) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
};

export const isOwnerActor = (reqOrUser) => {
  const user = reqOrUser?.user || reqOrUser;
  return String(user?.role || "").trim().toLowerCase() === "owner";
};

export const isAdminActor = (reqOrUser) => {
  const user = reqOrUser?.user || reqOrUser;
  return String(user?.role || "").trim().toLowerCase() === "admin";
};

/**
 * Returns true when district scoping must be enforced for the caller.
 * Every authenticated Admin going through Auth.js has districtScopeEnforced === true
 * (or an explicit assignedDistricts array). Direct controller unit tests that
 * mock `{ user: { role: "Admin" } }` without Auth.js or assignedDistricts keep
 * existing behavior unless assignedDistricts / districtScopeEnforced is set.
 */
export const shouldEnforceDistrictScope = (reqOrUser) => {
  const user = reqOrUser?.user || reqOrUser;
  if (!user || isOwnerActor(user)) return false;
  if (!isAdminActor(user)) return false;
  return Boolean(user.districtScopeEnforced || Array.isArray(user.assignedDistricts));
};

export const getAssignedDistrictIds = (reqOrUser) => {
  const user = reqOrUser?.user || reqOrUser;
  if (!shouldEnforceDistrictScope(user)) return null;

  const ids = Array.isArray(user.assignedDistricts)
    ? user.assignedDistricts.map((d) => String(d?._id || d)).filter((id) => mongoose.Types.ObjectId.isValid(id))
    : [];

  if (ids.length === 0) {
    throw createScopeError(
      "No operational district is assigned to your Admin account. Please contact an Owner.",
      403,
      "ADMIN_NO_DISTRICT_ASSIGNED"
    );
  }
  return Array.from(new Set(ids));
};

export const getAssignedDistrictObjectIds = (reqOrUser) => {
  const ids = getAssignedDistrictIds(reqOrUser);
  if (!ids) return null;
  return ids.map((id) => new mongoose.Types.ObjectId(id));
};

/**
 * Resolves the effective ObjectId[] district filter for list queries.
 * - Owner + no requestedDistrictId -> null (all districts)
 * - Owner + requestedDistrictId -> [ObjectId(requestedDistrictId)]
 * - Admin + no requestedDistrictId -> assignedDistrictObjectIds
 * - Admin + requestedDistrictId -> verifies requestedDistrictId is assigned, returns [ObjectId(requestedDistrictId)]
 */
export const resolveScopedDistrictIds = (reqOrUser, requestedDistrictId = null) => {
  const assigned = getAssignedDistrictIds(reqOrUser);

  if (requestedDistrictId && String(requestedDistrictId).toLowerCase() !== "all") {
    if (!mongoose.Types.ObjectId.isValid(requestedDistrictId)) {
      throw createScopeError("Invalid district ID", 400, "INVALID_DISTRICT_ID");
    }
    const reqStr = String(requestedDistrictId);
    if (assigned && !assigned.includes(reqStr)) {
      throw createScopeError(
        "You do not have access to this operational district.",
        403,
        "DISTRICT_ACCESS_DENIED",
        { districtId: reqStr }
      );
    }
    return [new mongoose.Types.ObjectId(reqStr)];
  }

  return assigned ? assigned.map((id) => new mongoose.Types.ObjectId(id)) : null;
};

export const assertDistrictInScope = (reqOrUser, targetDistrictId, label = "district") => {
  const assigned = getAssignedDistrictIds(reqOrUser);
  if (!assigned) return; // Owner or unscoped unit-test context

  const targetStr = targetDistrictId ? String(targetDistrictId?._id || targetDistrictId) : "";
  if (!targetStr || !assigned.includes(targetStr)) {
    throw createScopeError(
      `Access denied: this ${label} is outside your assigned district(s).`,
      403,
      "DISTRICT_ACCESS_DENIED",
      { districtId: targetStr || null }
    );
  }
};

export const assertAnyDistrictInScope = (reqOrUser, candidateDistrictIds = [], label = "record") => {
  const assigned = getAssignedDistrictIds(reqOrUser);
  if (!assigned) return;

  const validCandidates = (Array.isArray(candidateDistrictIds) ? candidateDistrictIds : [candidateDistrictIds])
    .filter(Boolean)
    .map((id) => String(id?._id || id));

  const intersects = validCandidates.some((id) => assigned.includes(id));
  if (!intersects) {
    throw createScopeError(
      `Access denied: this ${label} is outside your assigned district(s).`,
      403,
      "DISTRICT_ACCESS_DENIED"
    );
  }
};

/**
 * Resolves all district IDs associated with a technician profile
 * (primaryCityId, primaryDistrictId, enabledDistrictIds, allowedCityIds, and active TechnicianDistrictPermission rows).
 */
export const getTechnicianAssociatedDistrictIds = async (technician) => {
  if (!technician) return [];
  const techId = technician._id || technician;
  const ids = new Set();

  if (typeof technician === "object" && technician !== null) {
    if (technician.primaryCityId) ids.add(String(technician.primaryCityId?._id || technician.primaryCityId));
    if (technician.primaryDistrictId) ids.add(String(technician.primaryDistrictId?._id || technician.primaryDistrictId));
    if (Array.isArray(technician.enabledDistrictIds)) {
      technician.enabledDistrictIds.forEach((d) => d && ids.add(String(d?._id || d)));
    }
    if (Array.isArray(technician.allowedCityIds)) {
      technician.allowedCityIds.forEach((d) => d && ids.add(String(d?._id || d)));
    }
  }

  if (mongoose.Types.ObjectId.isValid(techId)) {
    const perms = await TechnicianDistrictPermission.find({
      technicianId: techId,
      isEnabled: true,
    })
      .select("districtId")
      .lean();
    perms.forEach((p) => p?.districtId && ids.add(String(p.districtId)));
  }

  return Array.from(ids);
};

export const assertTechnicianInAdminDistrict = async (reqOrUser, technician) => {
  const assigned = getAssignedDistrictIds(reqOrUser);
  if (!assigned) return;

  if (!technician) {
    throw createScopeError("Technician not found", 404, "TECHNICIAN_NOT_FOUND");
  }

  const assocIds = await getTechnicianAssociatedDistrictIds(technician);
  assertAnyDistrictInScope(reqOrUser, assocIds, "technician");
};

/**
 * Builds a MongoDB TechnicianProfile filter matching any technician in `districtObjectIds`.
 */
export const buildTechnicianDistrictFilter = async (districtObjectIds) => {
  if (!districtObjectIds || districtObjectIds.length === 0) return null;

  const distPerms = await TechnicianDistrictPermission.find({
    districtId: { $in: districtObjectIds },
    isEnabled: true,
  })
    .select("technicianId")
    .lean();

  const permTechIds = distPerms.map((p) => p.technicianId);

  return {
    $or: [
      { primaryCityId: { $in: districtObjectIds } },
      { primaryDistrictId: { $in: districtObjectIds } },
      { enabledDistrictIds: { $in: districtObjectIds } },
      { allowedCityIds: { $in: districtObjectIds } },
      ...(permTechIds.length > 0 ? [{ _id: { $in: permTechIds } }] : []),
    ],
  };
};

/**
 * Loads normalized district/city names for the Admin's assigned districts
 * (used for matching Customer Address.city or legacy string city fields).
 */
export const getAssignedDistrictNames = async (reqOrUser) => {
  const objIds = getAssignedDistrictObjectIds(reqOrUser);
  if (!objIds) return null;

  const districts = await OperationalCity.find({ _id: { $in: objIds } })
    .select("name city")
    .lean();

  const names = new Set();
  for (const d of districts) {
    if (d.name) names.add(String(d.name).trim());
    if (d.city) names.add(String(d.city).trim());
  }
  return Array.from(names).filter(Boolean);
};
