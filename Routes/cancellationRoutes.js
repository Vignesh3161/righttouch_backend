import express from "express";
import {
  Auth,
  authorizeRoles,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import {
  collectCancellationFee,
  getCancellationDetail,
  getCancellationPolicies,
  listCancellations,
  publishCancellationPolicy,
  recordCancellationRefund,
  saveCancellationPolicy,
  updateCancellationNote,
  waiveCancellationFee,
} from "../Controllers/cancellationController.js";

const router = express.Router();

/* ================= OWNER: CANCELLATION POLICIES ================= */
router.get("/cancellation-policies", Auth, authorizeRoles("Owner"), getCancellationPolicies);
router.put("/cancellation-policies/:bookingType", Auth, authorizeRoles("Owner"), saveCancellationPolicy);
router.post(
  "/cancellation-policies/:bookingType/publish",
  Auth,
  authorizeRoles("Owner"),
  publishCancellationPolicy
);

/* ================= ADMIN/OWNER: CANCELLATION LIST ================= */
router.get(
  "/cancellations",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("scheduling", "view"),
  listCancellations
);
router.get(
  "/cancellations/:id",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("scheduling", "view"),
  getCancellationDetail
);
router.put(
  "/cancellations/:id/note",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("scheduling", "modify_bookings"),
  updateCancellationNote
);
router.post(
  "/cancellations/:id/manual-refund",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("complaints", "record_manual_refund"),
  recordCancellationRefund
);
router.post(
  "/cancellations/:id/waive",
  Auth,
  authorizeRoles("Owner"),
  waiveCancellationFee
);
router.post(
  "/cancellations/:id/collect",
  Auth,
  authorizeRoles("Owner"),
  collectCancellationFee
);

export default router;
