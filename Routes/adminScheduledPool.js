import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import {
  adminGetScheduledPoolConfig,
  adminUpdateScheduledPoolConfig,
  adminListScheduledPool,
  adminReviewScheduledPoolBooking,
  adminGetEligibleTechnicians,
  adminAssignBooking,
  adminReassignBooking,
  adminReopenBooking,
} from "../Controllers/scheduledPoolController.js";

const router = express.Router();
const admin = authorizeRoles("Admin", "Owner");
const owner = authorizeRoles("Owner");

router.get("/config", Auth, admin, adminGetScheduledPoolConfig);
router.put("/config", Auth, owner, adminUpdateScheduledPoolConfig);
router.patch("/config", Auth, owner, adminUpdateScheduledPoolConfig);

router.get("/", Auth, admin, adminListScheduledPool);
router.get("/:id/eligible-technicians", Auth, admin, adminGetEligibleTechnicians);
router.post("/:id/assign", Auth, admin, adminAssignBooking);
router.post("/:id/reassign", Auth, admin, adminReassignBooking);
router.post("/:id/reopen", Auth, admin, adminReopenBooking);
router.patch("/:id/review", Auth, admin, adminReviewScheduledPoolBooking);

export default router;
