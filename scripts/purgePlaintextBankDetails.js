/**
 * purgePlaintextBankDetails.js — Remove legacy plaintext bank data from
 * TechnicianProfile. Banking details now live ONLY in the encrypted
 * TechnicianKyc record; any account number / IFSC / UPI / holder name left on
 * the profile is stale plaintext and should be removed.
 *
 * Usage (run on the server/host that can reach MONGO_URI):
 *   node scripts/purgePlaintextBankDetails.js            # dry-run
 *   node scripts/purgePlaintextBankDetails.js --apply    # purge
 *   node scripts/purgePlaintextBankDetails.js --apply --force
 *
 * Safety: by default a profile is only purged when the matching TechnicianKyc
 * record still holds an encrypted account number. Use --force to purge even
 * when no encrypted KYC copy exists (data-loss risk: review the dry-run first).
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";

const APPLY = process.argv.includes("--apply");
const FORCE = process.argv.includes("--force");

const PLAINTEXT_FIELDS = [
  "accountNumber",
  "ifscCode",
  "accountName",
  "upiId",
  "bankName",
  "branchName",
];

const hasValue = (value) => value !== null && value !== undefined && String(value).trim() !== "";

const run = async () => {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set (check .env on the server).");
    process.exit(1);
  }

  console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN"}${FORCE ? " (force)" : ""}`);

  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  console.log("Connected to database.");

  const profiles = await TechnicianProfile.find({
    $or: PLAINTEXT_FIELDS.map((field) => ({
      [`bankDetails.${field}`]: { $exists: true, $nin: [null, ""] },
    })),
  })
    .select("_id bankDetails")
    .lean();

  console.log(`Found ${profiles.length} profile(s) with plaintext bank fields.`);

  let purged = 0;
  let skipped = 0;

  for (const profile of profiles) {
    const present = PLAINTEXT_FIELDS.filter((field) => hasValue(profile.bankDetails?.[field]));
    if (present.length === 0) continue;

    const kyc = await TechnicianKyc.findOne({ technicianId: profile._id })
      .select("bankDetails")
      .lean();
    const hasEncryptedBank = Boolean(kyc?.bankDetails?.accountNumber);

    if (!hasEncryptedBank && !FORCE) {
      console.log(
        `  ! ${profile._id}: no encrypted KYC bank record -> SKIP (use --force to purge anyway)`
      );
      skipped += 1;
      continue;
    }

    console.log(`  - ${profile._id}: unset ${present.join(", ")}`);

    if (APPLY) {
      const unset = {};
      for (const field of PLAINTEXT_FIELDS) {
        unset[`bankDetails.${field}`] = "";
      }
      await TechnicianProfile.updateOne({ _id: profile._id }, { $unset: unset });
      purged += 1;
    }
  }

  console.log(
    APPLY
      ? `Done. Purged ${purged} profile(s), skipped ${skipped}.`
      : `Dry-run complete. ${skipped} profile(s) would be skipped. Re-run with --apply to purge.`
  );

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("ERROR:", err.message);
  try {
    await mongoose.disconnect();
  } catch (_) {
    // ignore
  }
  process.exit(1);
});
