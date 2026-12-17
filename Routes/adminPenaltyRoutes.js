import express from "express";
import {
  Auth,
  authorizeRoles,
  requireAnyScreenPermission,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import {
  createPenaltyController,
  getPenaltyDetailController,
  getTechnicianCancelPolicyController,
  listAllPenaltiesController,
  reviewPenaltyDisputeController,
  reversePenaltyController,
  updateTechnicianCancelPolicyController,
} from "../Controllers/adminPenaltyController.js";

/**
 * Dedicated Technician Penalty Management & Instant/Scheduled Cancellation Rules.
 * Mounted at /api/admin -> /api/admin/penalties/*
 * Registered after adminRefundsRoutes so /penalties/policy and /penalties/policies
 * are matched before /penalties/:id.
 */
const router = express.Router();
const adminOrOwner = authorizeRoles("Admin", "Owner");
const ownerOnly = authorizeRoles("Owner");

// Technician instant/scheduled cancellation policy (viewable by Admin with scheduling/complaints; Owner-editable)
router.get(
  "/penalties/technician-cancel-policy",
  Auth,
  adminOrOwner,
  requireAnyScreenPermission([
    ["scheduling", "view"],
    ["complaints", "view"],
    ["technicians", "view"],
  ]),
  getTechnicianCancelPolicyController
);
router.put(
  "/penalties/technician-cancel-policy",
  Auth,
  ownerOnly,
  updateTechnicianCancelPolicyController
);

// Cross-technician penalty ledger
router.get(
  "/penalties",
  Auth,
  adminOrOwner,
  requireAnyScreenPermission([
    ["technicians", "view"],
    ["complaints", "view"],
  ]),
  listAllPenaltiesController
);
router.post(
  "/penalties",
  Auth,
  adminOrOwner,
  requireScreenPermission("complaints", "adjudicate_penalties"),
  createPenaltyController
);
router.get(
  "/penalties/:id",
  Auth,
  adminOrOwner,
  requireAnyScreenPermission([
    ["technicians", "view"],
    ["complaints", "view"],
  ]),
  getPenaltyDetailController
);
router.post(
  "/penalties/:id/reverse",
  Auth,
  ownerOnly,
  reversePenaltyController
);
router.post(
  "/penalties/:id/dispute/review",
  Auth,
  ownerOnly,
  reviewPenaltyDisputeController
);

export default router;
