import mongoose from "mongoose";
import TechnicianSkillRequest from "../Schemas/TechnicianSkillRequest.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import Service from "../Schemas/Service.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import { writeAuditLog } from "../Utils/audit.js";
import { getIo } from "../Utils/ioAccess.js";
import { emitTechnicianStateChanged } from "../Utils/technicianRealtime.js";
import { SOCKET_EVENTS, SOCKET_ROOMS } from "../Utils/socketConstants.js";
import { notify, notifyAdmins } from "./notificationService.js";
import {
  assertTechnicianInAdminDistrict,
  buildTechnicianDistrictFilter,
  getAssignedDistrictObjectIds,
} from "../Utils/districtScope.js";

/**
 * Technician skill requests.
 *
 * Approved technicians cannot add skills to themselves: a new skill decides
 * which jobs they are dispatched, so it needs an admin review. During
 * onboarding (before approval) the profile can still list skills directly;
 * the owner reviews the whole profile at approval time.
 */

export const SKILL_APPROVAL_STATUSES = Object.freeze(["approved"]);
const MAX_REASON = 500;
const MAX_DOCS = 5;

const fail = (statusCode, message, code) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const idOf = (s) => String(s?.serviceId?._id || s?.serviceId || s || "");

export const requiresSkillApproval = (technician) =>
  SKILL_APPROVAL_STATUSES.includes(String(technician?.workStatus || ""));

/** Service ids in `nextSkills` that the technician does not have yet. */
export const addedSkillIds = (technician, nextSkills) => {
  const current = new Set((technician?.skills || []).map(idOf));
  return [...new Set((Array.isArray(nextSkills) ? nextSkills : []).map(idOf).filter(Boolean))].filter(
    (sid) => !current.has(sid)
  );
};

/**
 * Profile-update paths call this. Removing skills is always allowed; adding
 * one as an approved technician is refused with a pointer to the request flow.
 */
export const assertNoUnreviewedSkillAdds = (technician, nextSkills) => {
  if (!requiresSkillApproval(technician)) return;
  const added = addedSkillIds(technician, nextSkills);
  if (added.length > 0) {
    const err = fail(
      403,
      "New skills need admin approval. Submit a skill request from the Skills screen.",
      "SKILL_APPROVAL_REQUIRED"
    );
    err.details = { serviceIds: added };
    throw err;
  }
};

const shape = (doc) => {
  const d = doc?.toObject ? doc.toObject() : doc;
  const tech = d?.technicianId && typeof d.technicianId === "object" ? d.technicianId : null;
  const user = tech?.userId && typeof tech.userId === "object" ? tech.userId : null;
  const reviewer = d?.reviewedBy && typeof d.reviewedBy === "object" ? d.reviewedBy : null;
  const service = d?.serviceId && typeof d.serviceId === "object" ? d.serviceId : null;
  return {
    ...d,
    technicianId: tech?._id || d?.technicianId,
    serviceId: service?._id || d?.serviceId,
    technicianName: user ? `${user.fname || ""} ${user.lname || ""}`.trim() || "Technician" : undefined,
    technicianMobile: user?.mobileNumber || undefined,
    technicianEmail: user?.email || undefined,
    technicianWorkStatus: tech?.workStatus || undefined,
    reviewedBy: reviewer?._id || d?.reviewedBy || null,
    reviewedByName: reviewer ? `${reviewer.fname || ""} ${reviewer.lname || ""}`.trim() || reviewer.email || "Admin" : undefined,
    reviewedByEmail: reviewer?.email || undefined,
    reviewedByRole: reviewer?.role || undefined,
    skill: service?.serviceName || d?.serviceName || undefined,
  };
};

