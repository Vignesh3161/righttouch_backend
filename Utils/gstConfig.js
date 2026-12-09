import mongoose from "mongoose";
import GlobalSetting from "../Schemas/GlobalSetting.js";

/**
 * 🧾 GLOBAL GST CONFIG — single source of truth for platform tax pricing.
 *
 * Keys:
 *   "pricing.gstPercentage"           0–28, at most 2 decimals.
 *   "pricing.gstModel"                "inclusive_v3" | "exclusive_v4"
 *   "pricing.commissionGstPercentage" GST on the platform commission (v4)
 *   "pricing.tcsPercentage"           TCS withheld from technician payout (v4)
 *   "pricing.tcsEnabled"              enable TCS withholding (v4)
 *
 * v3 (default): the owner-entered service price is the customer-facing
 * GST-inclusive total and GST is extracted out of it.
 *
 * v4 (optional): the owner-entered service price is the EX-GST base. GST is
 * added on top for the customer. Commission is charged on the base, commission
 * GST is added to the platform invoice, and TCS is withheld from the technician
 * payout.
 *
 * The selected model is read once per checkout and snapshotted onto the
 * booking; historical snapshots are never recomputed.
 */

export const GST_PERCENTAGE_KEY = "pricing.gstPercentage";
export const GST_MODEL_KEY = "pricing.gstModel";
export const COMMISSION_GST_PERCENTAGE_KEY = "pricing.commissionGstPercentage";
export const TCS_PERCENTAGE_KEY = "pricing.tcsPercentage";
export const TCS_ENABLED_KEY = "pricing.tcsEnabled";

export const DEFAULT_GST_PERCENTAGE = 0;
export const MIN_GST_PERCENTAGE = 0;
export const MAX_GST_PERCENTAGE = 28;

export const GST_MODEL_INCLUSIVE_V3 = "inclusive_v3";
export const GST_MODEL_EXCLUSIVE_V4 = "exclusive_v4";
export const DEFAULT_GST_MODEL = GST_MODEL_INCLUSIVE_V3;

export const DEFAULT_COMMISSION_GST_PERCENTAGE = 18;
export const DEFAULT_TCS_PERCENTAGE = 1;
export const DEFAULT_TCS_ENABLED = true;

let cachedPercentage = DEFAULT_GST_PERCENTAGE;
let cachedModel = DEFAULT_GST_MODEL;
let cachedCommissionGstPercentage = DEFAULT_COMMISSION_GST_PERCENTAGE;
let cachedTcsPercentage = DEFAULT_TCS_PERCENTAGE;
let cachedTcsEnabled = DEFAULT_TCS_ENABLED;
let cachedVersion = 0;
let cachedUpdatedAt = null;
let cachedUpdatedBy = null;
let cachedUpdatedByRole = null;
let lastLoadedAt = 0;
let loadPromise = null;

const canUseDb = () => mongoose.connection?.readyState === 1;

const extractPercentage = (value) => {
  if (value && typeof value === "object") {
    return value.gstPercentage ?? value.percentage ?? null;
  }
  return value;
};

/**
 * Validate a GST percentage: finite number, 0–28, at most 2 decimals.
 * @returns {{valid: boolean, value: number|null, errors: string[]}}
 */
export const validateGstPercentage = (input) => {
  const raw = extractPercentage(input);
  if (raw === null || raw === undefined || raw === "") {
    return { valid: false, value: null, errors: ["gstPercentage is required"] };
  }

  const number = Number(raw);
  if (!Number.isFinite(number)) {
    return { valid: false, value: null, errors: ["gstPercentage must be a finite number"] };
  }
  if (number < MIN_GST_PERCENTAGE || number > MAX_GST_PERCENTAGE) {
    return {
      valid: false,
      value: null,
      errors: [`gstPercentage must be between ${MIN_GST_PERCENTAGE} and ${MAX_GST_PERCENTAGE}`],
    };
  }

  const scaled = number * 100;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-9) {
    return { valid: false, value: null, errors: ["gstPercentage supports at most 2 decimal places"] };
  }

  return { valid: true, value: Math.round(scaled) / 100, errors: [] };
};

