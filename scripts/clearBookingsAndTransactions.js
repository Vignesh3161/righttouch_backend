/**
 * Safe, targeted cleanup script for bookings, scheduled jobs, slot locks,
 * broadcasts, and financial/reward transactions.
 *
 * Preserves accounts, KYC, addresses, technician skills/locations/coverage,
 * districts/city zones/mappings, catalog items, and global/commission/policy settings.
 *
 * Usage:
 *   node scripts/clearBookingsAndTransactions.js --dry-run
 *   node scripts/clearBookingsAndTransactions.js --execute --confirm=CLEAR_BOOKINGS_AND_TRANSACTIONS --backup=/path/to/backup.archive.gz
 *   node scripts/clearBookingsAndTransactions.js --execute --confirm=CLEAR_BOOKINGS_AND_TRANSACTIONS --no-backup --clear-redis
 */

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { getRedisClient, closeRedisClient } from "../Utils/redisDedupe.js";

export const CONFIRM_TOKEN = "CLEAR_BOOKINGS_AND_TRANSACTIONS";

// Ordered child/outbox -> booking/slot -> financial ledger.
export const CLEAR_ORDER = [
  // Ephemeral outboxes & watermarks
  "notificationdeliveries",
  "notificationoutboxes",
  "dispatchoutboxes",
  "bookingoutboxes",
  "refundoutboxes",
  "payoutoutboxes",
  "workerwatermarks",
  // Scheduling, slot holds & dispatch offers
  "jobbroadcasts",
  "technicianbookingoffers",
  "servicecompletionchallenges",
  "slotholds",
  "technicianslots",
  "slotcapacities",
  "calllogs",
  // Bookings, carts & product quotes
  "servicebookings",
  "productbookings",
  "carts",
  "quotations",
  "productquoterequests",
  "quotationdeliveries",
  // Payments, refunds, ledgers, payouts & rewards
  "payments",
  "paymentattempts",
  "paymentevents",
  "receipts",
  "refunds",
  "creditnotes",
  "chargebacks",
  "customerrefundpayouts",
  "bookingpayoutblocks",
  "reserveholds",
  "reconciliationexceptions",
  "platformledgerentries",
  "wallettransactions",
  "withdrawalrequests",
  "customerrewardswallets",
  "rewardlots",
  "rewardredemptions",
  "rewardtransactions",
  // Disputes, ratings, strikes, notifications & legacy ephemeral
  "reports",
  "ratings",
  "strikerecords",
  "approvalrequests",
  "auditlogs",
  "notifications",
  "technicianlocationhistories",
  "technicianskillrequests",
  "otps",
  "tempusers",
];

// Explicit keep list for operator reporting; anything outside CLEAR_ORDER is never deleted.
export const KEEP_COLLECTIONS = new Set([
  "users",
  "technicianprofiles",
  "techniciankycs",
  "addresses",
  "addresscounters",
  "devicetokens",
  "notificationpreferences",
  "permissions",
  "permissionhistories",
  "refreshtokens",
  "authsessions",
  "categories",
  "services",
  "products",
  "operationalcities",
  "cityzones",
  "polygonversions",
  "serviceavailabilities",
  "zoneservicemappings",
  "techniciandistrictpermissions",
  "districtpermissionhistories",
  "technicianzonepermissionaudits",
  "globalsettings",
  "servicecommissionrules",
  "rewardpolicies",
  "penaltypolicies",
]);

const CLEAR_SET = new Set(CLEAR_ORDER);
const fmt = (n) => Number(n || 0).toLocaleString("en-IN");

