import express from "express";
import {
  Auth,
  authorizeRoles,
  requireAnyScreenPermission,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import isTechnician from "../Middleware/isTechnician.js";
import { createMySkillRequest, listMySkillRequests } from "../Controllers/skillRequestController.js";
import { upload, kycUpload } from "../Utils/bunnyUpload.js";
import {
  updateTechnicianLocation,
  createTechnician,
  getAllTechnicians,
  getTechnicianById,
  getMyTechnician,
  updateTechnician,
  getTechnicianSkills,
  addTechnicianSkills,
  removeTechnicianSkills,
  updateTechnicianStatus,
  deleteTechnician,
  updateTechnicianTraining,
  uploadProfileImage,
  registerTechnicianFcmToken,
  getRegistrationDistricts,
  getRegistrationZones,
  validateRegistrationLocation,
  getZoneServicesForTechnician,
  getTechnicianServiceBaseLocation,
  updateTechnicianServiceBaseLocation,
  updateMyServiceBaseLocation,
  listTechniciansMissingServiceBaseLocation,
} from "../Controllers/technician.js";
import { technicianLogin, verifyTechnicianOtp } from "../Controllers/User.js";
import { respondToJob, getMyJobs } from "../Controllers/technicianBroadcastController.js";
import {
  technicianListScheduledPool,
  technicianGetScheduledJobDetails,
  technicianClaimScheduledPoolJob,
  technicianDeclineScheduledPoolJob,
} from "../Controllers/scheduledPoolController.js";
import { initiateBookingCall } from "../Controllers/callLogController.js";
import {
  submitTechnicianKyc,
  submitTechnicianBankDetails,
  submitTechnicianGstin,
  uploadTechnicianKycDocuments,
  getTechnicianKyc,
  getTechnicianKycFull,
  getMyTechnicianKyc,
  getAllTechnicianKyc,
  verifyTechnicianKyc,
  verifyBankDetails,
  listBankChangeRequests,
  reviewBankChangeRequest,
  deleteTechnicianKyc,
  getOrphanedKyc,
  deleteOrphanedKyc,
  deleteAllOrphanedKyc,
} from "../Controllers/technicianKycController.js";
import { updateBookingStatus, getTechnicianJobHistory, getTechnicianBookingDetail, getTechnicianCurrentJobs, uploadWorkImages, getAdminJobHistory, technicianCancelBooking, getTechnicianCancelQuote, getAllAcceptedJobs, getAcceptedScheduledJobs, getTechnicianScheduledCalendar, acceptCancelledJob, requestCompletionOtp, resendCompletionOtp, verifyCompletionOtp, getCompletionStatus, reportCustomerNoShow } from "../Controllers/serviceBookController.js";
import { createWalletTransaction, getWalletTransactions, requestWithdrawal, getMyWithdrawalRequests, cancelMyWithdrawal } from "../Controllers/technicianWalletController.js";
import { getMyZone, getServicesInMyZone } from "../Controllers/zoneAvailabilityController.js";
import {
  technicianListMyComplaints,
  technicianGetComplaintDetail,
  technicianRespondToComplaint,
  technicianCreateComplaint,
  participantSubmitAppeal,
} from "../Controllers/complaintController.js";




const router = express.Router();


/* ================= TECHNICIAN SIGNUP (TERMS REQUIRED) ================= */
// Technician signup route - requires termsAccepted
import { signupAndSendOtp, verifyOtp } from "../Controllers/User.js";
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { enumerationLimiter } from "../Middleware/enumerationLimiter.js";

const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  message: {
    success: false,
    message: "Too many attempts, please try again after 1 minute",
    result: {},
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// 📍 Location-ping limiter — mirrors the socket cap (1 per 5s = 12/min).
// PUT /api/technician/location used to bypass ALL socket limits; an app
// could hammer the HTTP path. Keyed per technician (falls back to IP).
const locationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  message: {
    success: false,
    message: "Location updates too frequent",
    result: {},
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, res) => req.user?.technicianProfileId || ipKeyGenerator(req, res),
  validate: { ip: false, trustProxy: false },
});

router.post("/signup/technician", enumerationLimiter, authLimiter, async (req, res, next) => {
  req.body = req.body || {};
  req.body.role = "Technician";
  // termsAccepted must be sent in body
  return signupAndSendOtp(req, res, next);
});

