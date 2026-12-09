import GlobalSetting from "../Schemas/GlobalSetting.js";
import { writeAuditLog } from "../Utils/audit.js";
import {
  DEFAULT_SLOT_CONFIG,
  SLOT_CONFIG_KEY,
  getSlotConfigState,
  loadSlotConfig,
  resetSlotConfig,
  saveSlotConfig,
} from "../Utils/slotConfig.js";
import {
  DEFAULT_COMMISSION_GST_PERCENTAGE,
  DEFAULT_GST_MODEL,
  DEFAULT_GST_PERCENTAGE,
  DEFAULT_TCS_ENABLED,
  DEFAULT_TCS_PERCENTAGE,
  GST_MODEL_EXCLUSIVE_V4,
  GST_PERCENTAGE_KEY,
  getGstConfigState,
  loadGstConfig,
  resetGstConfig,
  saveGstSettings,
} from "../Utils/gstConfig.js";
import { getBookingSchedulePayload } from "../Utils/slots.js";
import { clearSlotAvailabilityCache } from "../Services/slotAvailabilityService.js";

/* =====================================================
   GLOBAL SETTINGS — admin-governed platform policy
   Keys:
     "technician.reacceptPenaltyPercent" — % of booking total
       amount debited from a technician's wallet when they
       re-accept a job they previously cancelled.
===================================================== */

const PENALTY_PERCENT_KEY = "technician.reacceptPenaltyPercent";
const DEFAULT_PENALTY_PERCENT = 0;

export const getSettingValue = async (key, fallback = null) => {
  try {
    const setting = await GlobalSetting.findOne({ key }).lean();
    return setting?.value ?? fallback;
  } catch (err) {
    console.error(`getSettingValue(${key}) Error:`, err.message);
    return fallback;
  }
};

export const getReacceptPenaltyPercent = async () => {
  const value = await getSettingValue(PENALTY_PERCENT_KEY, DEFAULT_PENALTY_PERCENT);
  const percent = Number(value);
  return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : DEFAULT_PENALTY_PERCENT;
};

