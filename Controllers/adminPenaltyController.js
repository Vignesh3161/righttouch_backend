import {
  createStructuredPenalty,
  getPenaltyDetail,
  listAdminPenalties,
  listTechnicianPenalties,
  reverseTechnicianPenalty,
  reviewTechnicianPenaltyDispute,
  submitTechnicianPenaltyDispute,
} from "../Services/adminPenaltyService.js";
import {
  getTechnicianCancelPolicySetting,
  updateTechnicianCancelPolicySetting,
} from "../Services/technicianCancelPenaltyPolicy.js";
import { assertTechnicianInAdminDistrict, resolveScopedDistrictIds } from "../Utils/districtScope.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { rupeesToPaise, toPaise } from "../Utils/money.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { parseObjectIdParam } from "../Utils/safeQuery.js";

const sendPenaltyError = (res, err, fallback = "Penalty operation failed") => {
  const status = err.statusCode || 500;
  if (status >= 500) console.error("[adminPenalty]", err);
  return res.status(status).json({
    success: false,
    code: err.code || "INTERNAL_ERROR",
    message: status >= 500 ? fallback : err.message,
    result: err.details || {},
  });
};

/* ============ ADMIN/OWNER: LIST ALL PENALTIES ============ */
export const listAllPenaltiesController = async (req, res) => {
  try {
    const scopedDistrictIds = resolveScopedDistrictIds(req, req.query?.districtId || null);
    const data = await listAdminPenalties({
      actor: req.user,
      scopedDistrictIds,
      technicianId: req.query?.technicianId || null,
      category: req.query?.category || null,
      status: req.query?.status || null,
      disputeStatus: req.query?.disputeStatus || null,
      origin: req.query?.origin || null,
      from: req.query?.from || null,
      to: req.query?.to || null,
      search: req.query?.search || null,
      page: req.query?.page,
      limit: req.query?.limit,
    });
    return res.status(200).json({
      success: true,
      message: "Technician penalties fetched",
      result: data.rows,
      total: data.total,
      page: data.page,
      limit: data.limit,
      totalPages: data.totalPages,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to fetch technician penalties");
  }
};

/* ============ ADMIN/OWNER: SINGLE PENALTY DETAIL ============ */
export const getPenaltyDetailController = async (req, res) => {
  try {
    const detail = await getPenaltyDetail({ req, penaltyId: req.params.id });
    return res.status(200).json({
      success: true,
      message: "Penalty detail fetched",
      result: detail,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to fetch penalty detail");
  }
};

/* ============ ADMIN/OWNER: CREATE PENALTY ============ */
export const createPenaltyController = async (req, res) => {
  try {
    const body = req.body || {};
    const technicianId = body.technicianId || req.params.technicianId;
    const techOid = parseObjectIdParam(technicianId, "technicianId");
    if (!techOid) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TECHNICIAN",
        message: "Valid technicianId is required",
        result: {},
      });
    }

    const tech = await TechnicianProfile.findById(techOid)
      .select("_id primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds")
      .lean();
    await assertTechnicianInAdminDistrict(req, tech);

    const baseAmountPaise =
      body.baseAmountPaise != null && body.baseAmountPaise !== ""
        ? toPaise(body.baseAmountPaise)
        : body.amountPaise != null && body.amountPaise !== ""
          ? toPaise(body.amountPaise)
          : rupeesToPaise(body.amount ?? body.baseAmount);

    const outcome = await createStructuredPenalty({
      technicianId: String(techOid),
      bookingId: body.bookingId || null,
      category: body.category,
      baseAmountPaise,
      gstApplicable: body.gstApplicable === true || body.gstApplicable === "true",
      description: body.description || body.reason,
      adminUser: req.user,
    });

    emitAdminDashboardEvent(SOCKET_EVENTS.WALLET_UPDATED, {
      action: "penalty_created",
      technicianId: String(techOid),
    });

    return res.status(201).json({
      success: true,
      message: "Penalty/deduction recorded in technician ledger",
      result: outcome,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to record penalty deduction");
  }
};

/* ============ OWNER: REVERSE / WAIVE PENALTY ============ */
export const reversePenaltyController = async (req, res) => {
  try {
    const outcome = await reverseTechnicianPenalty({
      penaltyId: req.params.id,
      reason: req.body?.reason,
      adminUser: req.user,
    });
    emitAdminDashboardEvent(SOCKET_EVENTS.WALLET_UPDATED, {
      action: "penalty_reversed",
      technicianId: String(outcome.deduction.technicianId),
    });
    return res.status(200).json({
      success: true,
      message: "Penalty reversed and credited back to technician",
      result: outcome,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to reverse penalty");
  }
};

/* ============ OWNER: REVIEW TECHNICIAN DISPUTE ============ */
export const reviewPenaltyDisputeController = async (req, res) => {
  try {
    const outcome = await reviewTechnicianPenaltyDispute({
      penaltyId: req.params.id,
      decision: req.body?.decision,
      note: req.body?.note || req.body?.reason,
      adminUser: req.user,
    });
    emitAdminDashboardEvent(SOCKET_EVENTS.WALLET_UPDATED, {
      action: "penalty_dispute_reviewed",
      technicianId: String(outcome.deduction.technicianId),
    });
    return res.status(200).json({
      success: true,
      message: "Penalty dispute reviewed",
      result: outcome,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to review penalty dispute");
  }
};

/* ============ ADMIN/OWNER: TECHNICIAN CANCEL POLICY ============ */
export const getTechnicianCancelPolicyController = async (req, res) => {
  try {
    const state = await getTechnicianCancelPolicySetting();
    return res.status(200).json({
      success: true,
      message: "Technician cancellation policy fetched",
      result: state,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to fetch technician cancellation policy");
  }
};

export const updateTechnicianCancelPolicyController = async (req, res) => {
  try {
    const state = await updateTechnicianCancelPolicySetting({
      body: req.body || {},
      adminUser: req.user,
    });
    return res.status(200).json({
      success: true,
      message: "Technician cancellation policy updated",
      result: state,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to update technician cancellation policy");
  }
};

/* ============ TECHNICIAN: LIST OWN PENALTIES & DISPUTE ============ */
export const getMyPenaltiesController = async (req, res) => {
  try {
    const data = await listTechnicianPenalties({
      technicianId: req.user?.technicianProfileId,
      page: req.query?.page,
      limit: req.query?.limit,
    });
    return res.status(200).json({
      success: true,
      message: "Technician penalties fetched",
      result: data.rows,
      total: data.total,
      page: data.page,
      limit: data.limit,
      totalPages: data.totalPages,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to fetch your penalties");
  }
};

export const disputeMyPenaltyController = async (req, res) => {
  try {
    const updated = await submitTechnicianPenaltyDispute({
      penaltyId: req.params.id,
      technicianProfileId: req.user?.technicianProfileId,
      reason: req.body?.reason,
    });
    return res.status(200).json({
      success: true,
      message: "Penalty dispute submitted for review",
      result: updated,
    });
  } catch (err) {
    return sendPenaltyError(res, err, "Failed to submit penalty dispute");
  }
};
