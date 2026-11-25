/**
 * Safe, idempotent migration script for the Scheduled Job Pool.
 *
 * Rules:
 *  - Only unassigned, pending/broadcasted scheduled bookings with future scheduledAt
 *    are eligible for migration into the pool.
 *  - Already assigned, in-progress, completed, or cancelled bookings are NEVER touched.
 *  - Supports `--dry-run` mode (default if flag passed, or defaults to reporting).
 *  - Never deletes booking history.
 *
 * Usage:
 *   node scripts/backfillScheduledJobPool.js --dry-run
 *   node scripts/backfillScheduledJobPool.js --execute
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import ServiceBooking from "../Schemas/ServiceBooking.js";
import { buildScheduledPoolState, getScheduledPoolConfig } from "../Utils/scheduledPoolConfig.js";

const isDryRun = !process.argv.includes("--execute");

async function run() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("❌ MONGO_URI is not set in environment.");
    process.exit(1);
  }

  console.log(`🚀 Connecting to MongoDB... (Mode: ${isDryRun ? "DRY-RUN (No writes)" : "EXECUTE (Live updates)"})`);
  await mongoose.connect(mongoUri);

  const now = new Date();
  const poolConfig = await getScheduledPoolConfig();

  // Find candidate bookings
  const filter = {
    bookingType: "schedule",
    status: { $in: ["pending", "broadcasted"] },
    technicianId: null,
    scheduledAt: { $gt: now },
    $or: [
      { "scheduledPool.enabled": { $ne: true } },
      { scheduledPool: { $exists: false } },
    ],
  };

  const candidates = await ServiceBooking.find(filter)
    .select("_id scheduledAt autoCancelAt status scheduledPool")
    .lean();

  console.log(`📊 Scanned candidates for Scheduled Job Pool migration: ${candidates.length}`);

  let updatedCount = 0;
  let skippedCount = 0;

  for (const booking of candidates) {
    const poolState = buildScheduledPoolState({
      enabled: true,
      scheduledAt: booking.scheduledAt,
      escalationLeadMinutes: poolConfig.escalationLeadMinutes,
      now,
    });

    if (isDryRun) {
      console.log(`[DRY-RUN] Would migrate booking ${booking._id}: scheduledAt=${booking.scheduledAt.toISOString()} -> poolState=${JSON.stringify(poolState)}`);
      updatedCount++;
    } else {
      const result = await ServiceBooking.updateOne(
        {
          _id: booking._id,
          technicianId: null,
          status: { $in: ["pending", "broadcasted"] },
          $or: [
            { "scheduledPool.enabled": { $ne: true } },
            { scheduledPool: { $exists: false } },
          ],
        },
        {
          $set: {
            scheduledPool: poolState,
            autoCancelAt: null,
            broadcastStartedAt: null,
            customerStatusLabel: "Awaiting scheduled job pool claim",
          },
          $inc: { version: 1 },
        }
      );

      if (result.modifiedCount > 0) {
        updatedCount++;
      } else {
        skippedCount++;
      }
    }
  }

  console.log("\n================ MIGRATION SUMMARY ================");
  console.log(`Mode:            ${isDryRun ? "DRY-RUN" : "EXECUTE"}`);
  console.log(`Total Scanned:   ${candidates.length}`);
  console.log(`Total Migrated:  ${updatedCount}`);
  console.log(`Total Skipped:   ${skippedCount}`);
  console.log("===================================================\n");

  await mongoose.disconnect();
  console.log("✅ Finished.");
}

run().catch((err) => {
  console.error("❌ Migration error:", err);
  process.exit(1);
});