/** Technician submits one request per service. */
export const createSkillRequests = async ({
  technicianProfileId,
  userId,
  serviceIds,
  experienceYears = 0,
  reason = "",
  documentUrls = [],
}) => {
  if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
    throw fail(401, "Unauthorized", "UNAUTHORIZED");
  }
  const ids = [...new Set((Array.isArray(serviceIds) ? serviceIds : [serviceIds]).map(String))].filter(Boolean);
  if (ids.length === 0) throw fail(400, "serviceId is required", "VALIDATION_ERROR");
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw fail(400, "Invalid serviceId", "VALIDATION_ERROR");
  if (ids.length > 10) throw fail(400, "At most 10 services per request", "VALIDATION_ERROR");

  const exp = Number(experienceYears);
  if (!Number.isFinite(exp) || exp < 0 || exp > 15) {
    throw fail(400, "Experience must be between 0 and 15 years", "VALIDATION_ERROR");
  }
  const cleanReason = String(reason || "").trim().slice(0, MAX_REASON) || "Requested from the technician app";
  const docs = (Array.isArray(documentUrls) ? documentUrls : [])
    .map((u) => String(u || "").trim())
    .filter((u) => /^https:\/\//i.test(u))
    .slice(0, MAX_DOCS);

  const technician = await TechnicianProfile.findById(technicianProfileId)
    .select("userId skills workStatus primaryDistrictId primaryCityId cityZoneId")
    .lean();
  if (!technician) throw fail(404, "Technician profile not found", "TECHNICIAN_NOT_FOUND");
  if (["suspended", "deleted"].includes(technician.workStatus)) {
    throw fail(403, "Your account cannot request skills right now", "ACCOUNT_NOT_ACTIVE");
  }

  const services = await Service.find({ _id: { $in: ids }, isActive: true }).select("_id serviceName").lean();
  const found = new Map(services.map((s) => [String(s._id), s]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    const err = fail(404, "Some services were not found or are inactive", "SERVICE_NOT_FOUND");
    err.details = { serviceIds: missing };
    throw err;
  }

  const have = new Set((technician.skills || []).map(idOf));
  const pending = await TechnicianSkillRequest.find({
    technicianId: technicianProfileId,
    serviceId: { $in: ids },
    status: "pending",
  })
    .select("serviceId")
    .lean();
  const pendingSet = new Set(pending.map((p) => String(p.serviceId)));

  const created = [];
  const skipped = [];
  for (const id of ids) {
    if (have.has(id)) { skipped.push({ serviceId: id, reason: "ALREADY_HAS_SKILL" }); continue; }
    if (pendingSet.has(id)) { skipped.push({ serviceId: id, reason: "ALREADY_PENDING" }); continue; }
    let doc;
    try {
      doc = await TechnicianSkillRequest.create({
      technicianId: technicianProfileId,
      userId: userId || technician.userId,
      districtId: technician.primaryDistrictId || technician.primaryCityId || null,
      zoneId: technician.cityZoneId || null,
      serviceId: id,
      serviceName: found.get(id).serviceName || null,
      experienceYears: exp,
      reason: cleanReason,
      documentUrls: docs,
      });
    } catch (e) {
      if (e?.code === 11000) { skipped.push({ serviceId: id, reason: "ALREADY_PENDING" }); continue; }
      throw e;
    }
    created.push(doc.toObject());
  }

  if (created.length) {
    const requestIds = created.map((c) => String(c._id));
    const serviceNames = created.map((c) => c.serviceName).filter(Boolean).join(", ");
    getIo()?.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit("skill_request:new", {
      technicianId: String(technicianProfileId),
      count: created.length,
      requestIds,
    });
    notifyAdmins({
      eventType: "SKILL_REQUEST_NEW",
      data: {
        technicianId: String(technicianProfileId),
        count: created.length,
        serviceNames,
        requestIds,
      },
      source: { type: "TechnicianSkillRequest", id: requestIds[0] },
      correlationId: String(technicianProfileId),
      idempotencyKey: `skill-req:${requestIds.join(",")}`,
    }).catch(() => {});
  }
  return { created, skipped };
};

export const listTechnicianSkillRequests = async ({ technicianProfileId, status = null }) => {
  const q = { technicianId: technicianProfileId };
  if (status) q.status = status;
  const rows = await TechnicianSkillRequest.find(q)
    .sort({ createdAt: -1 })
    .limit(100)
    .populate("serviceId", "serviceName category image")
    .lean();
  return rows.map(shape);
};

export const listAdminSkillRequests = async (req, { status = null, technicianId = null, page = 1, limit = 50 } = {}) => {
  const q = {};
  if (status && ["pending", "approved", "rejected"].includes(String(status))) q.status = String(status);
  if (technicianId && mongoose.Types.ObjectId.isValid(technicianId)) q.technicianId = technicianId;

  const scoped = getAssignedDistrictObjectIds(req);
  if (Array.isArray(scoped)) {
    const techFilter = await buildTechnicianDistrictFilter(scoped);
    if (!techFilter) return { rows: [], total: 0 };
    const techIds = await TechnicianProfile.find(techFilter).distinct("_id");
    q.technicianId = q.technicianId
      ? (techIds.some((t) => String(t) === String(q.technicianId)) ? q.technicianId : { $in: [] })
      : { $in: techIds };
  }

  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const skip = (Math.max(1, Number(page) || 1) - 1) * lim;
  const [rows, total] = await Promise.all([
    TechnicianSkillRequest.find(q)
      .sort({ status: 1, createdAt: -1 })
      .skip(skip)
      .limit(lim)
      .populate({ path: "technicianId", select: "userId workStatus", populate: { path: "userId", select: "fname lname mobileNumber email" } })
      .populate("serviceId", "serviceName category")
      .populate("reviewedBy", "fname lname email role")
      .lean(),
    TechnicianSkillRequest.countDocuments(q),
  ]);
  return { rows: rows.map(shape), total };
};

/**
 * Admin decision. Accept adds the skill to the technician (idempotent) and,
 * when asked, activates the service in the technician's zone.
 */
export const reviewSkillRequest = async (req, { requestId, action, adminRemarks = "", autoEnableInZone = false }) => {
  if (!mongoose.Types.ObjectId.isValid(requestId)) throw fail(400, "Invalid request id", "INVALID_ID");
  const decision = String(action || "").toLowerCase();
  if (!["accept", "approve", "reject"].includes(decision)) {
    throw fail(400, "action must be accept or reject", "VALIDATION_ERROR");
  }
  const approve = decision !== "reject";
  const remarks = String(adminRemarks || "").trim().slice(0, MAX_REASON) || null;
  if (!approve && !remarks) throw fail(400, "Give a reason when rejecting", "REMARKS_REQUIRED");

  const existing = await TechnicianSkillRequest.findById(requestId).lean();
  if (!existing) throw fail(404, "Skill request not found", "NOT_FOUND");
  const technician = await TechnicianProfile.findById(existing.technicianId)
    .select("_id skills primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds cityZoneId")
    .lean();
  await assertTechnicianInAdminDistrict(req, technician);

  const now = new Date();
  const session = await mongoose.startSession();
  let updated = null;
  let zoneEnabled = false;
  try {
    await session.withTransaction(async () => {
      updated = await TechnicianSkillRequest.findOneAndUpdate(
        { _id: requestId, status: "pending" },
        {
          $set: {
            status: approve ? "approved" : "rejected",
            adminRemarks: remarks,
            reviewedBy: req.user?.userId || null,
            reviewedAt: now,
          },
        },
        { returnDocument: "after", session }
      );
      if (!updated) throw fail(409, "This request was already reviewed", "ALREADY_REVIEWED");

      if (approve) {
        await TechnicianProfile.updateOne(
          { _id: updated.technicianId, "skills.serviceId": { $ne: updated.serviceId } },
          { $push: { skills: { serviceId: updated.serviceId, experienceYears: updated.experienceYears || 0 } } },
          { session }
        );
        const zoneId = updated.zoneId || technician?.cityZoneId || null;
        if (autoEnableInZone && zoneId) {
          const r = await ZoneServiceMapping.updateOne(
            { zoneId, serviceId: updated.serviceId },
            {
              $set: { active: true },
              $setOnInsert: { zoneId, serviceId: updated.serviceId, approvedBy: req.user?.userId || null, approvedAt: now },
            },
            { upsert: true, session }
          );
          zoneEnabled = Boolean(r.upsertedCount || r.modifiedCount);
        }
      }

      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || "Admin",
        action: approve ? "SKILL_REQUEST_APPROVED" : "SKILL_REQUEST_REJECTED",
        targetType: "TechnicianSkillRequest",
        targetId: requestId,
        before: { status: "pending" },
        after: {
          status: approve ? "approved" : "rejected",
          technicianId: String(updated.technicianId),
          serviceId: String(updated.serviceId),
          autoEnableInZone: Boolean(autoEnableInZone),
        },
        reason: remarks || (approve ? "Skill request approved" : "Skill request rejected"),
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  const io = getIo();
  const payload = {
    requestId: String(updated._id),
    serviceId: String(updated.serviceId),
    serviceName: updated.serviceName,
    status: updated.status,
    adminRemarks: updated.adminRemarks,
    message: approve
      ? `Your request for ${updated.serviceName || "a new skill"} was approved.`
      : `Your request for ${updated.serviceName || "a new skill"} was rejected${remarks ? `: ${remarks}` : "."}`,
  };
  io?.to(SOCKET_ROOMS.TECHNICIAN(updated.technicianId)).emit("skill_request:reviewed", payload);
  io?.to(SOCKET_ROOMS.TECHNICIAN(updated.technicianId)).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
    type: approve ? "SKILL_REQUEST_APPROVED" : "SKILL_REQUEST_REJECTED",
    title: approve ? "Skill Approved" : "Skill Request Rejected",
    body: payload.message,
    requestId: payload.requestId,
    status: payload.status,
    createdAt: new Date().toISOString(),
  });
  io?.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit("skill_request:reviewed", { requestId: payload.requestId, status: payload.status });
  // Refresh the app's profile (skills) live, and notify when the app is closed.
  emitTechnicianStateChanged({
    technicianId: updated.technicianId,
    action: approve ? "skill_request_approved" : "skill_request_rejected",
    extra: { message: payload.message },
  }).catch(() => {});
  notify({
    eventType: approve ? "SKILL_REQUEST_APPROVED" : "SKILL_REQUEST_REJECTED",
    recipientId: updated.technicianId,
    recipientType: "technician",
    data: {
      requestId: payload.requestId,
      serviceId: payload.serviceId,
      serviceName: payload.serviceName,
      status: payload.status,
      adminRemarks: payload.adminRemarks || "",
    },
    source: { type: "TechnicianSkillRequest", id: payload.requestId },
    correlationId: payload.requestId,
    idempotencyKey: `skill-req-review:${payload.requestId}:${updated.status}`,
  }).catch(() => {});

  return { request: updated.toObject ? updated.toObject() : updated, zoneEnabled };
};