/** Parse CLI arguments for dry-run, execution confirmation, backup, DB check, and Redis cleanup. */
export const parseArgs = (argv = []) => {
  const args = {
    dryRun: true,
    confirm: null,
    backup: null,
    noBackup: false,
    db: null,
    clearRedis: false,
    help: false,
  };

  for (const arg of argv) {
    if (arg === "--execute") args.dryRun = false;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--no-backup") args.noBackup = true;
    else if (arg === "--clear-redis") args.clearRedis = true;
    else if (arg.startsWith("--confirm=")) args.confirm = arg.slice("--confirm=".length);
    else if (arg.startsWith("--backup=")) args.backup = arg.slice("--backup=".length);
    else if (arg.startsWith("--db=")) args.db = arg.slice("--db=".length);
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return args;
};

const printHelp = () => {
  console.log(
    [
      "Usage:",
      "  node scripts/clearBookingsAndTransactions.js --dry-run",
      `  node scripts/clearBookingsAndTransactions.js --execute --confirm=${CONFIRM_TOKEN} --backup=/path/to/backup.archive.gz`,
      `  node scripts/clearBookingsAndTransactions.js --execute --confirm=${CONFIRM_TOKEN} --no-backup [--clear-redis]`,
      "",
      "Options:",
      "  --dry-run                  Preview counts without modifying data (default)",
      "  --execute                  Perform deletions and counter resets",
      `  --confirm=<TOKEN>          Must equal ${CONFIRM_TOKEN} when --execute is used`,
      "  --backup=<PATH>            Verify non-empty backup archive exists before deleting",
      "  --no-backup                Explicitly skip backup file check (dev/staging only)",
      "  --db=<NAME>                Abort unless connected database name matches <NAME>",
      "  --clear-redis              Also delete dedupe:jobnew:* keys from Redis",
      "  --help, -h                 Show this help text",
    ].join("\n")
  );
};

/** Delete only ephemeral job-broadcast dedupe keys in Redis (`dedupe:jobnew:*`). */
export const clearRedisDedupeKeys = async (client) => {
  if (!client) return { skipped: true, deletedKeys: 0 };

  let deletedKeys = 0;
  let batch = [];
  for await (const key of client.scanIterator({ MATCH: "dedupe:jobnew:*", COUNT: 100 })) {
    batch.push(key);
    if (batch.length >= 100) {
      deletedKeys += await client.del(batch);
      batch = [];
    }
  }
  if (batch.length > 0) {
    deletedKeys += await client.del(batch);
  }
  return { skipped: false, deletedKeys };
};

const validateExecutionGuards = ({ dryRun, confirm, backup, noBackup }) => {
  if (dryRun) return;
  if (confirm !== CONFIRM_TOKEN) {
    throw new Error(`Execution requires --confirm=${CONFIRM_TOKEN}`);
  }
  if (noBackup) return;
  if (!backup) {
    throw new Error("Execution requires --backup=/path/to/backup.archive.gz (or explicit --no-backup)");
  }
  if (!fs.existsSync(backup)) {
    throw new Error(`Backup not found: ${backup}`);
  }
  if (fs.statSync(backup).size <= 0) {
    throw new Error(`Backup is empty: ${backup}`);
  }
};

const resetRetainedCounters = async (db, existingSet) => {
  const resets = {
    technicianprofilesModified: 0,
    usersModified: 0,
    servicesModified: 0,
    productsModified: 0,
  };

  if (existingSet.has("technicianprofiles")) {
    const techRes = await db.collection("technicianprofiles").updateMany(
      {},
      {
        $set: {
          walletBalance: 0,
          availableBalancePaise: 0,
          inTransitPaise: 0,
          reserveBalancePaise: 0,
          lienPaise: 0,
          outstandingDuesPaise: 0,
          lifetimeEarnedPaise: 0,
          lifetimeWithdrawnPaise: 0,
          walletVersion: 0,
          payoutBlocked: false,
          payoutBlockedReason: null,
          rating: { avg: 0, count: 0 },
          totalJobsCompleted: 0,
          jobRejectCount: 0,
          strikeCount: 0,
          suspensionRecommended: false,
          dropoutStrikeCount: 0,
          lastDropoutAt: null,
          customerNoShowReportCount: 0,
          customerNoShowConfirmedCount: 0,
          reliabilityReviewRequired: false,
          dispatchLockUntil: null,
          lastMatchingAt: null,
          lastJobsChangeAt: null,
        },
      }
    );
    resets.technicianprofilesModified = techRes.modifiedCount || 0;
  }

  if (existingSet.has("users")) {
    const userRes = await db.collection("users").updateMany(
      {},
      {
        $set: {
          customerDuesPaise: 0,
          strikeCount: 0,
          bookingBlocked: false,
          bookingBlockedReason: null,
        },
      }
    );
    resets.usersModified = userRes.modifiedCount || 0;
  }

  for (const name of ["services", "products"]) {
    if (!existingSet.has(name)) continue;
    const res = await db.collection(name).updateMany(
      {},
      {
        $set: {
          "ratingSummary.averageRating": 0,
          "ratingSummary.totalRatings": 0,
        },
      }
    );
    resets[`${name}Modified`] = res.modifiedCount || 0;
  }

  return resets;
};

/**
 * Clear bookings, scheduled jobs, slot locks, broadcasts, and transaction records
 * from `db` while preserving accounts, coverage/geo, catalog, and settings.
 */
export const clearBookingsAndTransactions = async ({
  db,
  dryRun = true,
  clearRedis = false,
  redisClient = null,
  logger = console,
} = {}) => {
  if (!db) throw new Error("Database handle `db` is required");

  const collectionInfos = await db.listCollections().toArray();
  const existing = collectionInfos
    .filter((c) => c.type !== "view" && !c.name.startsWith("system."))
    .map((c) => c.name);
  const existingSet = new Set(existing);

  const toClear = CLEAR_ORDER.filter((name) => existingSet.has(name));
  const toKeep = existing.filter((name) => KEEP_COLLECTIONS.has(name)).sort();
  const unclassified = existing
    .filter((name) => !CLEAR_SET.has(name) && !KEEP_COLLECTIONS.has(name))
    .sort();

  const counts = {};
  let totalToDelete = 0;

  logger.log(`Database: ${db.databaseName}`);
  logger.log(`Mode: ${dryRun ? "DRY RUN" : "EXECUTE"}`);

  logger.log("\nKEEP (Preserved):");
  for (const name of toKeep) {
    const count = await db.collection(name).countDocuments({});
    counts[name] = count;
    logger.log(`  ${name.padEnd(34)} ${fmt(count)}`);
  }

  if (unclassified.length > 0) {
    logger.log("\nUNCLASSIFIED (Safely Preserved):");
    for (const name of unclassified) {
      const count = await db.collection(name).countDocuments({});
      counts[name] = count;
      logger.log(`  ${name.padEnd(34)} ${fmt(count)}`);
    }
  }

  logger.log("\nCLEAR (Bookings, Scheduled Jobs & Transactions):");
  for (const name of toClear) {
    const count = await db.collection(name).countDocuments({});
    counts[name] = count;
    totalToDelete += count;
    logger.log(`  ${name.padEnd(34)} ${fmt(count)}`);
  }
  logger.log(`  ${"TOTAL TO DELETE".padEnd(34)} ${fmt(totalToDelete)}`);

  if (dryRun) {
    logger.log("\nDry run complete. No writes were made.");
    return {
      dryRun: true,
      databaseName: db.databaseName,
      toClear,
      toKeep,
      unclassified,
      totalToDelete,
      deletedCounts: {},
      resets: null,
      redis: null,
    };
  }

  const deletedCounts = {};
  let totalDeleted = 0;
  logger.log("\nDELETING...");
  for (const name of toClear) {
    const res = await db.collection(name).deleteMany({});
    deletedCounts[name] = res.deletedCount || 0;
    totalDeleted += deletedCounts[name];
    logger.log(`  ${name.padEnd(34)} deleted ${fmt(deletedCounts[name])}`);
  }

  logger.log("\nRESETTING COUNTERS & RATINGS ON RETAINED COLLECTIONS...");
  const resets = await resetRetainedCounters(db, existingSet);
  logger.log(`  technicianprofiles reset: ${fmt(resets.technicianprofilesModified)}`);
  logger.log(`  users reset:              ${fmt(resets.usersModified)}`);
  logger.log(`  services ratings reset:   ${fmt(resets.servicesModified)}`);
  logger.log(`  products ratings reset:   ${fmt(resets.productsModified)}`);

  let remaining = 0;
  for (const name of toClear) {
    const count = await db.collection(name).countDocuments({});
    if (count > 0) {
      remaining += count;
      logger.log(`  ⚠️ ${name} still has ${fmt(count)} docs`);
    }
  }
  if (remaining !== 0) {
    throw new Error(`Cleanup incomplete: ${fmt(remaining)} documents remain in cleared collections`);
  }

  let redisResult = null;
  if (clearRedis) {
    const client = redisClient || (await getRedisClient().catch(() => null));
    redisResult = await clearRedisDedupeKeys(client);
    logger.log(
      redisResult.skipped
        ? "\nRedis: unavailable, skipped dedupe key cleanup."
        : `\nRedis: deleted ${fmt(redisResult.deletedKeys)} dedupe:jobnew:* key(s).`
    );
  }

  logger.log(`\nCleanup complete. Deleted ${fmt(totalDeleted)} document(s) across ${toClear.length} collection(s).`);
  return {
    dryRun: false,
    databaseName: db.databaseName,
    toClear,
    toKeep,
    unclassified,
    totalToDelete,
    totalDeleted,
    deletedCounts,
    resets,
    redis: redisResult,
  };
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGO_URI is not configured");

  validateExecutionGuards(args);

  await mongoose.connect(mongoUri, {
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 10000,
  });

  const db = mongoose.connection.db;
  if (args.db && db.databaseName !== args.db) {
    throw new Error(`Connected to "${db.databaseName}", expected "${args.db}"`);
  }

  if (!args.dryRun && args.backup) {
    const size = fs.statSync(args.backup).size;
    console.log(`Verified backup: ${args.backup} (${fmt(size)} bytes)`);
  }

  await clearBookingsAndTransactions({
    db,
    dryRun: args.dryRun,
    clearRedis: args.clearRedis,
  });
};

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main()
    .catch((err) => {
      console.error(`\nERROR: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeRedisClient().catch(() => {});
      await mongoose.disconnect().catch(() => {});
    });
}
