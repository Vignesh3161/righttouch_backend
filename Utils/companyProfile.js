import GlobalSetting from "../Schemas/GlobalSetting.js";

export const COMPANY_INVOICE_PROFILE_KEY = "company.invoiceProfile";
export const REMINDER_CONFIG_KEY = "notifications.reminderConfig";
export const ECOMMERCE_CONFIG_KEY = "products.ecommerceConfig";

const normalizeString = (value, fallback = "") => {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

export const getDefaultCompanyInvoiceProfile = () => ({
  brandName: normalizeString(process.env.PLATFORM_BRAND_NAME, "RightTouch"),
  legalName: normalizeString(process.env.PLATFORM_LEGAL_NAME, "RightTouch Services Private Limited"),
  tagline: normalizeString(process.env.PLATFORM_TAGLINE, "Doorstep Home Services & Certified Maintenance"),
  gstin: normalizeString(process.env.PLATFORM_GSTIN, ""),
  logoUrl: normalizeString(process.env.PLATFORM_LOGO_URL, ""),
  address: normalizeString(process.env.PLATFORM_ADDRESS, ""),
  supportEmail: normalizeString(process.env.PLATFORM_SUPPORT_EMAIL, "support@righttouchservice.com"),
  serviceSacCode: normalizeString(process.env.SERVICE_SAC_CODE, "998311"),
  productSacCode: normalizeString(process.env.PRODUCT_SAC_CODE, "9971"),
});

export const getCompanyInvoiceProfile = async () => {
  const defaults = getDefaultCompanyInvoiceProfile();
  try {
    const doc = await GlobalSetting.findOne({ key: COMPANY_INVOICE_PROFILE_KEY }).lean();
    if (!doc || !doc.value || typeof doc.value !== "object") {
      return defaults;
    }
    const v = doc.value;
    return {
      brandName: normalizeString(v.brandName, defaults.brandName),
      legalName: normalizeString(v.legalName, defaults.legalName),
      tagline: normalizeString(v.tagline, defaults.tagline),
      gstin: normalizeString(v.gstin, defaults.gstin).toUpperCase(),
      logoUrl: normalizeString(v.logoUrl, defaults.logoUrl),
      address: normalizeString(v.address, defaults.address),
      supportEmail: normalizeString(v.supportEmail, defaults.supportEmail),
      serviceSacCode: normalizeString(v.serviceSacCode, defaults.serviceSacCode),
      productSacCode: normalizeString(v.productSacCode, defaults.productSacCode),
    };
  } catch (err) {
    console.warn("[companyProfile] fallback to defaults:", err?.message);
    return defaults;
  }
};

export const getReminderConfig = async () => {
  const defaults = {
    scheduledReminderMinutes: 60,
    scheduledReminderWindowMinutes: 10,
    travelOpenMinutes: 35,
    paymentReminderIntervalHours: 6,
    enableCustomerReminder: true,
    enableTechnicianReminder: true,
  };
  try {
    const doc = await GlobalSetting.findOne({ key: REMINDER_CONFIG_KEY }).lean();
    if (!doc || !doc.value || typeof doc.value !== "object") return defaults;
    const v = doc.value;
    return {
      scheduledReminderMinutes: Math.max(5, Math.min(180, Number(v.scheduledReminderMinutes) || defaults.scheduledReminderMinutes)),
      scheduledReminderWindowMinutes: Math.max(2, Math.min(30, Number(v.scheduledReminderWindowMinutes) || defaults.scheduledReminderWindowMinutes)),
      travelOpenMinutes: Math.max(10, Math.min(120, Number(v.travelOpenMinutes) || defaults.travelOpenMinutes)),
      paymentReminderIntervalHours: Math.max(1, Math.min(72, Number(v.paymentReminderIntervalHours) || defaults.paymentReminderIntervalHours)),
      enableCustomerReminder: v.enableCustomerReminder !== false,
      enableTechnicianReminder: v.enableTechnicianReminder !== false,
    };
  } catch {
    return defaults;
  }
};

export const getEcommerceConfig = async () => {
  const defaults = {
    maxDeliveryDays: 7,
    defaultDeliveryDays: 5,
    defaultCodAdvancePercent: 10,
    codEnabledGlobally: true,
    defaultDeliveryFeePaise: 0,
    freeDeliveryAbovePaise: 0,
  };
  try {
    const doc = await GlobalSetting.findOne({ key: ECOMMERCE_CONFIG_KEY }).lean();
    if (!doc || !doc.value || typeof doc.value !== "object") return defaults;
    const v = doc.value;
    return {
      maxDeliveryDays: Math.max(1, Math.min(30, Number(v.maxDeliveryDays) || defaults.maxDeliveryDays)),
      defaultDeliveryDays: Math.max(1, Math.min(30, Number(v.defaultDeliveryDays) || defaults.defaultDeliveryDays)),
      defaultCodAdvancePercent: Math.max(1, Math.min(100, Number(v.defaultCodAdvancePercent) || defaults.defaultCodAdvancePercent)),
      codEnabledGlobally: v.codEnabledGlobally !== false,
      defaultDeliveryFeePaise: Math.max(0, Math.round(Number(v.defaultDeliveryFeePaise) || 0)),
      freeDeliveryAbovePaise: Math.max(0, Math.round(Number(v.freeDeliveryAbovePaise) || 0)),
    };
  } catch {
    return defaults;
  }
};
