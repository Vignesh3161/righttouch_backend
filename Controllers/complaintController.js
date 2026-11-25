import {
  createComplaintInternal,
  listReportCategoriesInternal,
  getMyReportsInternal,
  customerWithdrawComplaintInternal,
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
} from "../Services/penaltyPolicyService.js";
import {
  recommendPostCompletionPenalty,
  approvePostCompletionPenalty,
  rejectPostCompletionPenalty,
  waivePostCompletionPenalty,
  recommendPenaltyReversal,
  approvePenaltyReversal,
  rejectPenaltyReversal,
} from "../Services/penaltyWalletService.js";
import { rupeesToPaise } from "../Utils/money.js";
import { ok, fail } from "../Utils/apiResponse.js";

export const customerCreateReport = async (req, res) => {
  try {
    const customerId = req.user.userId;
    const { bookingId, bookingType, complaint, image, category } = req.body;

    const report = await createComplaintInternal({
      customerId,
      bookingId,
      bookingType,
      complaint,
      image,
      category,
    });

    return ok(res, 201, "Complaint filed", { report });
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

    return ok(res, 200, "Complaint withdrawn", { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const listReportCategories = async (req, res) => {
  try {
    const categories = await listReportCategoriesInternal();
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
    const { status = "open", search } = req.query;
    const reports = await adminListComplaintsInternal({ status, search });
    return ok(res, 200, "Complaints", { reports });
  } catch (e) {
    return fail(res, 500, e.message);
  }
};

export const adminGetComplaint = async (req, res) => {
  try {
    const { report, booking, reserveHolds } = await adminGetComplaintInternal(req.params.id);
    return ok(res, 200, "Complaint detail", { report, booking, reserveHolds });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminUpdateComplaintStatus = async (req, res) => {
  try {
    const { status, resolutionNote, refundId, refundAmount, penaltyAmount, faultParty } = req.body;
    const { report, noChange } = await adminUpdateComplaintStatusInternal({
      reportId: req.params.id,
      status,
      resolutionNote,
      refundId,
      refundAmount,
      penaltyAmount,
      faultParty,
      adminUser: req.user,
    });

    if (noChange) {
      return ok(res, 200, "No change", { report });
    }

    const message = status === "under_review" ? "Marked under review" : "Complaint status updated";
    return ok(res, 200, message, { report });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRejectComplaint = async (req, res) => {
  try {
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

export const technicianListMyComplaints = async (req, res) => {
  try {
    const techId = req.user.technicianProfileId;
    const reports = await technicianListMyComplaintsInternal(techId);
    return ok(res, 200, "Complaints filed against you", { reports });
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

    return ok(res, 200, "Response submitted successfully", { report });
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

export const adminRecommendComplaintPenalty = async (req, res) => {
  try {
    const { note } = req.body || {};
    const { report, noChange } = await recommendPostCompletionPenalty({
      reportId: req.params.id,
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

export const ownerApproveComplaintPenalty = async (req, res) => {
  try {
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
        availableDebitedPaise: result.availableDebitedPaise || 0,
        duesAddedPaise: result.duesAddedPaise || 0,
      }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const ownerRejectComplaintPenalty = async (req, res) => {
  try {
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
