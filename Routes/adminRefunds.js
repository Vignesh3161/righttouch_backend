import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import {
  adminPreviewRefund,
  adminCreateRefund,
  adminVerifyRefund,
  adminApproveRefund,
  adminRejectRefund,
  adminExecuteRefund,
  adminRetryRefund,
  adminListRefunds,
  adminCreateCustomerPayoutRefund,
  adminApproveCustomerPayoutRefund,
  adminExecuteCustomerPayoutRefund,
  adminRecordCustomerPayoutRefund,
  adminGetRefundDetail,
  adminRequestRefundAbandonment,
  adminApproveRefundAbandonment,
  adminRecordComplaintManualRefund,
} from "../Controllers/refundController.js";
import {
  adminListComplaints,
  adminGetComplaint,
  adminCreateComplaint,
  adminRejectComplaint,
  adminUpdateComplaintStatus,
  adminAssignComplaint,
  adminAddInternalNote,
  adminRequestComplaintInfo,
  ownerDecideAppeal,
  ownerReopenComplaint,
  ownerGetComplaintSettings,
  ownerUpdateComplaintSettings,
  ownerGetComplaintAnalytics,
  ownerListAuditLogs,
  ownerListApprovals,
  listReportCategories,
  adminGetPenaltyPolicy,
  ownerUpdatePenaltyPolicy,
  adminListPenaltyPolicyRules,
  ownerUpsertPenaltyPolicyRule,
  adminRecommendComplaintPenalty,
  ownerApplyComplaintPenalty,
  ownerApproveComplaintPenalty,
  ownerRejectComplaintPenalty,
  ownerWaiveComplaintPenalty,
  adminRecommendComplaintPenaltyReversal,
  ownerApproveComplaintPenaltyReversal,
  ownerRejectComplaintPenaltyReversal,
} from "../Controllers/complaintController.js";

const router = express.Router();
const staff = authorizeRoles("Admin", "Owner", "Finance_Approver");
const approver = authorizeRoles("Owner", "Finance_Approver");
const admin = authorizeRoles("Admin", "Owner");
const owner = authorizeRoles("Owner");

const canViewComplaints = requireScreenPermission("complaints", "view");
const canManageComplaints = requireScreenPermission("complaints", "manage_complaints");
const canAdjudicatePenalties = requireScreenPermission("complaints", "adjudicate_penalties");
const canRecordManualRefund = requireScreenPermission("complaints", "record_manual_refund");
const canAbandonRefunds = requireScreenPermission("complaints", "abandon_refunds");

// Refunds (Maker -> Verifier -> Approver -> Human Execute)
router.post("/refunds/preview", Auth, staff, canViewComplaints, adminPreviewRefund);
router.post("/refunds", Auth, staff, canManageComplaints, adminCreateRefund);
router.post("/refunds/:id/verify", Auth, staff, canManageComplaints, adminVerifyRefund);
router.post("/refunds/:id/approve", Auth, approver, adminApproveRefund);
router.post("/refunds/:id/reject", Auth, staff, canManageComplaints, adminRejectRefund);
router.post("/refunds/:id/execute", Auth, approver, adminExecuteRefund);
router.post("/refunds/:id/retry", Auth, approver, adminRetryRefund);
router.post("/refunds/:id/customer-payout", Auth, staff, canManageComplaints, adminCreateCustomerPayoutRefund);
router.post("/refunds/customer-payout/:payoutId/approve", Auth, approver, adminApproveCustomerPayoutRefund);
router.post("/refunds/customer-payout/:payoutId/record-transfer", Auth, admin, canRecordManualRefund, adminRecordCustomerPayoutRefund);
router.post("/refunds/customer-payout/:payoutId/execute", Auth, admin, canRecordManualRefund, adminExecuteCustomerPayoutRefund);
router.post("/refunds/:id/abandon", Auth, staff, canAbandonRefunds, adminRequestRefundAbandonment);
router.post("/refunds/:id/abandon/approve", Auth, approver, adminApproveRefundAbandonment);
router.get("/refunds", Auth, staff, canViewComplaints, adminListRefunds);
router.get("/refunds/:id", Auth, staff, canViewComplaints, adminGetRefundDetail);

// Penalty Policies (read allowed for Admin with complaints view; writes Owner-only)
router.get("/penalties/policy", Auth, admin, canViewComplaints, adminGetPenaltyPolicy);
router.put("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);
router.patch("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);
router.get("/penalties/policies", Auth, admin, canViewComplaints, adminListPenaltyPolicyRules);
router.post("/penalties/policies", Auth, owner, ownerUpsertPenaltyPolicyRule);
router.put("/penalties/policies/:policyId", Auth, owner, ownerUpsertPenaltyPolicyRule);

// Approvals inbox, settings, analytics, audit logs (Owner / Finance_Approver)
router.get("/approvals", Auth, approver, ownerListApprovals);
router.get("/complaints/settings", Auth, owner, ownerGetComplaintSettings);
router.put("/complaints/settings", Auth, owner, ownerUpdateComplaintSettings);
router.get("/complaints/analytics", Auth, owner, ownerGetComplaintAnalytics);
router.get("/audit-logs", Auth, owner, ownerListAuditLogs);

// Complaints (district-scoped for Admin)
router.get("/complaints/categories", Auth, admin, canViewComplaints, listReportCategories);
router.get("/complaints", Auth, admin, canViewComplaints, adminListComplaints);
router.post("/complaints", Auth, admin, canManageComplaints, adminCreateComplaint);
router.get("/complaints/:id", Auth, admin, canViewComplaints, adminGetComplaint);
router.post("/complaints/:id/reject", Auth, admin, canManageComplaints, adminRejectComplaint);
router.post("/complaints/:id/status", Auth, admin, canManageComplaints, adminUpdateComplaintStatus);
router.post(
  "/complaints/:id/manual-refund",
  Auth,
  staff,
  canRecordManualRefund,
  adminRecordComplaintManualRefund
);
router.post("/complaints/:id/assign", Auth, admin, canManageComplaints, adminAssignComplaint);
router.post("/complaints/:id/notes", Auth, admin, canManageComplaints, adminAddInternalNote);
router.post("/complaints/:id/request-info", Auth, admin, canManageComplaints, adminRequestComplaintInfo);
router.post("/complaints/:id/appeal/decide", Auth, owner, ownerDecideAppeal);
router.post("/complaints/:id/reopen", Auth, owner, ownerReopenComplaint);

// Penalty & Reversal workflow (Admin with adjudicate_penalties can recommend, approve, reject, or waive within assigned district)
router.post("/complaints/:id/penalty/recommend", Auth, admin, canAdjudicatePenalties, adminRecommendComplaintPenalty);
router.post("/complaints/:id/penalty/apply", Auth, owner, ownerApplyComplaintPenalty);
router.post("/complaints/:id/penalty/approve", Auth, owner, ownerApproveComplaintPenalty);
router.post("/complaints/:id/penalty/reject", Auth, owner, ownerRejectComplaintPenalty);
router.post("/complaints/:id/penalty/waive", Auth, owner, ownerWaiveComplaintPenalty);
router.post("/complaints/:id/penalty/reversal/recommend", Auth, admin, canAdjudicatePenalties, adminRecommendComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/approve", Auth, admin, canAdjudicatePenalties, ownerApproveComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/reject", Auth, admin, canAdjudicatePenalties, ownerRejectComplaintPenaltyReversal);

export default router;