export const validateGstModel = (input) => {
  const value = String(input || "").trim().toLowerCase();
  if (value === GST_MODEL_INCLUSIVE_V3 || value === GST_MODEL_EXCLUSIVE_V4) {
    return { valid: true, value, errors: [] };
  }
  if (value === "inclusive" || value === "v3") {
    return { valid: true, value: GST_MODEL_INCLUSIVE_V3, errors: [] };
  }
  if (value === "exclusive" || value === "v4") {
    return { valid: true, value: GST_MODEL_EXCLUSIVE_V4, errors: [] };
  }
  return {
    valid: false,
    value: null,
    errors: [`gstModel must be one of ${GST_MODEL_INCLUSIVE_V3}|${GST_MODEL_EXCLUSIVE_V4}`],
  };
};

export const validatePercentage = (input, { field, min = 0, max = 100 } = {}) => {
  if (input === null || input === undefined || input === "") {
    return { valid: false, value: null, errors: [`${field} is required`] };
  }
  const number = Number(input);
  if (!Number.isFinite(number)) {
    return { valid: false, value: null, errors: [`${field} must be a finite number`] };
  }
  if (number < min || number > max) {
    return { valid: false, value: null, errors: [`${field} must be between ${min} and ${max}`] };
  }
  const scaled = number * 100;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-9) {
    return { valid: false, value: null, errors: [`${field} supports at most 2 decimal places`] };
  }
  return { valid: true, value: Math.round(scaled) / 100, errors: [] };
};

export const validateTcsEnabled = (input) => {
  if (typeof input === "boolean") return { valid: true, value: input, errors: [] };
  if (input === "true" || input === 1 || input === "1") return { valid: true, value: true, errors: [] };
  if (input === "false" || input === 0 || input === "0") return { valid: true, value: false, errors: [] };
  return { valid: false, value: null, errors: ["tcsEnabled must be a boolean"] };
};

const applySettingDoc = (doc) => {
  const validation = validateGstPercentage(doc?.value);
  cachedPercentage = validation.valid ? validation.value : DEFAULT_GST_PERCENTAGE;
  cachedUpdatedAt = doc?.lastUpdatedAt || doc?.updatedAt || null;
  cachedUpdatedBy = doc?.updatedBy || null;
  cachedUpdatedByRole = doc?.updatedByRole || null;
};

const applyDocFor = (doc) => {
  if (!doc) return;
  if (doc.key === GST_PERCENTAGE_KEY) {
    applySettingDoc(doc);
  } else if (doc.key === GST_MODEL_KEY) {
    const validation = validateGstModel(doc.value);
    cachedModel = validation.valid ? validation.value : DEFAULT_GST_MODEL;
  } else if (doc.key === COMMISSION_GST_PERCENTAGE_KEY) {
    const validation = validatePercentage(doc.value, {
      field: "commissionGstPercentage",
      min: 0,
      max: MAX_GST_PERCENTAGE,
    });
    cachedCommissionGstPercentage = validation.valid
      ? validation.value
      : DEFAULT_COMMISSION_GST_PERCENTAGE;
  } else if (doc.key === TCS_PERCENTAGE_KEY) {
    const validation = validatePercentage(doc.value, {
      field: "tcsPercentage",
      min: 0,
      max: 10,
    });
    cachedTcsPercentage = validation.valid ? validation.value : DEFAULT_TCS_PERCENTAGE;
  } else if (doc.key === TCS_ENABLED_KEY) {
    const validation = validateTcsEnabled(doc.value);
    cachedTcsEnabled = validation.valid ? validation.value : DEFAULT_TCS_ENABLED;
  }
};

export const getGstPercentage = () => cachedPercentage;