// H1/H2: verification guesses bounded per-IP on top of the atomic OTP budget.
const otpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: {
    success: false,
    message: "Too many OTP requests, please try again after 1 minute",
    result: {},
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Technician: verify OTP after signup
router.post("/signup/technician/verify-otp", otpLimiter, verifyOtp);

/* ================= TECHNICIAN REGISTRATION FLOW & ZONE-SERVICE ================= */
// Step 1: Get active districts where registration is enabled
router.get("/registration/districts", getRegistrationDistricts);
router.get("/districts", getRegistrationDistricts);

// Step 2: Get active zones for selected district
router.get("/registration/zones", getRegistrationZones);
router.get("/zones", getRegistrationZones);

// Step 3 & 4: Authoritative GPS location & Zone mismatch validation
router.post("/registration/validate-location", validateRegistrationLocation);

// Step 5: Get services available in zone (from ZoneServiceMapping)
router.get("/registration/zone-services", getZoneServicesForTechnician);
router.get("/zone-services", Auth, isTechnician, getZoneServicesForTechnician);

/* ================= TECHNICIAN AUTH ================= */
// H2: login OTP issuance + verification must be rate-limited like every other
// OTP endpoint (these previously had no limiter at all).
router.post("/login/technician", enumerationLimiter, authLimiter, technicianLogin);
router.post("/login/technician/verify-otp", otpLimiter, verifyTechnicianOtp);
router.put("/location", Auth, isTechnician, locationLimiter, updateTechnicianLocation);
router.put("/fcm-token", Auth, isTechnician, registerTechnicianFcmToken);
router.get("/service-base-location/me", Auth, isTechnician, getTechnicianServiceBaseLocation);
router.put("/service-base-location/me", Auth, isTechnician, updateMyServiceBaseLocation);
router.get(
  "/admin/service-base-location/missing",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireAnyScreenPermission([["technicians", "view"], ["scheduling", "view"]]),
  listTechniciansMissingServiceBaseLocation
);
router.get(
  "/admin/technicians/:technicianId/service-base-location",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireAnyScreenPermission([["technicians", "view"], ["scheduling", "view"]]),
  getTechnicianServiceBaseLocation
);
router.put(
  "/admin/technicians/:technicianId/service-base-location",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireAnyScreenPermission([["technicians", "manage_base_location"], ["scheduling", "assign_dispatch"]]),
  updateTechnicianServiceBaseLocation
);
router.post("/technicianData", Auth, createTechnician);
// C3: privileged technician PII listing — Admin/Owner only. Detail endpoint
// keeps Auth and enforces self-or-privileged inside the controller.
router.get(
  "/technicianAll",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireAnyScreenPermission([["technicians", "view"], ["scheduling", "view"], ["city_zones", "view"]]),
  getAllTechnicians
);
router.get("/technicianById/:id", Auth, getTechnicianById);
router.get("/technician/me", Auth, getMyTechnician);
router.put("/updateTechnician", Auth, updateTechnician);
router.get("/technician/skills", Auth, isTechnician, getTechnicianSkills);
router.put("/technician/skills/add", Auth, isTechnician, addTechnicianSkills);
router.put("/technician/skills/remove", Auth, isTechnician, removeTechnicianSkills);
router.post("/skill-requests", Auth, isTechnician, createMySkillRequest);
router.get("/skill-requests", Auth, isTechnician, listMySkillRequests);
router.put(
  "/technician/status",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("technicians", "manage_work_status"),
  updateTechnicianStatus
);
router.put(
  "/:technicianId/training",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("technicians", "manage_training"),
  updateTechnicianTraining
);
router.post("/technician/profile-image", Auth, isTechnician, upload.single("profileImage"), uploadProfileImage);
router.delete("/technicianDelete/:id", Auth, authorizeRoles("Owner", "Technician"), deleteTechnician);

/* ================= TECHNICIAN KYC ================= */

router.post("/kyc", Auth, isTechnician, submitTechnicianKyc);
router.post("/technician/kyc", Auth, isTechnician, submitTechnicianKyc);

router.post("/banks", Auth, isTechnician, submitTechnicianBankDetails);
router.post("/technician/banks", Auth, isTechnician, submitTechnicianBankDetails);
router.post("/kyc/bank-details", Auth, isTechnician, submitTechnicianBankDetails);
router.post("/technician/kyc/bank-details", Auth, isTechnician, submitTechnicianBankDetails);
router.put("/kyc/gstin", Auth, isTechnician, submitTechnicianGstin);
router.put("/technician/kyc/gstin", Auth, isTechnician, submitTechnicianGstin);

router.post(
  "/kyc/upload",
  Auth,
  isTechnician,
  kycUpload.fields([
    { name: "aadhaarImage", maxCount: 2 },
    { name: "panImage", maxCount: 2 },
    { name: "dlImage", maxCount: 2 },
  ]),
  uploadTechnicianKycDocuments
);
router.post(
  "/technician/kyc/upload",
  Auth,
  isTechnician,
  kycUpload.fields([
    { name: "aadhaarImage", maxCount: 2 },
    { name: "panImage", maxCount: 2 },
    { name: "dlImage", maxCount: 2 },
  ]),
  uploadTechnicianKycDocuments
);

// IMPORTANT: define '/me' BEFORE '/:technicianId' so 'me' doesn't get treated as an id.
router.get("/kyc/me", Auth, isTechnician, getMyTechnicianKyc);
router.get("/technician/kyc/me", Auth, isTechnician, getMyTechnicianKyc);

router.get("/kyc", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), getAllTechnicianKyc);
router.get("/technician/kyc", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), getAllTechnicianKyc);

