import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import { assertBookingOrTechnicianInDistrictScope } from "../Utils/complaintDistrictScope.js";

import {
  getTechnicianBankDetailsForAdmin,
  getAdminWalletSummary,
  getAllWithdrawalRequests,
  exportWithdrawalRequests,
  exportApprovedBulkPayments,
  getWithdrawalDetails,
  approveWithdrawal,
  rejectWithdrawal,
  cancelWithdrawal,
  markWithdrawalPaid,
  revertPaidWithdrawal,
  rePayFailedWithdrawal,
  releaseFailedWithdrawalToAvailable,
  toggleTechnicianPayoutFreeze,
  getAutoPayoutSummary,
  getAutoPayoutSettings,
  updateAutoPayoutSettings,
  adminManualPayoutToTechnician,
  recordOfflineTechnicianPayment,
  approveAdminManualPayout,
  resolveManualReviewPayout,
  getTechnicianWalletOverview,
  getWalletTransactions,
  exportWalletTransactions,
  createTechnicianPenaltyHandler,
  getTechnicianPenaltiesHandler,
  uploadWithdrawalReceiptHandler,
} from "../Controllers/adminWalletController.js";
import { getWithdrawalReceipt } from "../Controllers/technicianWalletController.js";
import { payoutReceiptUpload } from "../Utils/bunnyUpload.js";

import {
  setServiceCommission,
  getServiceCommission,
  getAllServiceCommissions,
  overrideBookingCommission,
  getAuditLogs,
} from "../Controllers/adminCommissionController.js";

import {
  getGstSetting,
  getReacceptPenaltySetting,
  resetGstSetting,
  setGstSetting,
  setReacceptPenaltySetting,
} from "../Controllers/adminSettingsController.js";

const router = express.Router();

// AR1: an Admin may only touch the wallet of a technician in an assigned district.
const technicianInAdminScope = async (req, res, next) => {
  try {
    await assertBookingOrTechnicianInDistrictScope(req, {
      technicianId: req.params.technicianId,
      label: "technician",
    });
    return next();
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      code: err.code,
      message: err.message,
      result: {},
    });
  }
};

/* ================= ADMIN WALLET ================= */

// Summary
router.get("/wallet", Auth, authorizeRoles("Owner"), getAdminWalletSummary);

// All withdrawal requests (?status=pending|approved|paid|rejected|processing, ?type=auto|manual)
router.get("/wallet/withdrawalhistory", Auth, authorizeRoles("Owner"), getAllWithdrawalRequests);
router.get("/wallet/withdrawals", Auth, authorizeRoles("Owner"), getAllWithdrawalRequests);
router.get("/wallet/export", Auth, authorizeRoles("Owner"), exportWithdrawalRequests);
router.get("/wallet/bulk-payment-export", Auth, authorizeRoles("Owner"), exportApprovedBulkPayments);
router.get("/wallet/withdrawal/:id/receipt", Auth, authorizeRoles("Owner"), getWithdrawalReceipt);
router.get("/wallet/withdrawal/:id/details", Auth, authorizeRoles("Owner"), getWithdrawalDetails);

// 💸 Auto-payout monitoring — dashboard summary (counts + amounts)
router.get("/wallet/auto-payouts/summary", Auth, authorizeRoles("Owner"), getAutoPayoutSummary);

// 💸 Global auto-payout configuration (enabled / threshold / maintenance floor)
router.get("/settings/auto-payout", Auth, authorizeRoles("Owner"), getAutoPayoutSettings);
router.put("/settings/auto-payout", Auth, authorizeRoles("Owner"), updateAutoPayoutSettings);

// Decide withdrawal
router.put("/wallet/withdrawal/:id/approve", Auth, authorizeRoles("Owner", "Finance_Approver"), approveWithdrawal);
router.put("/wallet/withdrawal/:id/reject", Auth, authorizeRoles("Owner", "Finance_Approver"), rejectWithdrawal);
router.put("/wallet/withdrawal/:id/cancel", Auth, authorizeRoles("Owner", "Finance_Approver"), cancelWithdrawal);

// 💰 Manual bank-transfer flow: record an offline transfer (approved->paid),
// revert a wrongly-recorded payment (paid->failed), re-pay or release-to-available (2nd approval).
router.post(
  "/wallet/withdrawal/upload-receipt",
  Auth,
  authorizeRoles("Owner", "Finance_Approver"),
  payoutReceiptUpload.single("receipt"),
  uploadWithdrawalReceiptHandler
);
router.post("/wallet/withdrawal/:id/mark-paid", Auth, authorizeRoles("Owner", "Finance_Approver"), markWithdrawalPaid);
router.post("/wallet/withdrawal/:id/revert-paid", Auth, authorizeRoles("Owner"), revertPaidWithdrawal);
router.post("/wallet/withdrawal/:id/re-pay", Auth, authorizeRoles("Owner", "Finance_Approver"), rePayFailedWithdrawal);
router.post("/wallet/withdrawal/:id/release-to-available", Auth, authorizeRoles("Owner", "Finance_Approver"), releaseFailedWithdrawalToAvailable);

