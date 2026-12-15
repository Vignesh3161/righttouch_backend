import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { getAdminOverview, getAdminInsights } from "../Controllers/adminOverviewController.js";

const router = express.Router();

router.get("/overview", Auth, authorizeRoles("Admin", "Owner"), getAdminOverview);
router.get("/insights", Auth, authorizeRoles("Admin", "Owner"), getAdminInsights);

export default router;