// 🔏 Full unmasked PII — audited access, Owner/Admin only. Define BEFORE
// the generic /:technicianId route (explicit match wins by order).
// Must stay above "/kyc/:technicianId": otherwise "bank-change-requests" is read as a technician id (400).
router.get("/kyc/bank-change-requests", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "verify_kyc"), listBankChangeRequests);
router.get("/kyc/:technicianId/full", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), getTechnicianKycFull);
router.get("/technician/kyc/:technicianId/full", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), getTechnicianKycFull);

router.get("/kyc/:technicianId", Auth, authorizeRoles("Admin", "Owner", "Technician"), requireScreenPermission("technicians", "view"), getTechnicianKyc);
router.get("/technician/kyc/:technicianId", Auth, authorizeRoles("Admin", "Owner", "Technician"), requireScreenPermission("technicians", "view"), getTechnicianKyc);

// 🔒 Rate-limited admin decisions — every approval/rejection is audited
const kycAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 120, // admin review bursts
  message: {
    success: false,
    message: "Too many KYC decisions, please try again later",
    result: {},
  },
  standardHeaders: true,
  legacyHeaders: false,
});

router.put("/kyc/verify", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "verify_kyc"), kycAdminLimiter, verifyTechnicianKyc);
router.put("/technician/kyc/verify", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "verify_kyc"), kycAdminLimiter, verifyTechnicianKyc);

router.put("/kyc/bank/verify", Auth, authorizeRoles("Owner"), requireScreenPermission("technicians", "verify_kyc"), kycAdminLimiter, verifyBankDetails);
router.put("/technician/kyc/bank/verify", Auth, authorizeRoles("Owner"), requireScreenPermission("technicians", "verify_kyc"), kycAdminLimiter, verifyBankDetails);
// P17 #10: bank change requests (technician edits verified details).
router.put("/kyc/bank-change-requests/:technicianId/review", Auth, authorizeRoles("Owner"), requireScreenPermission("technicians", "verify_kyc"), kycAdminLimiter, reviewBankChangeRequest);

router.delete("/deletekyc/:technicianId", Auth, authorizeRoles("Owner"), deleteTechnicianKyc);
router.delete("/technician/deletekyc/:technicianId", Auth, authorizeRoles("Owner"), deleteTechnicianKyc);

router.get("/kyc/orphaned/list", Auth, authorizeRoles("Owner"), getOrphanedKyc);
router.get("/technician/kyc/orphaned/list", Auth, authorizeRoles("Owner"), getOrphanedKyc);

router.delete("/kyc/orphaned/cleanup/all", Auth, authorizeRoles("Owner"), deleteAllOrphanedKyc);
router.delete("/technician/kyc/orphaned/cleanup/all", Auth, authorizeRoles("Owner"), deleteAllOrphanedKyc);

router.delete("/kyc/orphaned/:kycId", Auth, authorizeRoles("Owner"), deleteOrphanedKyc);
router.delete("/technician/kyc/orphaned/:kycId", Auth, authorizeRoles("Owner"), deleteOrphanedKyc);

/* ================= JOB BROADCAST ================= */

router.get("/job-broadcast/my-jobs", Auth, isTechnician, getMyJobs);

router.put("/job-broadcast/respond/:id", Auth, isTechnician, respondToJob);

