import mongoose from "mongoose";
import GlobalSetting from "../Schemas/GlobalSetting.js";

/**
 * 🧾 GLOBAL GST CONFIG — single source of truth for the platform GST rate.
 *
 * Key: "pricing.gstPercentage" (number, 0–28, max 2 decimals).
 * Default: 0 until the Owner explicitly sets a rate.
 *
 * The rate is INCLUSIVE: the service price the owner enters is the
 * customer-facing total, and GST is extracted out of it. The rate is read
 * once per checkout and snapshotted onto the booking; it is never
 * recomputed at payment/settlement time.
 *
 * Mirrors the versioned in-memory cache pattern used by Utils/slotConfig.js.
 */

export const GST_PERCENTAGE_KEY = "pricing.gstPercentage";
export const DEFAULT_GST_PERCENTAGE = 0;
export const MIN_GST_PERCENTAGE = 0;
export const MAX_GST_PERCENTAGE = 28;

let cachedPercentage = DEFAULT_GST_PERCENTAGE;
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

const applySettingDoc = (doc) => {
  const validation = validateGstPercentage(doc?.value);
  cachedPercentage = validation.valid ? validation.value : DEFAULT_GST_PERCENTAGE;
  cachedVersion += 1;
  cachedUpdatedAt = doc?.lastUpdatedAt || doc?.updatedAt || null;
  cachedUpdatedBy = doc?.updatedBy || null;
  cachedUpdatedByRole = doc?.updatedByRole || null;
};

export const getGstPercentage = () => cachedPercentage;

export const getGstConfigVersion = () => cachedVersion;

export const getGstConfigState = () => ({
  key: GST_PERCENTAGE_KEY,
  gstPercentage: cachedPercentage,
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
      const doc = await GlobalSetting.findOne({ key: GST_PERCENTAGE_KEY }).lean();
      if (doc) applySettingDoc(doc);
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

export const refreshGstConfigIfStale = async (ttlMs = 60000) => {
  if (!canUseDb()) return getGstConfigState();
  if (!lastLoadedAt || Date.now() - lastLoadedAt >= ttlMs) {
    return loadGstConfig({ force: true });
  }
  return getGstConfigState();
};

export const saveGstPercentage = async (input, actor = null) => {
  const validation = validateGstPercentage(input);
  if (!validation.valid) {
    const error = new Error(validation.errors.join("; "));
    error.statusCode = 400;
    error.code = "INVALID_GST_PERCENTAGE";
    error.details = { errors: validation.errors };
    throw error;
  }

  if (!canUseDb()) {
    const error = new Error("Database is not connected");
    error.statusCode = 503;
    throw error;
  }

  const doc = await GlobalSetting.findOneAndUpdate(
    { key: GST_PERCENTAGE_KEY },
    {
      $set: {
        value: validation.value,
        updatedBy: actor?.userId || null,
        updatedByRole: actor?.role || null,
        lastUpdatedAt: new Date(),
      },
    },
    { new: true, upsert: true }
  ).lean();

  applySettingDoc(doc);
  lastLoadedAt = Date.now();
  return getGstConfigState();
};

export const resetGstPercentage = async (actor = null) =>
  saveGstPercentage({ gstPercentage: DEFAULT_GST_PERCENTAGE }, actor);