// 🔍 Admin technician wallet overview — inspect balances, blocks, KYC
// summary and payout history before selecting a technician for payout.
// AR1: Admins need the matching screen permission AND the technician in an
// assigned district. The platform-wide ledger is Finance (Owner-only module).
// 🏦 Technician bank/UPI details for the wallet panel. Masked by default;
// ?reveal=true (Owner only, audited) returns the full account number.
router.get("/wallet/technician/:technicianId/bank-details", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), technicianInAdminScope, getTechnicianBankDetailsForAdmin);
router.get("/wallet/technician/:technicianId", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("technicians", "view"), technicianInAdminScope, getTechnicianWalletOverview);
router.post("/wallet/technician/:technicianId/penalties", Auth, authorizeRoles("Admin", "Owner"), requireScreenPermission("complaints", "adjudicate_penalties"), technicianInAdminScope, createTechnicianPenaltyHandler);
router.get("/wallet/technician/:technicianId/penalties", Auth, authorizeRoles("Admin", "Owner", "Finance_Approver"), requireScreenPermission("technicians", "view"), technicianInAdminScope, getTechnicianPenaltiesHandler);
router.get("/wallet/transactions", Auth, authorizeRoles("Owner", "Finance_Approver"), getWalletTransactions);
router.get("/wallet/transactions/export", Auth, authorizeRoles("Owner", "Finance_Approver"), exportWalletTransactions);

// 🔒 Admin Freeze/Unfreeze technician payouts
router.put("/wallet/technician/:technicianId/freeze", Auth, authorizeRoles("Owner"), toggleTechnicianPayoutFreeze);

// 💸 Admin manual "Send Money" to a technician — reserve-at-request model.
// origin = admin_direct; below the configurable dual-approval threshold it
// parks in `approved`, at/above it parks in `requested` for a second admin.
router.post("/wallet/technician/:technicianId/send-money", Auth, authorizeRoles("Owner"), adminManualPayoutToTechnician);
router.post("/wallet/technician/:technicianId/record-payment", Auth, authorizeRoles("Owner"), recordOfflineTechnicianPayment);

// ✅ Second-admin approval for a high-value (dual-approval) admin_direct payout.
router.put("/wallet/withdrawal/:id/approve-manual-payout", Auth, authorizeRoles("Owner", "Finance_Approver"), approveAdminManualPayout);

// 🛠️ Admin resolves an ambiguous (manual_review) payout: complete | revert.
router.put("/wallet/withdrawal/:id/resolve-manual-review", Auth, authorizeRoles("Owner"), resolveManualReviewPayout);

/* ================= COMMISSION GOVERNANCE (Owner, audited) ================= */

// List all services with their commission config (admin UI) — must be
// registered BEFORE /commission/service/:serviceId so "services" is not
// captured as an id.
router.get(
  "/commission/services",
  Auth,
  authorizeRoles("Owner"),
  getAllServiceCommissions
);

// View one service's commission config (live + effective + fallback)
router.get(
  "/commission/service/:serviceId",
  Auth,
  authorizeRoles("Owner"),
  getServiceCommission
);

// Set commission percentage for a service — updates the live field AND
// writes a versioned rule (effectiveFrom optional, defaults to now).
router.put(
  "/commission/service/:serviceId",
  Auth,
  authorizeRoles("Owner"),
  setServiceCommission
);

// Booking-level override (requires reason, audit-logged, unpaid bookings only)
router.put(
  "/commission/booking/:bookingId/override",
  Auth,
  authorizeRoles("Owner"),
  overrideBookingCommission
);

/* ================= AUDIT ================= */

router.get("/audit-logs", Auth, authorizeRoles("Owner"), getAuditLogs);

/* ================= GLOBAL SETTINGS (Admin/Owner, audited) ================= */

// Technician re-accept penalty: % of booking total debited when a technician
// re-accepts a job they previously cancelled.
router.get(
  "/settings/reaccept-penalty",
  Auth,
  authorizeRoles("Owner"),
  getReacceptPenaltySetting
);
router.put(
  "/settings/reaccept-penalty",
  Auth,
  authorizeRoles("Owner"),
  setReacceptPenaltySetting
);

// Global INCLUSIVE GST rate (single source of truth; no per-service rate).
// The owner-entered service price is the customer-facing total; GST is
// extracted out of it and never added on top.
router.get("/settings/gst", Auth, authorizeRoles("Owner"), getGstSetting);
router.put("/settings/gst", Auth, authorizeRoles("Owner"), setGstSetting);
router.post("/settings/gst/reset", Auth, authorizeRoles("Owner"), resetGstSetting);

export default router;