export const getGstConfig = () => ({
  gstPercentage: cachedPercentage,
  gstModel: cachedModel,
  gstMode: cachedModel === GST_MODEL_EXCLUSIVE_V4 ? "exclusive" : "inclusive",
  pricingVersion: cachedModel === GST_MODEL_EXCLUSIVE_V4 ? 4 : 3,
  commissionGstPercentage: cachedCommissionGstPercentage,
  tcsPercentage: cachedTcsPercentage,
  tcsEnabled: cachedTcsEnabled,
});

export const getGstConfigVersion = () => cachedVersion;

export const getGstConfigState = () => ({
  key: GST_PERCENTAGE_KEY,
  gstPercentage: cachedPercentage,
  gstModel: cachedModel,
  gstMode: cachedModel === GST_MODEL_EXCLUSIVE_V4 ? "exclusive" : "inclusive",
  pricingVersion: cachedModel === GST_MODEL_EXCLUSIVE_V4 ? 4 : 3,
  commissionGstPercentage: cachedCommissionGstPercentage,
  tcsPercentage: cachedTcsPercentage,
  tcsEnabled: cachedTcsEnabled,
  version: cachedVersion,
  updatedAt: cachedUpdatedAt,
  updatedBy: cachedUpdatedBy,
  updatedByRole: cachedUpdatedByRole,
  loadedAt: lastLoadedAt ? new Date(lastLoadedAt) : null,
});

export const loadGstConfig = async ({ force = false } = {}) => {
  if (!canUseDb()) return getGstConfigState();
  if (!force && loadPromise) return loadPromise;

  loadPromise = (async () => {
    try {
      const docs = await GlobalSetting.find({
        key: {
          $in: [
            GST_PERCENTAGE_KEY,
            GST_MODEL_KEY,
            COMMISSION_GST_PERCENTAGE_KEY,
            TCS_PERCENTAGE_KEY,
            TCS_ENABLED_KEY,
          ],
        },
      }).lean();
      const byKey = new Map(docs.map((doc) => [doc.key, doc]));

      const percentageDoc = byKey.get(GST_PERCENTAGE_KEY);
      if (percentageDoc) applySettingDoc(percentageDoc);
      else cachedPercentage = DEFAULT_GST_PERCENTAGE;

      const modelDoc = byKey.get(GST_MODEL_KEY);
      if (modelDoc) applyDocFor(modelDoc);
      else cachedModel = DEFAULT_GST_MODEL;

      const commissionGstDoc = byKey.get(COMMISSION_GST_PERCENTAGE_KEY);
      if (commissionGstDoc) applyDocFor(commissionGstDoc);
      else cachedCommissionGstPercentage = DEFAULT_COMMISSION_GST_PERCENTAGE;

      const tcsDoc = byKey.get(TCS_PERCENTAGE_KEY);
      if (tcsDoc) applyDocFor(tcsDoc);
      else cachedTcsPercentage = DEFAULT_TCS_PERCENTAGE;

      const tcsEnabledDoc = byKey.get(TCS_ENABLED_KEY);
      if (tcsEnabledDoc) applyDocFor(tcsEnabledDoc);
      else cachedTcsEnabled = DEFAULT_TCS_ENABLED;

      cachedVersion += 1;
      lastLoadedAt = Date.now();
    } catch (error) {
      console.error("loadGstConfig Error:", error.message);
    } finally {
      loadPromise = null;
    }
    return getGstConfigState();
  })();

  return loadPromise;
};

export const initGstConfig = () => loadGstConfig({ force: true });

export const refreshGstConfigIfStale = async (ttlMs = 5000) => {
  if (!canUseDb()) return getGstConfigState();
  if (!lastLoadedAt || Date.now() - lastLoadedAt >= ttlMs) {
    return loadGstConfig({ force: true });
  }
  return getGstConfigState();
};

const writeSetting = async ({ key, value, actor, session = null }) => {
  const query = GlobalSetting.findOneAndUpdate(
    { key },
    {
      $set: {
        value,
        updatedBy: actor?.userId || null,
        updatedByRole: actor?.role || null,
        lastUpdatedAt: new Date(),
      },
    },
    { returnDocument: "after", upsert: true, session }
  );
  return query.lean();
};

