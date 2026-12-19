import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import {
  listWarrantyEligibleItems,
  createWarrantyClaim,
  listMyWarrantyClaims,
  adminListWarrantyClaims,
  adminUpdateWarrantyClaim,
} from "../Controllers/warrantyClaimController.js";

const router = express.Router();

// Customer endpoints
router.get("/eligible", Auth, listWarrantyEligibleItems);
router.get("/my-claims", Auth, listMyWarrantyClaims);
router.post("/", Auth, createWarrantyClaim);

// Admin / Owner endpoints
router.get("/admin", Auth, authorizeRoles("Owner", "Admin"), adminListWarrantyClaims);
router.put("/admin/:id", Auth, authorizeRoles("Owner", "Admin"), adminUpdateWarrantyClaim);

export default router;
