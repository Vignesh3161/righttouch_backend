import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import { adminListSkillRequests, adminReviewSkillRequest } from "../Controllers/skillRequestController.js";

const router = express.Router();

router.get(
  "/technician-skill-requests",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("technicians", "view"),
  adminListSkillRequests
);
router.put(
  "/technician-skill-requests/:id/review",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("technicians", "manage_skills"),
  adminReviewSkillRequest
);

export default router;