/* ================= SCHEDULED JOB POOL ================= */
router.get("/scheduled-pool", Auth, isTechnician, technicianListScheduledPool);
router.get("/scheduled-pool/:id", Auth, isTechnician, technicianGetScheduledJobDetails);
router.post("/scheduled-pool/:id/claim", Auth, isTechnician, technicianClaimScheduledPoolJob);
router.post("/scheduled-pool/:id/decline", Auth, isTechnician, technicianDeclineScheduledPoolJob);
router.get("/booking/technician/cancel/:id/quote", Auth, isTechnician, getTechnicianCancelQuote);
router.put("/booking/technician/cancel/:id", Auth, isTechnician, technicianCancelBooking);
router.put("/booking/reaccept/:id", Auth, isTechnician, acceptCancelledJob); // Re-accept cancelled job (optional % penalty, admin-configured)

/* ================= JOB UPDATE ================= */

// Technician updates job status

router.put("/status/:id", Auth, isTechnician, updateBookingStatus);

/* ============ SERVICE COMPLETION OTP (customer-confirmed) ============
   Direct `completed` via PUT /status/:id is closed (409) — completion
   flows only through verify-completion-otp. */
const completionOtpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: {
    success: false,
    message: "Too many verification attempts, please try again after 1 minute",
    result: {},
  },
  standardHeaders: true,
  legacyHeaders: false,
});
router.post("/booking/:id/completion-otp", Auth, isTechnician, completionOtpLimiter, requestCompletionOtp);
router.post("/booking/:id/completion-otp/resend", Auth, isTechnician, completionOtpLimiter, resendCompletionOtp);
router.post("/booking/:id/verify-completion-otp", Auth, isTechnician, completionOtpLimiter, verifyCompletionOtp);
router.post("/booking/:id/customer-no-show", Auth, isTechnician, reportCustomerNoShow);
router.post("/booking/:id/masked-call", Auth, isTechnician, initiateBookingCall);
router.get("/booking/:id/completion-status", Auth, isTechnician, getCompletionStatus);
router.post(
  "/jobs/:id/work-images",
  Auth,
  isTechnician,
  upload.fields([
    { name: "beforeImage", maxCount: 1 },
    { name: "afterImage", maxCount: 1 },
  ]),
  uploadWorkImages
);
router.get("/jobs/current", Auth, authorizeRoles("Admin", "Owner", "Technician"), getTechnicianCurrentJobs); // Supports both Technician and Owner roles
router.get("/jobs/accepted", Auth, authorizeRoles("Admin", "Owner", "Technician"), getAllAcceptedJobs); // Technician/Owner/Admin — all accepted jobs, new→old
router.get("/jobs/accepted/scheduled", Auth, authorizeRoles("Admin", "Owner", "Technician"), getAcceptedScheduledJobs); // Technician/Owner/Admin — accepted scheduled jobs
router.get("/jobs/scheduled", Auth, authorizeRoles("Admin", "Owner", "Technician"), getTechnicianScheduledCalendar); // Technician/Owner/Admin — scheduled jobs grouped by date & slot
router.get("/jobs/history", Auth, isTechnician, getTechnicianJobHistory);
router.get("/booking/:id", Auth, isTechnician, getTechnicianBookingDetail);

/* ================= ADMIN JOB HISTORY (WITH DELETED TECHNICIAN SUPPORT) ================= */
router.get("/admin/jobs/history", Auth, authorizeRoles("Admin", "Owner"), getAdminJobHistory); // Owner/Admin only

/* ================= TECHNICIAN WALLET ================= */

router.post("/wallet/transaction", Auth, authorizeRoles("Owner"), createWalletTransaction);
router.get("/wallet/history", Auth, isTechnician, getWalletTransactions);

// Technician withdrawal requests
router.post("/wallet/withdrawal", Auth, isTechnician, requestWithdrawal);
router.post("/wallet/withdrawal/request", Auth, isTechnician, requestWithdrawal);
router.get("/wallet/withdrawalhistory/me", Auth, isTechnician, getMyWithdrawalRequests);
router.put("/wallet/withdrawal/:id/cancel", Auth, isTechnician, cancelMyWithdrawal);

/* ================= TECHNICIAN ZONE ================= */

router.get("/zone/me", Auth, isTechnician, getMyZone);
router.get("/zone/services", Auth, isTechnician, getServicesInMyZone);

/* ================= TECHNICIAN COMPLAINTS & DISPUTES ================= */

router.get("/complaints", Auth, isTechnician, technicianListMyComplaints);
router.post("/complaints", Auth, isTechnician, technicianCreateComplaint);
router.get("/complaints/:id", Auth, isTechnician, technicianGetComplaintDetail);
router.post(
  "/complaints/:id/respond",
  Auth,
  isTechnician,
  upload.array("images", 5),
  technicianRespondToComplaint
);
router.post("/complaints/:id/appeal", Auth, isTechnician, participantSubmitAppeal);

export default router;
