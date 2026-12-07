import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import {
  getAllTechnicianKyc,
  getTechnicianKyc,
  getTechnicianKycFull,
  verifyTechnicianKyc,
  verifyBankDetails,
  deleteTechnicianKyc,
  getOrphanedKyc,
  deleteOrphanedKyc,
  deleteAllOrphanedKyc,
  adminUpdateTechnicianKycDetails,
  adminUpdateTechnicianBankDetails,
  adminUpdateTechnicianGstin,
  verifyTechnicianGstin,
} from "../Controllers/technicianKycController.js";

const router = express.Router();

// Enforce authentication & Admin/Owner role across all admin KYC routes
router.use(Auth, authorizeRoles("Admin", "Owner"));

const canViewTech = requireScreenPermission("technicians", "view");
const canVerifyKyc = requireScreenPermission("technicians", "verify_kyc");

// List + lookup
router.get("/kyc", canViewTech, getAllTechnicianKyc);
router.get("/kyc/orphaned/list", authorizeRoles("Owner"), getOrphanedKyc);
router.get("/kyc/:technicianId/full", canViewTech, getTechnicianKycFull);
router.get("/kyc/:technicianId", canViewTech, getTechnicianKyc);

// Admin edits technician KYC identity details (bank is separate, Owner-only)
router.put("/kyc/:technicianId", canVerifyKyc, adminUpdateTechnicianKycDetails);
// Owner edits technician bank details directly (bank data is Owner-only)
router.put("/bank/:technicianId", authorizeRoles("Owner"), canVerifyKyc, adminUpdateTechnicianBankDetails);
router.put("/kyc/:technicianId/gstin", canVerifyKyc, adminUpdateTechnicianGstin);
router.put("/gstin/:technicianId/verify", canVerifyKyc, verifyTechnicianGstin);

// Owner verify / reject KYC + bank details
router.put("/kyc/:technicianId/verify", canVerifyKyc, verifyTechnicianKyc);
router.put("/bank/:technicianId/verify", authorizeRoles("Owner"), canVerifyKyc, verifyBankDetails);

// Cleanup (Owner-only)
router.delete("/kyc/orphaned/cleanup/all", authorizeRoles("Owner"), deleteAllOrphanedKyc);
router.delete("/kyc/orphaned/:kycId", authorizeRoles("Owner"), deleteOrphanedKyc);
router.delete("/kyc/:technicianId", authorizeRoles("Owner"), deleteTechnicianKyc);

export default router;
