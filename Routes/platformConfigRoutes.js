import express from "express";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { ok, fail } from "../Utils/apiResponse.js";
import {
  COMPANY_INVOICE_PROFILE_KEY,
  REMINDER_CONFIG_KEY,
  ECOMMERCE_CONFIG_KEY,
  getCompanyInvoiceProfile,
  getReminderConfig,
  getEcommerceConfig,
} from "../Utils/companyProfile.js";

const router = express.Router();

const upsertSetting = async (key, value, req) => {
  await GlobalSetting.findOneAndUpdate(
    { key },
    {
      $set: {
        value,
        updatedBy: req.user?.userId || null,
        updatedByRole: req.user?.role || "Owner",
        lastUpdatedAt: new Date(),
      },
    },
    { upsert: true, returnDocument: "after" }
  );
};

// --- Company Invoice Profile (Item 2: dynamic GSTIN, legal/brand name, logo) ---
router.get("/company-invoice-profile", async (_req, res) => {
  try {
    const profile = await getCompanyInvoiceProfile();
    return ok(res, 200, "Company invoice profile", profile);
  } catch (err) {
    return fail(res, 500, "Failed to load company invoice profile", { error: err.message });
  }
});

router.put(
  "/company-invoice-profile",
  Auth,
  authorizeRoles("Owner", "Admin"),
  async (req, res) => {
    try {
      const b = req.body || {};
      const current = await getCompanyInvoiceProfile();
      const next = {
        brandName: typeof b.brandName === "string" ? b.brandName.trim() : current.brandName,
        legalName: typeof b.legalName === "string" ? b.legalName.trim() : current.legalName,
        tagline: typeof b.tagline === "string" ? b.tagline.trim() : current.tagline,
        gstin: typeof b.gstin === "string" ? b.gstin.trim().toUpperCase() : current.gstin,
        logoUrl: typeof b.logoUrl === "string" ? b.logoUrl.trim() : current.logoUrl,
        address: typeof b.address === "string" ? b.address.trim() : current.address,
        supportEmail: typeof b.supportEmail === "string" ? b.supportEmail.trim() : current.supportEmail,
        serviceSacCode: typeof b.serviceSacCode === "string" ? b.serviceSacCode.trim() : current.serviceSacCode,
        productSacCode: typeof b.productSacCode === "string" ? b.productSacCode.trim() : current.productSacCode,
      };
      await upsertSetting(COMPANY_INVOICE_PROFILE_KEY, next, req);
      return ok(res, 200, "Company invoice profile updated", next);
    } catch (err) {
      return fail(res, 500, "Failed to update company invoice profile", { error: err.message });
    }
  }
);

// --- Reminder Config (Item 9: dynamic 1-hour & payment reminders) ---
router.get("/reminders", Auth, authorizeRoles("Owner", "Admin"), async (_req, res) => {
  try {
    const config = await getReminderConfig();
    return ok(res, 200, "Reminder configuration", config);
  } catch (err) {
    return fail(res, 500, "Failed to load reminder config", { error: err.message });
  }
});

router.put("/reminders", Auth, authorizeRoles("Owner", "Admin"), async (req, res) => {
  try {
    const b = req.body || {};
    const current = await getReminderConfig();
    const next = {
      scheduledReminderMinutes: Math.max(5, Math.min(180, Number(b.scheduledReminderMinutes ?? current.scheduledReminderMinutes) || 60)),
      scheduledReminderWindowMinutes: Math.max(2, Math.min(30, Number(b.scheduledReminderWindowMinutes ?? current.scheduledReminderWindowMinutes) || 10)),
      travelOpenMinutes: Math.max(10, Math.min(120, Number(b.travelOpenMinutes ?? current.travelOpenMinutes) || 35)),
      paymentReminderIntervalHours: Math.max(1, Math.min(72, Number(b.paymentReminderIntervalHours ?? current.paymentReminderIntervalHours) || 6)),
      enableCustomerReminder: b.enableCustomerReminder !== undefined ? Boolean(b.enableCustomerReminder) : current.enableCustomerReminder,
      enableTechnicianReminder: b.enableTechnicianReminder !== undefined ? Boolean(b.enableTechnicianReminder) : current.enableTechnicianReminder,
    };
    await upsertSetting(REMINDER_CONFIG_KEY, next, req);
    return ok(res, 200, "Reminder configuration updated", next);
  } catch (err) {
    return fail(res, 500, "Failed to update reminder config", { error: err.message });
  }
});

// --- E-Commerce Config (Item 11: max delivery days, COD advance %) ---
router.get("/ecommerce", async (_req, res) => {
  try {
    const config = await getEcommerceConfig();
    return ok(res, 200, "E-commerce configuration", config);
  } catch (err) {
    return fail(res, 500, "Failed to load e-commerce config", { error: err.message });
  }
});

router.put("/ecommerce", Auth, authorizeRoles("Owner", "Admin"), async (req, res) => {
  try {
    const b = req.body || {};
    const current = await getEcommerceConfig();
    const next = {
      maxDeliveryDays: Math.max(1, Math.min(30, Number(b.maxDeliveryDays ?? current.maxDeliveryDays) || 7)),
      defaultDeliveryDays: Math.max(1, Math.min(30, Number(b.defaultDeliveryDays ?? current.defaultDeliveryDays) || 5)),
      defaultCodAdvancePercent: Math.max(1, Math.min(100, Number(b.defaultCodAdvancePercent ?? current.defaultCodAdvancePercent) || 10)),
      codEnabledGlobally: b.codEnabledGlobally !== undefined ? Boolean(b.codEnabledGlobally) : current.codEnabledGlobally,
      defaultDeliveryFeePaise: Math.max(0, Math.round(Number(b.defaultDeliveryFeePaise ?? current.defaultDeliveryFeePaise) || 0)),
      freeDeliveryAbovePaise: Math.max(0, Math.round(Number(b.freeDeliveryAbovePaise ?? current.freeDeliveryAbovePaise) || 0)),
    };
    await upsertSetting(ECOMMERCE_CONFIG_KEY, next, req);
    return ok(res, 200, "E-commerce configuration updated", next);
  } catch (err) {
    return fail(res, 500, "Failed to update e-commerce config", { error: err.message });
  }
});

export default router;
