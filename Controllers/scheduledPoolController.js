import {
  claimScheduledPoolBooking,
  declineScheduledPoolJob,
  getAdminEligibleTechniciansForBooking,
  getScheduledPoolJobDetails,
  getScheduledPoolMetrics,
  adminAssignScheduledPoolBooking,
  adminNotifyScheduledPoolBooking,
  adminReassignScheduledPoolBooking,
  adminReopenScheduledPoolBooking,
  listAdminScheduledPool,
  listScheduledPoolJobs,
  reviewScheduledPoolBooking,
} from "../Services/scheduledPoolService.js";
import {
  getScheduledPoolConfig,
  setScheduledPoolConfig,
  SCHEDULED_POOL_ENABLED_KEY,
  SCHEDULED_POOL_ESCALATION_LEAD_KEY,
} from "../Utils/scheduledPoolConfig.js";
import { checkTechnicianActivation } from "../Utils/technicianActivation.js";
import { ensureTechnician } from "../Utils/ensureTechnician.js";
import { writeAuditLog } from "../Utils/audit.js";
import mongoose from "mongoose";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { getTechnicianCoverageState } from "../Services/technicianEligibilityService.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const assertBookingInAdminDistrict = async (req, bookingId) => {
  if (!shouldEnforceDistrictScope(req)) return;
  if (!mongoose.Types.ObjectId.isValid(bookingId)) return;
  const booking = await ServiceBooking.findById(bookingId).select("districtId").lean();
  if (!booking) {
    const err = new Error("Booking not found");
    err.statusCode = 404;
    err.code = "BOOKING_NOT_FOUND";
    throw err;
  }
  assertDistrictInScope(req, booking.districtId, "booking");
};

const sendError = (res, error, fallback = "Scheduled pool request failed") => {
  const statusCode = error?.statusCode || 500;
  return res.status(statusCode).json({
    success: false,
    message: error?.message || fallback,
    code: error?.code || undefined,
    result: {},
  });
};

/* ================= TECHNICIAN CONTROLLERS ================= */

