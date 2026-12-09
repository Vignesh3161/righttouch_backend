import {
  createSkillRequests,
  listTechnicianSkillRequests,
  listAdminSkillRequests,
  reviewSkillRequest,
} from "../Services/skillRequestService.js";

const sendError = (res, err) => {
  const status = err.statusCode || 500;
  if (status >= 500) console.error("[skillRequest]", err);
  return res.status(status).json({
    success: false,
    code: err.code || "INTERNAL_ERROR",
    message: status >= 500 ? "Something went wrong" : err.message,
    result: err.details || {},
  });
};

/* POST /api/technician/skill-requests */
export const createMySkillRequest = async (req, res) => {
  try {
    const { serviceId, serviceIds, experienceYears, reason, documentUrls } = req.body || {};
    const result = await createSkillRequests({
      technicianProfileId: req.user?.technicianProfileId,
      userId: req.user?.userId,
      serviceIds: serviceIds ?? serviceId,
      experienceYears: experienceYears ?? 0,
      reason,
      documentUrls,
    });
    const status = result.created.length ? 201 : 200;
    return res.status(status).json({
      success: true,
      message: result.created.length
        ? "Skill request sent for admin review"
        : "No new request: you already have this skill or a request is pending",
      result,
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/* GET /api/technician/skill-requests */
export const listMySkillRequests = async (req, res) => {
  try {
    const rows = await listTechnicianSkillRequests({
      technicianProfileId: req.user?.technicianProfileId,
      status: req.query?.status || null,
    });
    return res.json({ success: true, message: "Skill requests", result: rows });
  } catch (err) {
    return sendError(res, err);
  }
};

/* GET /api/admin/technician-skill-requests */
export const adminListSkillRequests = async (req, res) => {
  try {
    const { rows, total } = await listAdminSkillRequests(req, {
      status: req.query?.status || null,
      technicianId: req.query?.technicianId || null,
      page: req.query?.page,
      limit: req.query?.limit,
    });
    return res.json({ success: true, message: "Skill requests", result: rows, total });
  } catch (err) {
    return sendError(res, err);
  }
};

/* PUT /api/admin/technician-skill-requests/:id/review */
export const adminReviewSkillRequest = async (req, res) => {
  try {
    const { action, adminRemarks, autoEnableInZone } = req.body || {};
    const result = await reviewSkillRequest(req, {
      requestId: req.params.id,
      action,
      adminRemarks,
      autoEnableInZone: autoEnableInZone === true || autoEnableInZone === "true",
    });
    return res.json({ success: true, message: `Request ${result.request.status}`, result });
  } catch (err) {
    return sendError(res, err);
  }
};
