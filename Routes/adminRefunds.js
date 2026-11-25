import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import {
  adminPreviewRefund,
  adminCreateRefund,
  adminApproveRefund,
  adminRetryRefund,
  adminListRefunds,
  adminCreateCustomerPayoutRefund,
} from "../Controllers/refundController.js";
import {
  adminListComplaints,
  adminGetComplaint,
  adminRejectComplaint,
  adminUpdateComplaintStatus,
  listReportCategories,
  adminGetPenaltyPolicy,
  ownerUpdatePenaltyPolicy,
  adminRecommendComplaintPenalty,
  ownerApproveComplaintPenalty,
  ownerRejectComplaintPenalty,
  ownerWaiveComplaintPenalty,
  adminRecommendComplaintPenaltyReversal,
  ownerApproveComplaintPenaltyReversal,
  ownerRejectComplaintPenaltyReversal,
} from "../Controllers/complaintController.js";

const router = express.Router();
const admin = authorizeRoles("Admin", "Owner");
const owner = authorizeRoles("Owner");

router.post("/refunds/preview", Auth, owner, adminPreviewRefund);
router.post("/refunds", Auth, owner, adminCreateRefund);
router.post("/refunds/:id/approve", Auth, owner, adminApproveRefund);
router.post("/refunds/:id/retry", Auth, owner, adminRetryRefund);
router.post("/refunds/:id/customer-payout", Auth, owner, adminCreateCustomerPayoutRefund);
router.get("/refunds", Auth, owner, adminListRefunds);

router.get("/penalties/policy", Auth, admin, adminGetPenaltyPolicy);
router.put("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);
router.patch("/penalties/policy", Auth, owner, ownerUpdatePenaltyPolicy);

router.get("/complaints/categories", Auth, admin, listReportCategories);
router.get("/complaints", Auth, admin, adminListComplaints);
router.get("/complaints/:id", Auth, admin, adminGetComplaint);
router.post("/complaints/:id/reject", Auth, admin, adminRejectComplaint);
router.post("/complaints/:id/status", Auth, admin, adminUpdateComplaintStatus);
router.post("/complaints/:id/penalty/recommend", Auth, admin, adminRecommendComplaintPenalty);
router.post("/complaints/:id/penalty/approve", Auth, owner, ownerApproveComplaintPenalty);
router.post("/complaints/:id/penalty/reject", Auth, owner, ownerRejectComplaintPenalty);
router.post("/complaints/:id/penalty/waive", Auth, owner, ownerWaiveComplaintPenalty);
router.post("/complaints/:id/penalty/reversal/recommend", Auth, admin, adminRecommendComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/approve", Auth, owner, ownerApproveComplaintPenaltyReversal);
router.post("/complaints/:id/penalty/reversal/reject", Auth, owner, ownerRejectComplaintPenaltyReversal);

export default router;
