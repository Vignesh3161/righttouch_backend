import GlobalSetting from "../Schemas/GlobalSetting.js";

/**
 * Partner (technician) app Help & Support contacts, editable by the Owner.
 * Stored in GlobalSetting under PARTNER_SUPPORT_KEY as { phone, email }.
 */
export const PARTNER_SUPPORT_KEY = "support.partnerContacts";

export const DEFAULT_PARTNER_SUPPORT = Object.freeze({
  phone: "+91 95000 72683",
  email: "support@righttouchpartner.com",
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Accepts an Indian mobile/landline in any common form ("9500072683",
 * "+91 95000 72683", "095000-72683") and returns "+91 95000 72683", or null.
 */
export const normalizeSupportPhone = (raw) => {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[1-9]\d{9}$/.test(digits)) return null;
  return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
};

export const normalizeSupportEmail = (raw) => {
  const email = String(raw ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
};

/** Returns { value, errors } where errors maps field -> message. */
export const validatePartnerSupport = (input = {}) => {
  const errors = {};
  const phone = normalizeSupportPhone(input.phone);
  const email = normalizeSupportEmail(input.email);
  if (!phone) errors.phone = "Enter a valid 10-digit Indian phone number.";
  if (!email) errors.email = "Enter a valid email address.";
  return { value: { phone, email }, errors };
};

/** Current contacts with update info; falls back to the defaults. */
export const getPartnerSupportContacts = async () => {
  try {
    const doc = await GlobalSetting.findOne({ key: PARTNER_SUPPORT_KEY }).lean();
    const stored = doc?.value || {};
    return {
      phone: normalizeSupportPhone(stored.phone) || DEFAULT_PARTNER_SUPPORT.phone,
      email: normalizeSupportEmail(stored.email) || DEFAULT_PARTNER_SUPPORT.email,
      isDefault: !doc,
      updatedAt: doc?.lastUpdatedAt || doc?.updatedAt || null,
      updatedByRole: doc?.updatedByRole || null,
    };
  } catch (err) {
    console.error("getPartnerSupportContacts error:", err.message);
    return { ...DEFAULT_PARTNER_SUPPORT, isDefault: true, updatedAt: null, updatedByRole: null };
  }
};
