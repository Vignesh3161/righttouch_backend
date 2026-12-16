import GlobalSetting from "../Schemas/GlobalSetting.js";
import { writeAuditLog } from "../Utils/audit.js";
import { ok, fail } from "../Utils/apiResponse.js";
import {
  DEFAULT_PARTNER_SUPPORT,
  PARTNER_SUPPORT_KEY,
  getPartnerSupportContacts,
  validatePartnerSupport,
} from "../Utils/supportContacts.js";

/* ============ PUBLIC: Partner app Help & Support ============ */
export const getPartnerSupport = async (req, res) => {
  const contacts = await getPartnerSupportContacts();
  return ok(res, 200, "Support contacts", {
    phone: contacts.phone,
    email: contacts.email,
    updatedAt: contacts.updatedAt,
  });
};

/* ============ OWNER: GET ============ */
export const getPartnerSupportSetting = async (req, res) => {
  const contacts = await getPartnerSupportContacts();
  return ok(res, 200, "Support contacts setting", {
    key: PARTNER_SUPPORT_KEY,
    ...contacts,
    defaults: { ...DEFAULT_PARTNER_SUPPORT },
  });
};

/* ============ OWNER: SET ============ */
export const setPartnerSupportSetting = async (req, res) => {
  try {
    const { value, errors } = validatePartnerSupport(req.body || {});
    if (Object.keys(errors).length) {
      return fail(res, 400, Object.values(errors).join(" "), {
        code: "INVALID_SUPPORT_CONTACTS",
        fields: errors,
      });
    }

    const before = await GlobalSetting.findOne({ key: PARTNER_SUPPORT_KEY }).lean();
    const setting = await GlobalSetting.findOneAndUpdate(
      { key: PARTNER_SUPPORT_KEY },
      {
        $set: {
          value,
          updatedBy: req.user?.userId || null,
          updatedByRole: req.user?.role || null,
          lastUpdatedAt: new Date(),
        },
      },
      { returnDocument: "after", upsert: true }
    );

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      targetId: setting._id,
      before: before ? { key: before.key, value: before.value } : null,
      after: { key: setting.key, value: setting.value },
      reason: "Owner updated Partner app support contacts",
      metadata: { key: PARTNER_SUPPORT_KEY },
    });

    const contacts = await getPartnerSupportContacts();
    return ok(res, 200, "Support contacts updated", {
      key: PARTNER_SUPPORT_KEY,
      ...contacts,
      defaults: { ...DEFAULT_PARTNER_SUPPORT },
    });
  } catch (err) {
    console.error("setPartnerSupportSetting error:", err);
    return fail(res, 500, "Could not save support contacts");
  }
};
