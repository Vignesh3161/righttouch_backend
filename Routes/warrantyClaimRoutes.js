import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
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
router.get("/admin", Auth, authorizeRoles("Owner", "Admin"), requireScreenPermission("complaints", "view"), adminListWarrantyClaims);
router.put("/admin/:id", Auth, authorizeRoles("Owner", "Admin"), requireScreenPermission("complaints", "resolve"), adminUpdateWarrantyClaim);

export default router;
