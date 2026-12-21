import express from "express";
import GlobalSetting from "../Schemas/GlobalSetting.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { ok, fail } from "../Utils/apiResponse.js";
import { writeAuditLog } from "../Utils/audit.js";
import { logoUpload } from "../Utils/bunnyUpload.js";
import {
  COMPANY_INVOICE_PROFILE_KEY,
  REMINDER_CONFIG_KEY,
  ECOMMERCE_CONFIG_KEY,
  getCompanyInvoiceProfile,
  getReminderConfig,
  getEcommerceConfig,
} from "../Utils/companyProfile.js";

const router = express.Router();

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isSafeHttpsUrl = (value) => {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
};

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
  authorizeRoles("Owner"),
  async (req, res) => {
    try {
      const b = req.body || {};
      const current = await getCompanyInvoiceProfile();
      const gstin = typeof b.gstin === "string" ? b.gstin.trim().toUpperCase() : current.gstin;
      const logoUrl = typeof b.logoUrl === "string" ? b.logoUrl.trim() : current.logoUrl;
      const supportEmail = typeof b.supportEmail === "string" ? b.supportEmail.trim() : current.supportEmail;

      if (gstin && !GSTIN_REGEX.test(gstin)) {
        return fail(res, 400, "Invalid GSTIN format");
      }
      if (!isSafeHttpsUrl(logoUrl)) {
        return fail(res, 400, "logoUrl must be a valid https:// URL");
      }
      if (supportEmail && !EMAIL_REGEX.test(supportEmail)) {
        return fail(res, 400, "Invalid supportEmail format");
      }

      const next = {
        brandName: typeof b.brandName === "string" ? b.brandName.trim() : current.brandName,
        legalName: typeof b.legalName === "string" ? b.legalName.trim() : current.legalName,
        tagline: typeof b.tagline === "string" ? b.tagline.trim() : current.tagline,
        gstin,
        logoUrl,
        address: typeof b.address === "string" ? b.address.trim() : current.address,
        supportEmail,
        serviceSacCode: typeof b.serviceSacCode === "string" ? b.serviceSacCode.trim() : current.serviceSacCode,
        productSacCode: typeof b.productSacCode === "string" ? b.productSacCode.trim() : current.productSacCode,
      };
      await upsertSetting(COMPANY_INVOICE_PROFILE_KEY, next, req);
      await writeAuditLog({
        actorId: req.user?.userId,
        actorRole: req.user?.role,
        action: "COMPANY_INVOICE_PROFILE_UPDATED",
        targetType: "GlobalSetting",
        targetId: COMPANY_INVOICE_PROFILE_KEY,
        before: current,
        after: next,
      }).catch(() => {});
      return ok(res, 200, "Company invoice profile updated", next);
    } catch (err) {
      return fail(res, 500, "Failed to update company invoice profile", { error: err.message });
    }
  }
);

// Upload a company logo file for invoices. Stores it in Bunny storage and
// saves the https link as the invoice profile's logoUrl.
router.post(
  "/company-invoice-profile/logo",
  Auth,
  authorizeRoles("Owner"),
  (req, res, next) => {
    logoUpload.single("logo")(req, res, (err) => {
      if (!err) return next();
      const tooBig = err.code === "LIMIT_FILE_SIZE";
      return fail(res, 400, tooBig ? "Logo must be 2 MB or smaller" : err.message || "Logo upload failed");
    });
  },
  async (req, res) => {
    try {
      const logoUrl = String(req.file?.path || "").trim();
      if (!req.file || !logoUrl) return fail(res, 400, "Choose a PNG, JPG or WebP image to upload");
      if (!/^https:\/\//i.test(logoUrl)) return fail(res, 500, "Upload did not return a public https link");
      const current = await getCompanyInvoiceProfile();
      const next = { ...current, logoUrl };
      await upsertSetting(COMPANY_INVOICE_PROFILE_KEY, next, req);
      await writeAuditLog({
        actorId: req.user?.userId,
        actorRole: req.user?.role,
        action: "COMPANY_INVOICE_LOGO_UPLOADED",
        targetType: "GlobalSetting",
        targetId: COMPANY_INVOICE_PROFILE_KEY,
        before: { logoUrl: current.logoUrl },
        after: { logoUrl },
      }).catch(() => {});
      return ok(res, 200, "Logo uploaded", next);
    } catch (err) {
      return fail(res, 500, "Failed to save logo", { error: err.message });
    }
  }
);

// --- Reminder Config (Item 9: dynamic 1-hour & payment reminders) ---
router.get("/reminders", Auth, authorizeRoles("Owner"), async (_req, res) => {
  try {
    const config = await getReminderConfig();
    return ok(res, 200, "Reminder configuration", config);
  } catch (err) {
    return fail(res, 500, "Failed to load reminder config", { error: err.message });
  }
});

router.put("/reminders", Auth, authorizeRoles("Owner"), async (req, res) => {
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
    await writeAuditLog({
      actorId: req.user?.userId,
      actorRole: req.user?.role,
      action: "REMINDER_CONFIG_UPDATED",
      targetType: "GlobalSetting",
      targetId: REMINDER_CONFIG_KEY,
      before: current,
      after: next,
    }).catch(() => {});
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

router.put("/ecommerce", Auth, authorizeRoles("Owner"), async (req, res) => {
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
    await writeAuditLog({
      actorId: req.user?.userId,
      actorRole: req.user?.role,
      action: "ECOMMERCE_CONFIG_UPDATED",
      targetType: "GlobalSetting",
      targetId: ECOMMERCE_CONFIG_KEY,
      before: current,
      after: next,
    }).catch(() => {});
    return ok(res, 200, "E-commerce configuration updated", next);
  } catch (err) {
    return fail(res, 500, "Failed to update e-commerce config", { error: err.message });
  }
});

export default router;