/* ============ ADMIN: GET ============ */
export const getReacceptPenaltySetting = async (req, res) => {
  try {
    const percent = await getReacceptPenaltyPercent();
    return res.status(200).json({
      success: true,
      message: "Re-accept penalty setting fetched",
      result: {
        key: PENALTY_PERCENT_KEY,
        penaltyPercent: percent,
        description:
          "Penalty % of booking total amount debited when a technician re-accepts a job they cancelled.",
      },
    });
  } catch (err) {
    console.error("getReacceptPenaltySetting Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/* ============ ADMIN: SET ============ */
export const setReacceptPenaltySetting = async (req, res) => {
  try {
    const { penaltyPercent } = req.body;
    if (penaltyPercent === undefined || penaltyPercent === null || penaltyPercent === "") {
      return res.status(400).json({ success: false, message: "penaltyPercent is required" });
    }

    const percent = Number(penaltyPercent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return res.status(400).json({ success: false, message: "penaltyPercent must be a number between 0 and 100" });
    }

    const before = await GlobalSetting.findOne({ key: PENALTY_PERCENT_KEY }).lean();

    const setting = await GlobalSetting.findOneAndUpdate(
      { key: PENALTY_PERCENT_KEY },
      {
        $set: {
          value: percent,
          updatedBy: req.user?.userId || null,
          updatedByRole: req.user?.role || null,
          lastUpdatedAt: new Date(),
        },
      },
      { returnDocument: "after", upsert: true }
    );

    // 🔍 Audited — who changed the global penalty policy
    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      targetId: setting._id,
      before: before ? { key: before.key, value: before.value } : null,
      after: { key: setting.key, value: setting.value },
      reason: "Admin updated technician re-accept penalty percentage",
      metadata: { key: PENALTY_PERCENT_KEY },
    });

    return res.status(200).json({
      success: true,
      message: "Re-accept penalty percentage updated",
      result: { key: setting.key, penaltyPercent: setting.value },
    });
  } catch (err) {
    console.error("setReacceptPenaltySetting Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};
/* ============ ADMIN: SCHEDULE SLOT SETTINGS ============ */

const buildSlotSettingResponse = (state) => ({
  key: SLOT_CONFIG_KEY,
  config: state.config,
  defaults: { ...DEFAULT_SLOT_CONFIG },
  updatedBy: state.updatedBy,
  updatedByRole: state.updatedByRole,
  lastUpdatedAt: state.updatedAt,
  preview: getBookingSchedulePayload(),
});

const slotConfigRequestBody = (body = {}) =>
  body && typeof body.config === "object" && body.config !== null ? body.config : body;

export const getScheduleSlotSetting = async (req, res) => {
  try {
    const state = await loadSlotConfig({ force: true });
    return res.status(200).json({
      success: true,
      message: "Schedule slot settings fetched",
      result: buildSlotSettingResponse(state),
    });
  } catch (err) {
    console.error("getScheduleSlotSetting Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const setScheduleSlotSetting = async (req, res) => {
  try {
    const before = getSlotConfigState();
    const state = await saveSlotConfig(slotConfigRequestBody(req.body), req.user);
    clearSlotAvailabilityCache();

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      before: { key: SLOT_CONFIG_KEY, value: before.config },
      after: { key: SLOT_CONFIG_KEY, value: state.config },
      reason: "Admin updated schedule slot configuration",
      metadata: { key: SLOT_CONFIG_KEY },
    });

    return res.status(200).json({
      success: true,
      message: "Schedule slot settings updated",
      result: buildSlotSettingResponse(state),
    });
  } catch (err) {
    console.error("setScheduleSlotSetting Error:", err);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message,
      result: err.details || {},
    });
  }
};

/* ============ ADMIN: GLOBAL GST (INCLUSIVE v3 / EXCLUSIVE v4) ============ */

const buildGstSettingResponse = (state) => {
  const exclusive = state.gstModel === GST_MODEL_EXCLUSIVE_V4;
  return {
    key: GST_PERCENTAGE_KEY,
    gstPercentage: state.gstPercentage,
    gstModel: state.gstModel,
    gstMode: exclusive ? "exclusive" : "inclusive",
    pricingVersion: exclusive ? 4 : 3,
    gstIncluded: !exclusive,
    commissionGstPercentage: state.commissionGstPercentage,
    tcsPercentage: state.tcsPercentage,
    tcsEnabled: state.tcsEnabled,
    defaults: {
      gstPercentage: DEFAULT_GST_PERCENTAGE,
      gstModel: DEFAULT_GST_MODEL,
      commissionGstPercentage: DEFAULT_COMMISSION_GST_PERCENTAGE,
      tcsPercentage: DEFAULT_TCS_PERCENTAGE,
      tcsEnabled: DEFAULT_TCS_ENABLED,
    },
    description: exclusive
      ? "v4 exclusive GST: the owner-entered price is the ex-GST base. GST is added for the customer, commission is charged on the base plus commission GST, and TCS is withheld from the technician payout."
      : "v3 inclusive GST: the owner-entered price is the customer-facing total and GST is extracted out of it. Switch to v4 to add GST on top of base prices.",
    updatedBy: state.updatedBy,
    updatedByRole: state.updatedByRole,
    lastUpdatedAt: state.updatedAt,
  };
};

export const getGstSetting = async (req, res) => {
  try {
    const state = await loadGstConfig({ force: true });
    return res.status(200).json({
      success: true,
      message: "GST setting fetched",
      result: buildGstSettingResponse(state),
    });
  } catch (err) {
    console.error("getGstSetting Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const setGstSetting = async (req, res) => {
  try {
    const before = getGstConfigState();
    const raw = req.body;
    const input =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? raw
        : { gstPercentage: raw?.gstPercentage ?? raw?.percentage ?? raw };
    const state = await saveGstSettings(input, req.user);

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      before: {
        gstPercentage: before.gstPercentage,
        gstModel: before.gstModel,
        commissionGstPercentage: before.commissionGstPercentage,
        tcsPercentage: before.tcsPercentage,
        tcsEnabled: before.tcsEnabled,
      },
      after: {
        gstPercentage: state.gstPercentage,
        gstModel: state.gstModel,
        commissionGstPercentage: state.commissionGstPercentage,
        tcsPercentage: state.tcsPercentage,
        tcsEnabled: state.tcsEnabled,
      },
      reason: "Admin updated global GST configuration",
      metadata: { key: GST_PERCENTAGE_KEY },
    });

    return res.status(200).json({
      success: true,
      message: "GST configuration updated. Changes apply to new bookings only.",
      result: buildGstSettingResponse(state),
    });
  } catch (err) {
    console.error("setGstSetting Error:", err);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message,
      result: err.details || {},
    });
  }
};

export const resetGstSetting = async (req, res) => {
  try {
    const before = getGstConfigState();
    const state = await resetGstConfig(req.user);

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      before: {
        gstPercentage: before.gstPercentage,
        gstModel: before.gstModel,
        commissionGstPercentage: before.commissionGstPercentage,
        tcsPercentage: before.tcsPercentage,
        tcsEnabled: before.tcsEnabled,
      },
      after: {
        gstPercentage: state.gstPercentage,
        gstModel: state.gstModel,
        commissionGstPercentage: state.commissionGstPercentage,
        tcsPercentage: state.tcsPercentage,
        tcsEnabled: state.tcsEnabled,
      },
      reason: "Admin reset global GST configuration to defaults",
      metadata: { key: GST_PERCENTAGE_KEY },
    });

    return res.status(200).json({
      success: true,
      message: "GST configuration reset to defaults",
      result: buildGstSettingResponse(state),
    });
  } catch (err) {
    console.error("resetGstSetting Error:", err);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message,
      result: err.details || {},
    });
  }
};

export const resetScheduleSlotSetting = async (req, res) => {
  try {
    const before = getSlotConfigState();
    const state = await resetSlotConfig(req.user);
    clearSlotAvailabilityCache();

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "setting.update",
      targetType: "GlobalSetting",
      before: { key: SLOT_CONFIG_KEY, value: before.config },
      after: { key: SLOT_CONFIG_KEY, value: state.config },
      reason: "Admin reset schedule slot configuration to defaults",
      metadata: { key: SLOT_CONFIG_KEY },
    });

    return res.status(200).json({
      success: true,
      message: "Schedule slot settings reset to defaults",
      result: buildSlotSettingResponse(state),
    });
  } catch (err) {
    console.error("resetScheduleSlotSetting Error:", err);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message,
      result: err.details || {},
    });
  }
};
