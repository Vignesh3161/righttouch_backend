import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { getAdminServices, getAdminServiceById } from "../Controllers/serviceController.js";

const router = express.Router();

// Dedicated Admin/Owner service endpoints returning full internal fields
// (commissionPercentage, technicianAmount, etc.) behind strict role auth.
router.get("/services", Auth, authorizeRoles("Admin", "Owner"), getAdminServices);
router.get("/services/:id", Auth, authorizeRoles("Admin", "Owner"), getAdminServiceById);

export default router;
