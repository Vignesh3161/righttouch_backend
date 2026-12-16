import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import { getAdminOverview, getAdminInsights } from "../Controllers/adminOverviewController.js";

const router = express.Router();

// Overview stays open to every Admin: the sidebar badges and Care Inbox use it.
// The controller leaves out the counts an Admin has no screen permission for.
router.get("/overview", Auth, authorizeRoles("Admin", "Owner"), getAdminOverview);
router.get(
  "/insights",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("dashboard", "view"),
  getAdminInsights
);

export default router;
