/**
 * createOwner.js — Provision Owner accounts directly in the backend database.
 *
 * Usage (run on the server/host that can reach MONGO_URI):
 *   node scripts/createOwner.js                # dry-run: show what would change
 *   node scripts/createOwner.js --apply        # create / update the owners
 *   node scripts/createOwner.js --apply --password 'Pass@123'
 *   node scripts/createOwner.js --apply 9083497963
 *
 * Passing one or more mobile numbers restricts the run to those identifiers.
 *
 * Defaults provision:
 *   9083497963  -> Owner / Pass@123
 *   9047659480  -> Owner / Pass@123
 *
 * Behaviour is idempotent:
 *   - missing mobile  -> creates an Active Owner with a bcrypt-hashed password
 *   - existing Owner  -> updates password hash + ensures Active
 *   - existing other role -> refuses unless --force (then promotes to Owner)
 */

import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
dotenv.config();

import User from "../Schemas/User.js";

const APPLY = process.argv.includes("--apply");
const FORCE = process.argv.includes("--force");

const argValue = (flag) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
};

const PASSWORD = argValue("--password") || process.env.OWNER_PASSWORD || "Pass@123";

const ALL_TARGETS = [
  { identifier: "9083497963", fname: "Owner" },
  { identifier: "9047659480", fname: "Owner" },
];

// Optional positional mobile numbers filter the targets, e.g.
// `node scripts/createOwner.js --apply 9083497963`.
const requestedMobiles = process.argv
  .slice(2)
  .filter((arg) => /^\d{10}$/.test(arg));

const TARGETS = requestedMobiles.length
  ? ALL_TARGETS.filter((t) => requestedMobiles.includes(t.identifier))
  : ALL_TARGETS;

if (!TARGETS.length) {
  console.error(
    `No matching target for ${requestedMobiles.join(", ")}. Known: ${ALL_TARGETS.map(
      (t) => t.identifier
    ).join(", ")}`
  );
  process.exit(1);
}

const bcryptHash = (plain) => bcrypt.hash(plain, 10);

const run = async () => {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set (check .env on the server).");
    process.exit(1);
  }

  console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN"}${FORCE ? " (force promote)" : ""}`);
  console.log(`Targets: ${TARGETS.map((t) => t.identifier).join(", ")}`);

  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  console.log("Connected to database.");

  const passwordHash = await bcryptHash(PASSWORD);

  for (const target of TARGETS) {
    const mobile = String(target.identifier).trim();
    const existing = await User.findOne({ mobileNumber: mobile })
      .select("+password role status profileComplete")
      .lean();

    if (!existing) {
      console.log(`  + ${mobile}: not present -> will CREATE Owner`);
      if (APPLY) {
        await User.create({
          role: "Owner",
          mobileNumber: mobile,
          password: passwordHash,
          fname: target.fname,
          status: "Active",
          profileComplete: true,
          tokenVersion: 0,
        });
        console.log(`    created Owner ${mobile}`);
      }
      continue;
    }

    if (existing.role !== "Owner") {
      if (!FORCE) {
        console.log(`  ! ${mobile}: exists as role=${existing.role} -> SKIP (use --force to promote)`);
        continue;
      }
      console.log(`  ~ ${mobile}: exists as role=${existing.role} -> will PROMOTE to Owner`);
      if (APPLY) {
        await User.updateOne(
          { _id: existing._id },
          { $set: { role: "Owner", password: passwordHash, status: "Active", profileComplete: true } }
        );
        console.log(`    promoted ${mobile} to Owner`);
      }
      continue;
    }

    console.log(`  ~ ${mobile}: Owner exists (status=${existing.status}) -> will UPDATE password/status`);
    if (APPLY) {
      await User.updateOne(
        { _id: existing._id },
        {
          $set: {
            password: passwordHash,
            status: "Active",
            profileComplete: true,
          },
          $inc: { tokenVersion: 1 }, // revoke any previously issued tokens
        }
      );
      console.log(`    updated Owner ${mobile}`);
    }
  }

  await mongoose.disconnect();
  console.log("Done.");
};

run().catch(async (err) => {
  console.error("ERROR:", err.message);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
