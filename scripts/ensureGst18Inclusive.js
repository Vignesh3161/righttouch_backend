import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import {
  getGstConfig,
  GST_MODEL_INCLUSIVE_V3,
  loadGstConfig,
  saveGstSettings,
} from "../Utils/gstConfig.js";

const applyChanges = process.argv.includes("--apply");
const force18 = process.argv.includes("--force-18");

async function run() {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set in environment.");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);
  await loadGstConfig({ force: true });
  const before = getGstConfig();
  console.log("Current Global GST Config:", {
    gstModel: before.gstModel,
    gstPercentage: before.gstPercentage,
    commissionGstPercentage: before.commissionGstPercentage,
    tcsPercentage: before.tcsPercentage,
    tcsEnabled: before.tcsEnabled,
  });

  const targetModel = GST_MODEL_INCLUSIVE_V3;
  const shouldSet18 = force18 || Number(before.gstPercentage || 0) === 0;
  const targetPct = shouldSet18 ? 18 : before.gstPercentage;

  if (before.gstModel === targetModel && Number(before.gstPercentage) === Number(targetPct)) {
    console.log("GST config already matches target (inclusive_v3 @ 18%). No update required.");
    process.exit(0);
  }

  console.log(`Target Global GST Config: { gstModel: "${targetModel}", gstPercentage: ${targetPct} }`);
  if (!applyChanges) {
    console.log("Dry run complete. Re-run with --apply to save this configuration to MongoDB.");
    process.exit(0);
  }

  const updated = await saveGstSettings({
    gstModel: targetModel,
    gstPercentage: targetPct,
  });
  console.log("Saved Global GST Config:", {
    gstModel: updated.gstModel,
    gstPercentage: updated.gstPercentage,
  });
  process.exit(0);
}

run().catch((err) => {
  console.error("ensureGst18Inclusive failed:", err);
  process.exit(1);
});
