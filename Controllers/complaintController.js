import {
  createComplaintInternal,
  listReportCategoriesInternal,
  toCustomerReport,
  toTechnicianReport,
  getMyReportsInternal,
  customerWithdrawComplaintInternal,
  addCustomerEvidenceInternal,
  submitAppealInternal,
  decideAppealInternal,
  ownerReopenComplaintInternal,
  adminAssignComplaintInternal,
  adminAddInternalNoteInternal,
  adminRequestInfoInternal,
  getComplaintSettingsInternal,
  updateComplaintSettingsInternal,
  getComplaintAnalyticsInternal,
  getFilteredAuditLogsInternal,
  adminListComplaintsInternal,
  adminGetComplaintInternal,
  adminUpdateComplaintStatusInternal,
  adminRejectComplaintInternal,
  technicianListMyComplaintsInternal,
  technicianGetComplaintDetailInternal,
  technicianRespondToComplaintInternal,
  technicianGetMyRefundsInternal,
} from "../Services/complaintService.js";

import {
  getPenaltyPolicy,
  setPenaltyPolicy,
  listPenaltyPolicies,
  upsertPenaltyPolicy,
} from "../Services/penaltyPolicyService.js";
import {
  recommendPostCompletionPenalty,
  applyPostCompletionPenaltyDirect,
  approvePostCompletionPenalty,
  rejectPostCompletionPenalty,
  waivePostCompletionPenalty,
  recommendPenaltyReversal,
  approvePenaltyReversal,
  rejectPenaltyReversal,
} from "../Services/penaltyWalletService.js";
import { listPendingApprovals } from "../Services/approvalService.js";
import { rupeesToPaise } from "../Utils/money.js";
import { ok, fail } from "../Utils/apiResponse.js";
import { resolveScopedDistrictIds } from "../Utils/districtScope.js";
import {
  assertBookingOrTechnicianInDistrictScope,
  assertReportInAdminDistrict,
} from "../Utils/complaintDistrictScope.js";

