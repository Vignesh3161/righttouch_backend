import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import {
  getPartnerSupport,
  getPartnerSupportSetting,
  setPartnerSupportSetting,
} from "../Controllers/supportContactController.js";

const router = express.Router();

// Public: the Partner app's Help & Support screen reads this (no login
// needed, so it also works before sign-in). Support contacts are public.
router.get("/support-contacts/partner", getPartnerSupport);

// Owner only: view and change the contacts from the admin dashboard.
router.get("/admin/settings/support-contacts", Auth, authorizeRoles("Owner"), getPartnerSupportSetting);
router.put("/admin/settings/support-contacts", Auth, authorizeRoles("Owner"), setPartnerSupportSetting);

export default router;