export const technicianListScheduledPool = async (req, res) => {
  try {
    ensureTechnician(req);
    const technicianProfileId = req.user.technicianProfileId;
    const coverageProfile = await TechnicianProfile.findById(technicianProfileId)
      .select("enabledDistrictIds allowedCityIds enabledCityZoneIds")
      .lean();
    const coverage = getTechnicianCoverageState(coverageProfile);
    const coverageMeta = {
      coveragePending: coverage.coveragePending,
      coverageStatus: coverage.status,
      allowedDistrictCount: coverage.allowedDistrictCount,
      allowedZoneCount: coverage.allowedZoneCount,
    };

    const activation = await checkTechnicianActivation(technicianProfileId);
    if (!activation.isActive) {
      // A pending / inactive account is a normal state, not a permission
      // error: answer like getMyJobs does (200, empty list, the reason), so
      // the app shows its "awaiting approval" card instead of an error that
      // it retries. Claiming a job still returns 403.
      return res.status(200).json({
        success: true,
        message: activation.message,
        result: [],
        meta: {
          blocked: true,
          reason: "ACCOUNT_NOT_ACTIVE",
          message: activation.message,
          ...coverageMeta,
        },
      });
    }

    if (coverage.coveragePending) {
      const message =
        "Your service area coverage is pending. Please contact support to enable your district and zone before receiving jobs.";
      return res.status(200).json({
        success: true,
        message,
        result: [],
        meta: {
          blocked: true,
          reason: "COVERAGE_PENDING",
          message,
          ...coverageMeta,
        },
      });
    }

    const jobs = await listScheduledPoolJobs({ technicianProfileId });
    return res.status(200).json({
      success: true,
      message: jobs.length > 0
        ? "Scheduled pool jobs fetched successfully"
        : "No scheduled pool jobs are available right now.",
      result: jobs,
      meta: {
        blocked: false,
        reason: null,
        message: null,
        ...coverageMeta,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch scheduled pool jobs");
  }
};

export const technicianGetScheduledJobDetails = async (req, res) => {
  try {
    ensureTechnician(req);
    const { id } = req.params;
    const activation = await checkTechnicianActivation(req.user.technicianProfileId);
    if (!activation.isActive) {
      return res.status(403).json({
        success: false,
        message: activation.message,
        result: {},
      });
    }

    const job = await getScheduledPoolJobDetails({
      bookingId: id,
      technicianProfileId: req.user.technicianProfileId,
    });

    return res.status(200).json({
      success: true,
      message: "Scheduled pool job details fetched",
      result: job,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch scheduled pool job details");
  }
};

export const technicianClaimScheduledPoolJob = async (req, res) => {
  try {
    ensureTechnician(req);
    const { id } = req.params;
    const activation = await checkTechnicianActivation(req.user.technicianProfileId);
    if (!activation.isActive) {
      return res.status(403).json({
        success: false,
        message: activation.message,
        result: {},
      });
    }

    const booking = await claimScheduledPoolBooking({
      bookingId: id,
      technicianProfileId: req.user.technicianProfileId,
      io: req.io,
    });
    const bookingData = booking.toObject ? booking.toObject() : booking;
    const { baseAmount, ...safeBooking } = bookingData;

    return res.status(200).json({
      success: true,
      message: "Scheduled job claimed successfully",
      result: safeBooking,
    });
  } catch (error) {
    return sendError(res, error, "Failed to claim scheduled pool job");
  }
};

export const technicianDeclineScheduledPoolJob = async (req, res) => {
  try {
    ensureTechnician(req);
    const { id } = req.params;
    const { reason } = req.body || {};

    const result = await declineScheduledPoolJob({
      bookingId: id,
      technicianProfileId: req.user.technicianProfileId,
      reason,
    });

    return res.status(200).json({
      success: true,
      message: "Scheduled pool job declined",
      result,
    });
  } catch (error) {
    return sendError(res, error, "Failed to decline scheduled pool job");
  }
};

/* ================= ADMIN CONTROLLERS ================= */

export const adminGetScheduledPoolConfig = async (req, res) => {
  try {
    const config = await getScheduledPoolConfig();
    return res.status(200).json({
      success: true,
      message: "Scheduled pool configuration fetched",
      result: {
        enabledKey: SCHEDULED_POOL_ENABLED_KEY,
        escalationLeadKey: SCHEDULED_POOL_ESCALATION_LEAD_KEY,
        ...config,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch scheduled pool configuration");
  }
};

export const adminUpdateScheduledPoolConfig = async (req, res) => {
  try {
    const before = await getScheduledPoolConfig();
    const config = await setScheduledPoolConfig({
      enabled: req.body?.enabled,
      escalationLeadMinutes: req.body?.escalationLeadMinutes,
      adminUser: req.user,
    });

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "SCHEDULED_POOL_CONFIG_UPDATE",
      targetType: "GlobalSetting",
      targetId: null,
      before,
      after: config,
      reason: "Admin updated scheduled pool configuration",
      metadata: {
        enabledKey: SCHEDULED_POOL_ENABLED_KEY,
        escalationLeadKey: SCHEDULED_POOL_ESCALATION_LEAD_KEY,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Scheduled pool configuration updated",
      result: config,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update scheduled pool configuration");
  }
};

export const adminListScheduledPool = async (req, res) => {
  try {
    const scopedDistrictIds = resolveScopedDistrictIds(
      req,
      req.query.districtId && req.query.districtId !== "ALL" ? req.query.districtId : null
    );
    const result = await listAdminScheduledPool({
      status: req.query.status,
      reviewStatus: req.query.reviewStatus,
      search: req.query.search,
      districtId: req.query.districtId,
      scopedDistrictIds,
      page: req.query.page,
      limit: req.query.limit,
      from: req.query.from,
      to: req.query.to,
    });
    return res.status(200).json({
      success: true,
      message: "Scheduled pool jobs fetched successfully",
      result,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch scheduled pool jobs");
  }
};

export const adminReviewScheduledPoolBooking = async (req, res) => {
  try {
    await assertBookingInAdminDistrict(req, req.params.id);
    const booking = await reviewScheduledPoolBooking({
      bookingId: req.params.id,
      status: req.body?.status,
      note: req.body?.note,
      adminUser: req.user,
    });
    return res.status(200).json({
      success: true,
      message: "Scheduled pool review updated",
      result: {
        bookingId: booking._id,
        scheduledPool: booking.scheduledPool,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to update scheduled pool review");
  }
};

export const adminGetEligibleTechnicians = async (req, res) => {
  try {
    const { id } = req.params;
    await assertBookingInAdminDistrict(req, id);
    const result = await getAdminEligibleTechniciansForBooking({ bookingId: id });
    return res.status(200).json({
      success: true,
      message: "Eligible technicians fetched",
      result,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch eligible technicians");
  }
};

export const adminAssignBooking = async (req, res) => {
  try {
    const { id } = req.params;
    await assertBookingInAdminDistrict(req, id);
    const { technicianProfileId, reason } = req.body || {};
    if (!technicianProfileId) {
      return res.status(400).json({
        success: false,
        message: "technicianProfileId is required",
        result: {},
      });
    }

    const booking = await adminAssignScheduledPoolBooking({
      bookingId: id,
      technicianProfileId,
      reason,
      adminUser: req.user,
      io: req.io,
    });

    const bookingData = booking.toObject ? booking.toObject() : booking;
    return res.status(200).json({
      success: true,
      message: "Technician assigned successfully",
      result: bookingData,
    });
  } catch (error) {
    return sendError(res, error, "Failed to assign technician");
  }
};

export const adminGetScheduledPoolMetrics = async (req, res) => {
  try {
    const scopedDistrictIds = resolveScopedDistrictIds(req);
    const metrics = await getScheduledPoolMetrics({ scopedDistrictIds });
    return res.status(200).json({
      success: true,
      message: "Scheduled pool metrics fetched",
      result: metrics,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch scheduled pool metrics");
  }
};

export const adminNotifyPoolBooking = async (req, res) => {
  try {
    const { id } = req.params;
    await assertBookingInAdminDistrict(req, id);
    const outcome = await adminNotifyScheduledPoolBooking({
      bookingId: id,
      adminUser: req.user,
      io: req.io,
    });
    return res.status(200).json({
      success: true,
      message: `Notified ${outcome.notifiedCount} eligible technician(s)`,
      result: outcome,
    });
  } catch (error) {
    return sendError(res, error, "Failed to notify pool technicians");
  }
};

export const adminReassignBooking = async (req, res) => {
  try {
    const { id } = req.params;
    await assertBookingInAdminDistrict(req, id);
    const { toTechnicianId, reason } = req.body || {};
    if (!toTechnicianId) {
      return res.status(400).json({
        success: false,
        message: "toTechnicianId is required",
        result: {},
      });
    }

    const booking = await adminReassignScheduledPoolBooking({
      bookingId: id,
      toTechnicianId,
      reason,
      adminUser: req.user,
      io: req.io,
    });

    const bookingData = booking.toObject ? booking.toObject() : booking;
    return res.status(200).json({
      success: true,
      message: "Technician reassigned successfully",
      result: bookingData,
    });
  } catch (error) {
    return sendError(res, error, "Failed to reassign technician");
  }
};

export const adminReopenBooking = async (req, res) => {
  try {
    const { id } = req.params;
    await assertBookingInAdminDistrict(req, id);
    const booking = await adminReopenScheduledPoolBooking({
      bookingId: id,
      adminUser: req.user,
      io: req.io,
    });

    return res.status(200).json({
      success: true,
      message: "Scheduled pool booking reopened successfully",
      result: {
        bookingId: booking._id,
        scheduledPool: booking.scheduledPool,
        status: booking.status,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to reopen scheduled pool booking");
  }
};
