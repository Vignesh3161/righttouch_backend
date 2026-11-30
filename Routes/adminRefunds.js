import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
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

// Refunds (Maker -> Verifier -> Approver -> Human Execute)
router.post("/refunds/preview", Auth, staff, adminPreviewRefund);
router.post("/refunds", Auth, staff, adminCreateRefund);
router.post("/refunds/:id/verify", Auth, staff, adminVerifyRefund);
router.post("/refunds/:id/approve", Auth, staff, adminApproveRefund);
router.post("/refunds/:id/reject", Auth, staff, adminRejectRefund);
router.post("/refunds/:id/execute", Auth, approver, adminExecuteRefund);
router.post("/refunds/:id/retry", Auth, approver, adminRetryRefund);
router.post("/refunds/:id/customer-payout", Auth, staff, adminCreateCustomerPayoutRefund);
router.post("/refunds/customer-payout/:payoutId/approve", Auth, approver, adminApproveCustomerPayoutRefund);
router.post("/refunds/customer-payout/:payoutId/execute", Auth, approver, adminExecuteCustomerPayoutRefund);
router.get("/refunds", Auth, staff, adminListRefunds);

// Penalty Policies
router.get("/penalties/policy", Auth, admin, adminGetPenaltyPolicy);
router.put("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);
router.patch("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);
router.get("/penalties/policies", Auth, admin, adminListPenaltyPolicyRules);
router.post("/penalties/policies", Auth, owner, ownerUpsertPenaltyPolicyRule);
router.put("/penalties/policies/:policyId", Auth, owner, ownerUpsertPenaltyPolicyRule);

// Approvals inbox, settings, analytics, audit logs
router.get("/approvals", Auth, approver, ownerListApprovals);
router.get("/complaints/settings", Auth, owner, ownerGetComplaintSettings);
router.put("/complaints/settings", Auth, owner, ownerUpdateComplaintSettings);
router.get("/complaints/analytics", Auth, owner, ownerGetComplaintAnalytics);
router.get("/audit-logs", Auth, owner, ownerListAuditLogs);

// Complaints
router.get("/complaints/categories", Auth, admin, listReportCategories);
router.get("/complaints", Auth, admin, adminListComplaints);
router.post("/complaints", Auth, admin, adminCreateComplaint);
router.get("/complaints/:id", Auth, admin, adminGetComplaint);
router.post("/complaints/:id/reject", Auth, admin, adminRejectComplaint);
router.post("/complaints/:id/status", Auth, admin, adminUpdateComplaintStatus);
router.post("/complaints/:id/assign", Auth, admin, adminAssignComplaint);
router.post("/complaints/:id/notes", Auth, admin, adminAddInternalNote);
router.post("/complaints/:id/request-info", Auth, admin, adminRequestComplaintInfo);
router.post("/complaints/:id/appeal/decide", Auth, owner, ownerDecideAppeal);
router.post("/complaints/:id/reopen", Auth, owner, ownerReopenComplaint);

// Penalty & Reversal workflow
router.post("/complaints/:id/penalty/recommend", Auth, admin, adminRecommendComplaintPenalty);
router.post("/complaints/:id/penalty/approve", Auth, owner, ownerApproveComplaintPenalty);
router.post("/complaints/:id/penalty/reject", Auth, owner, ownerRejectComplaintPenalty);
router.post("/complaints/:id/penalty/waive", Auth, owner, ownerWaiveComplaintPenalty);
router.post("/complaints/:id/penalty/reversal/recommend", Auth, admin, adminRecommendComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/approve", Auth, owner, ownerApproveComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/reject", Auth, owner, ownerRejectComplaintPenaltyReversal);

export default router;
