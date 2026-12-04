import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import {
  adminGetScheduledPoolConfig,
  adminUpdateScheduledPoolConfig,
  adminGetScheduledPoolMetrics,
  adminListScheduledPool,
  adminReviewScheduledPoolBooking,
  adminGetEligibleTechnicians,
  adminAssignBooking,
  adminNotifyPoolBooking,
  adminReassignBooking,
  adminReopenBooking,
} from "../Controllers/scheduledPoolController.js";

const router = express.Router();
const admin = authorizeRoles("Admin", "Owner");
const owner = authorizeRoles("Owner");
const canViewScheduling = requireScreenPermission("scheduling", "view");
const canDispatchScheduling = requireScreenPermission("scheduling", "assign_dispatch");

router.get("/config", Auth, admin, canViewScheduling, adminGetScheduledPoolConfig);
router.put("/config", Auth, owner, adminUpdateScheduledPoolConfig);
router.patch("/config", Auth, owner, adminUpdateScheduledPoolConfig);
router.get("/metrics", Auth, admin, canViewScheduling, adminGetScheduledPoolMetrics);

router.get("/", Auth, admin, canViewScheduling, adminListScheduledPool);
router.get("/:id/eligible-technicians", Auth, admin, canViewScheduling, adminGetEligibleTechnicians);
router.post("/:id/assign", Auth, admin, canDispatchScheduling, adminAssignBooking);
router.post("/:id/notify", Auth, admin, canDispatchScheduling, adminNotifyPoolBooking);
router.post("/:id/reassign", Auth, admin, canDispatchScheduling, adminReassignBooking);
router.post("/:id/reopen", Auth, admin, canDispatchScheduling, adminReopenBooking);
router.patch("/:id/review", Auth, admin, canDispatchScheduling, adminReviewScheduledPoolBooking);

export default router;