export const customerCreateReport = async (req, res) => {
  try {
    const customerId = req.user.userId;
    const { bookingId, bookingType, complaint, image, evidence, category, stageAtEvent } = req.body;

    const report = await createComplaintInternal({
      customerId,
      reporterId: customerId,
      reporterType: "customer",
      bookingId,
      bookingType,
      complaint,
      image,
      evidence,
      category,
      stageAtEvent,
    });

    return ok(res, 201, "Complaint filed", { report: toCustomerReport(report) });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const technicianCreateComplaint = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    if (!techId) return fail(res, 403, "Technician profile required");

    const { bookingId, bookingType = "service", complaint, image, evidence, category, stageAtEvent } = req.body || {};
    const report = await createComplaintInternal({
      reporterId: techId,
      reporterType: "technician",
      bookingId,
      bookingType,
      complaint,
      image,
      evidence,
      category: category || "customer_no_show",
      stageAtEvent,
    });

    return ok(res, 201, "Complaint filed against customer", { report: toTechnicianReport(report) });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminCreateComplaint = async (req, res) => {
  try {
    const { bookingId, bookingType = "service", complaint, image, evidence, category = "false_complaint_flag", stageAtEvent } = req.body || {};
    await assertBookingOrTechnicianInDistrictScope(req, {
      bookingId,
      bookingType,
      label: "complaint",
    });
    const report = await createComplaintInternal({
      reporterId: req.user.userId,
      reporterType: "admin",
      bookingId,
      bookingType,
      complaint,
      image,
      evidence,
      category,
      stageAtEvent,
    });
    return ok(res, 201, "Internal complaint / flag created", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const customerWithdrawComplaint = async (req, res) => {
  try {
    const customerId = req.user.userId;
    const reportId = req.params.id;
    const { reason } = req.body || {};

    const report = await customerWithdrawComplaintInternal({
      customerId,
      reportId,
      reason,
    });

    return ok(res, 200, "Complaint withdrawn", { report: toCustomerReport(report) });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const customerAddEvidence = async (req, res) => {
  try {
    const customerId = req.user.userId;
    const { message } = req.body || {};
    const uploaded = (req.files || []).map((f) => f.path || f.secure_url || f.location).filter(Boolean);
    const images = [].concat(req.body?.images || [], uploaded);
    const report = await addCustomerEvidenceInternal({
      customerId,
      reportId: req.params.id,
      images,
      message,
    });
    return ok(res, 200, "Evidence added", { report: toCustomerReport(report) });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const participantSubmitAppeal = async (req, res) => {
  try {
    const { reason, evidence = [] } = req.body || {};
    const report = await submitAppealInternal({
      actorId: req.user.userId,
      actorRole: req.user.role,
      technicianProfileId: req.user.technicianProfileId,
      reportId: req.params.id,
      reason,
      evidence,
    });
    const isTechnician = Boolean(req.user.technicianProfileId);
    return ok(res, 200, "Appeal submitted for Owner review", {
      report: isTechnician ? toTechnicianReport(report) : toCustomerReport(report),
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerDecideAppeal = async (req, res) => {
  try {
    const { decision, note } = req.body || {};
    const report = await decideAppealInternal({
      reportId: req.params.id,
      decision,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, `Appeal ${decision}`, { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerReopenComplaint = async (req, res) => {
  try {
    const { reason } = req.body || {};
    const report = await ownerReopenComplaintInternal({
      reportId: req.params.id,
      reason,
      adminUser: req.user,
    });
    return ok(res, 200, "Complaint reopened", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const listReportCategories = async (req, res) => {
  try {
    const { filedBy } = req.query || {};
    const categories = await listReportCategoriesInternal({ filedBy: filedBy || null });
    return ok(res, 200, "Report categories", { categories });
  } catch (e) {
    return fail(res, 500, e.message);
  }
};

export const customerGetMyReports = async (req, res) => {
  try {
    const reports = await getMyReportsInternal(req.user.userId);
    return ok(res, 200, "Reports", { reports });
  } catch (e) {
    return fail(res, 500, e.message);
  }
};

export const adminListComplaints = async (req, res) => {
  try {
    const {
      status = "open",
      search,
      category,
      assignedAdminId,
      customerId,
      technicianId,
      from,
      to,
      overdue,
      severity,
      bookingType,
      faultParty,
      penaltyOnly,
      queue,
      districtId,
      page = 1,
      limit = 20,
    } = req.query;
    const scopedDistrictIds = resolveScopedDistrictIds(req, districtId);
    const result = await adminListComplaintsInternal({
      status,
      search,
      category,
      assignedAdminId,
      customerId,
      technicianId,
      from,
      to,
      scopedDistrictIds,
      overdue: overdue === "true" || overdue === true || overdue === "1",
      severity,
      bookingType,
      faultParty,
      penaltyOnly: penaltyOnly === "true" || penaltyOnly === true || penaltyOnly === "1",
      queue: queue || null,
      queueUserId: req.user?.userId || req.user?._id || null,
      page,
      limit,
    });
    return ok(
      res,
      200,
      "Complaints",
      {
        reports: result.reports,
        ...(result.summary ? { summary: result.summary } : {}),
      },
      { pagination: result.pagination }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminGetComplaint = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { report, booking, payment, reserveHolds, refund, customerPayout, defaults } =
      await adminGetComplaintInternal(req.params.id);
    return ok(res, 200, "Complaint detail", {
      report,
      booking,
      payment,
      reserveHolds,
      refund,
      customerPayout,
      defaults,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminUpdateComplaintStatus = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const {
      status,
      resolutionNote,
      refundId,
      refundAmountPaise,
      refundAmount,
      penaltyAmountPaise,
      penaltyAmount,
      faultParty,
    } = req.body;
    const result = await adminUpdateComplaintStatusInternal({
      reportId: req.params.id,
      status,
      resolutionNote,
      refundId,
      refundAmountPaise,
      refundAmount,
      penaltyAmountPaise,
      penaltyAmount,
      faultParty,
      adminUser: req.user,
    });

    if (result.noChange) {
      return ok(res, 200, "No change", { report: result.report });
    }
    if (result.awaitingRefundApproval) {
      return ok(res, 200, "Refund draft created — awaiting verification and approval before resolving", {
        report: result.report,
        refund: result.refund,
      });
    }

    const message = status === "under_review" ? "Marked under review" : "Complaint status updated";
    return ok(res, 200, message, { report: result.report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRejectComplaint = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { reason } = req.body;
    const report = await adminRejectComplaintInternal({
      reportId: req.params.id,
      reason,
      adminUser: req.user,
    });
    return ok(res, 200, "Complaint rejected", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminAssignComplaint = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { assignedAdminId } = req.body || {};
    const report = await adminAssignComplaintInternal({
      reportId: req.params.id,
      assignedAdminId,
      adminUser: req.user,
    });
    return ok(res, 200, "Complaint assigned", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminAddInternalNote = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const report = await adminAddInternalNoteInternal({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, "Internal note added", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRequestComplaintInfo = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const report = await adminRequestInfoInternal({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, "Additional information requested", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerGetComplaintSettings = async (req, res) => {
  try {
    const settings = await getComplaintSettingsInternal();
    return ok(res, 200, "Complaint & refund settings", { settings });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerUpdateComplaintSettings = async (req, res) => {
  try {
    const settings = await updateComplaintSettingsInternal(req.body || {}, req.user);
    return ok(res, 200, "Complaint & refund settings updated", { settings });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerGetComplaintAnalytics = async (req, res) => {
  try {
    const analytics = await getComplaintAnalyticsInternal();
    return ok(res, 200, "Complaint analytics", { analytics });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerListAuditLogs = async (req, res) => {
  try {
    const { targetType, action, actor, limit } = req.query || {};
    const logs = await getFilteredAuditLogsInternal({ targetType, action, actor, limit });
    return ok(res, 200, "Audit logs", { logs });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerListApprovals = async (req, res) => {
  try {
    const { type, status, limit } = req.query || {};
    const approvals = await listPendingApprovals({ type, status, limit });
    return ok(res, 200, "Approvals", { approvals });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const technicianListMyComplaints = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    const reports = await technicianListMyComplaintsInternal(techId);
    return ok(res, 200, "Complaints", { reports });
  } catch (e) {
    return fail(res, 500, e.message);
  }
};

export const technicianGetComplaintDetail = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    const { report, booking } = await technicianGetComplaintDetailInternal({
      technicianProfileId: techId,
      reportId: req.params.id,
    });
    return ok(res, 200, "Complaint detail", { report, booking });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const technicianRespondToComplaint = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    const { response, images } = req.body || {};

    let uploadedImages = [];
    if (Array.isArray(images)) {
      uploadedImages = images;
    } else if (req.files && Array.isArray(req.files)) {
      uploadedImages = req.files.map((f) => f.path || f.secure_url || f.location);
    }

    const report = await technicianRespondToComplaintInternal({
      technicianProfileId: techId,
      reportId: req.params.id,
      response,
      images: uploadedImages,
    });

    return ok(res, 200, "Response submitted successfully", { report: toTechnicianReport(report) });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const technicianGetMyRefunds = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    const refunds = await technicianGetMyRefundsInternal(techId);
    return ok(res, 200, "Your refund/clawback history", { refunds });
  } catch (e) {
    return fail(res, 500, e.message);
  }
};

export const adminGetPenaltyPolicy = async (req, res) => {
  try {
    const policy = await getPenaltyPolicy();
    return ok(res, 200, "Penalty policy", { policy });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerUpdatePenaltyPolicy = async (req, res) => {
  try {
    const { amountPaise, amount } = req.body || {};
    const resolvedPaise =
      amountPaise !== undefined && amountPaise !== null
        ? Math.round(Number(amountPaise))
        : rupeesToPaise(amount);

    if (!Number.isFinite(resolvedPaise)) {
      return fail(res, 400, "amountPaise must be a positive integer");
    }

    const policy = await setPenaltyPolicy({
      amountPaise: resolvedPaise,
      adminUser: req.user,
    });
    return ok(res, 200, "Penalty policy updated", { policy });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminListPenaltyPolicyRules = async (req, res) => {
  try {
    const { party, event, activeOnly } = req.query || {};
    const rules = await listPenaltyPolicies({
      party,
      event,
      activeOnly: activeOnly === "true",
    });
    return ok(res, 200, "Penalty policy rules", { rules });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerUpsertPenaltyPolicyRule = async (req, res) => {
  try {
    const rule = await upsertPenaltyPolicy({
      ...(req.body || {}),
      id: req.params.policyId || req.body?.id || null,
      adminUser: req.user,
    });
    return ok(res, 200, "Penalty policy rule saved", { rule });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRecommendComplaintPenalty = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { amountPaise, compensationPaise, note } = req.body || {};
    const { report, noChange } = await recommendPostCompletionPenalty({
      reportId: req.params.id,
      amountPaise,
      compensationPaise,
      note,
      adminUser: req.user,
    });
    return ok(
      res,
      200,
      noChange ? "Penalty recommendation already pending" : "Penalty recommended for Owner approval",
      { report }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerApplyComplaintPenalty = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { amountPaise, amountRupees, compensationPaise, note } = req.body || {};
    const parsedAmountPaise =
      amountPaise != null
        ? amountPaise
        : amountRupees != null
          ? rupeesToPaise(amountRupees)
          : null;

    const result = await applyPostCompletionPenaltyDirect({
      reportId: req.params.id,
      amountPaise: parsedAmountPaise,
      compensationPaise,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, result.noChange ? "Penalty already applied" : "Penalty applied", {
      report: result.report,
      reserveDebitedPaise: result.reserveDebitedPaise || 0,
      availableDebitedPaise: result.availableDebitedPaise || 0,
      duesAddedPaise: result.duesAddedPaise || 0,
      customerDuesAddedPaise: result.customerDuesAddedPaise || 0,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerApproveComplaintPenalty = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const result = await approvePostCompletionPenalty({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(
      res,
      200,
      result.noChange ? "Penalty already applied" : "Penalty applied",
      {
        report: result.report,
        reserveDebitedPaise: result.reserveDebitedPaise || 0,
        availableDebitedPaise: result.availableDebitedPaise || 0,
        duesAddedPaise: result.duesAddedPaise || 0,
        customerDuesAddedPaise: result.customerDuesAddedPaise || 0,
      }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerRejectComplaintPenalty = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const { report, noChange } = await rejectPostCompletionPenalty({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, noChange ? "Penalty already rejected" : "Penalty rejected", {
      report,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerWaiveComplaintPenalty = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const { report, noChange } = await waivePostCompletionPenalty({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, noChange ? "Penalty already waived" : "Penalty waived", {
      report,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRecommendComplaintPenaltyReversal = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { amountPaise, amountRupees, note } = req.body || {};
    const parsedAmountPaise = amountPaise != null
      ? amountPaise
      : (amountRupees != null ? rupeesToPaise(amountRupees) : null);

    const { report } = await recommendPenaltyReversal({
      reportId: req.params.id,
      amountPaise: parsedAmountPaise,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, "Penalty reversal recommended for Owner approval", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerApproveComplaintPenaltyReversal = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { amountPaise, amountRupees, note } = req.body || {};
    const parsedAmountPaise = amountPaise != null
      ? amountPaise
      : (amountRupees != null ? rupeesToPaise(amountRupees) : null);

    const result = await approvePenaltyReversal({
      reportId: req.params.id,
      amountPaise: parsedAmountPaise,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, "Penalty reversal approved and credited", result);
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerRejectComplaintPenaltyReversal = async (req, res) => {
  try {
    await assertReportInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const { report } = await rejectPenaltyReversal({
      reportId: req.params.id,
      note,
      adminUser: req.user,
    });
    return ok(res, 200, "Penalty reversal recommendation rejected", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};