/**
 * Persist one or more GST settings atomically. Only provided fields are
 * validated and written; omitted fields keep their current value.
 */
export const saveGstSettings = async (input = {}, actor = null) => {
  const body = input && typeof input === "object" ? input : {};
  const updates = {};

  if (body.gstPercentage !== undefined || body.percentage !== undefined) {
    const validation = validateGstPercentage(body.gstPercentage ?? body.percentage);
    if (!validation.valid) {
      const error = new Error(validation.errors.join("; "));
      error.statusCode = 400;
      error.code = "INVALID_GST_PERCENTAGE";
      error.details = { errors: validation.errors };
      throw error;
    }
    updates[GST_PERCENTAGE_KEY] = validation.value;
  }

  const modelInput = body.gstModel ?? body.gstMode ?? body.pricingModel;
  if (modelInput !== undefined) {
    const validation = validateGstModel(modelInput);
    if (!validation.valid) {
      const error = new Error(validation.errors.join("; "));
      error.statusCode = 400;
      error.code = "INVALID_GST_MODEL";
      error.details = { errors: validation.errors };
      throw error;
    }
    updates[GST_MODEL_KEY] = validation.value;
  }

  if (body.commissionGstPercentage !== undefined) {
    const validation = validatePercentage(body.commissionGstPercentage, {
      field: "commissionGstPercentage",
      min: 0,
      max: MAX_GST_PERCENTAGE,
    });
    if (!validation.valid) {
      const error = new Error(validation.errors.join("; "));
      error.statusCode = 400;
      error.code = "INVALID_COMMISSION_GST_PERCENTAGE";
      error.details = { errors: validation.errors };
      throw error;
    }
    updates[COMMISSION_GST_PERCENTAGE_KEY] = validation.value;
  }

  if (body.tcsPercentage !== undefined) {
    const validation = validatePercentage(body.tcsPercentage, {
      field: "tcsPercentage",
      min: 0,
      max: 10,
    });
    if (!validation.valid) {
      const error = new Error(validation.errors.join("; "));
      error.statusCode = 400;
      error.code = "INVALID_TCS_PERCENTAGE";
      error.details = { errors: validation.errors };
      throw error;
    }
    updates[TCS_PERCENTAGE_KEY] = validation.value;
  }

  if (body.tcsEnabled !== undefined) {
    const validation = validateTcsEnabled(body.tcsEnabled);
    if (!validation.valid) {
      const error = new Error(validation.errors.join("; "));
      error.statusCode = 400;
      error.code = "INVALID_TCS_ENABLED";
      error.details = { errors: validation.errors };
      throw error;
    }
    updates[TCS_ENABLED_KEY] = validation.value;
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) {
    const error = new Error(
      "Provide at least one of gstPercentage, gstModel, commissionGstPercentage, tcsPercentage, tcsEnabled"
    );
    error.statusCode = 400;
    throw error;
  }

  if (!canUseDb()) {
    const error = new Error("Database is not connected");
    error.statusCode = 503;
    throw error;
  }

  await Promise.all(
    keys.map((key) => writeSetting({ key, value: updates[key], actor }))
  );
  await loadGstConfig({ force: true });
  return getGstConfigState();
};

export const saveGstPercentage = async (input, actor = null) =>
  saveGstSettings({ gstPercentage: extractPercentage(input) }, actor);

export const resetGstPercentage = async (actor = null) =>
  resetGstConfig(actor);

export const resetGstConfig = async (actor = null) =>
  saveGstSettings(
    {
      gstPercentage: DEFAULT_GST_PERCENTAGE,
      gstModel: DEFAULT_GST_MODEL,
      commissionGstPercentage: DEFAULT_COMMISSION_GST_PERCENTAGE,
      tcsPercentage: DEFAULT_TCS_PERCENTAGE,
      tcsEnabled: DEFAULT_TCS_ENABLED,
    },
    actor
  );
