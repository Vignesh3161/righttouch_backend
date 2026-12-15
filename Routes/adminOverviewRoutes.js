import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { getAdminOverview } from "../Controllers/adminOverviewController.js";

const router = express.Router();

router.get("/overview", Auth, authorizeRoles("Admin", "Owner"), getAdminOverview);

export default router;
