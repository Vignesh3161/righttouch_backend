/**
 * Idempotent Migration Script: Complaint, Refund & Payout v2
 *
 * Safe defaults for all new fields:
 *   1. TechnicianProfile: copies legacy `reservedBalancePaise` -> `inTransitPaise`,
 *      initializes `lienPaise: 0` & `strikeCount: 0` where missing.
 *   2. User: initializes `customerDuesPaise: 0`, `strikeCount: 0`.
 *   3. Refund & CustomerRefundPayout: renames rail `razorpayx_payout` -> `manual_bank`.
 *   4. Report: backfills `refundAmountPaise`, `penaltyAmountPaise` (x100 from INR),
 *      `reporterType: "customer"`, `reporterId: customerId`, `againstType`, `againstId`,
 *      `subStatus: "none"`, `lienPaise: 0`.
 *
 * Usage: node scripts/migrateComplaintRefundPayoutV2.js
 */
import "dotenv/config";
import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import User from "../Schemas/User.js";
import Refund from "../Schemas/Refund.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import Report from "../Schemas/Report.js";

export const runMigration = async () => {
  // 1. TechnicianProfile: copy reservedBalancePaise -> inTransitPaise & initialize lienPaise
  const techRes = await TechnicianProfile.updateMany(
    {
      $or: [
        { inTransitPaise: { $exists: false } },
        { lienPaise: { $exists: false } },
        { strikeCount: { $exists: false } },
      ],
    },
    [
      {
        $set: {
          inTransitPaise: {
            $ifNull: ["$inTransitPaise", { $ifNull: ["$reservedBalancePaise", 0] }],
          },
          lienPaise: { $ifNull: ["$lienPaise", 0] },
          strikeCount: { $ifNull: ["$strikeCount", 0] },
          suspensionRecommended: { $ifNull: ["$suspensionRecommended", false] },
        },
      },
    ], { updatePipeline: true }
  );

  // 2. User: customerDuesPaise & strikeCount defaults
  const userRes = await User.updateMany(
    {
      $or: [
        { customerDuesPaise: { $exists: false } },
        { strikeCount: { $exists: false } },
      ],
    },
    [
      {
        $set: {
          customerDuesPaise: { $ifNull: ["$customerDuesPaise", 0] },
          strikeCount: { $ifNull: ["$strikeCount", 0] },
          bookingBlocked: { $ifNull: ["$bookingBlocked", false] },
        },
      },
    ], { updatePipeline: true }
  );

  // 3. Refund & CustomerRefundPayout: rename razorpayx_payout -> manual_bank
  const refundRailRes = await Refund.updateMany(
    { rail: "razorpayx_payout" },
    { $set: { rail: "manual_bank" } }
  );
  const payoutRailRes = await CustomerRefundPayout.updateMany(
    { rail: "razorpayx_payout" },
    { $set: { rail: "manual_bank" } }
  );

  // 4. Report: standardize paise & reporter-agnostic fields
  const reportRes = await Report.updateMany(
    {
      $or: [
        { reporterType: { $exists: false } },
        { refundAmountPaise: { $exists: false } },
        { penaltyAmountPaise: { $exists: false } },
        { lienPaise: { $exists: false } },
      ],
    },
    [
      {
        $set: {
          reporterType: { $ifNull: ["$reporterType", "customer"] },
          reporterId: { $ifNull: ["$reporterId", "$customerId"] },
          againstType: { $ifNull: ["$againstType", "technician"] },
          againstId: { $ifNull: ["$againstId", "$technicianId"] },
          subStatus: { $ifNull: ["$subStatus", "none"] },
          lienPaise: { $ifNull: ["$lienPaise", 0] },
          refundAmountPaise: {
            $ifNull: [
              "$refundAmountPaise",
              { $round: [{ $multiply: [{ $ifNull: ["$refundAmount", 0] }, 100] }, 0] },
            ],
          },
          penaltyAmountPaise: {
            $ifNull: [
              "$penaltyAmountPaise",
              { $round: [{ $multiply: [{ $ifNull: ["$penaltyAmount", 0] }, 100] }, 0] },
            ],
          },
        },
      },
    ], { updatePipeline: true }
  );

  return {
    techniciansModified: techRes.modifiedCount || 0,
    usersModified: userRes.modifiedCount || 0,
    refundRailModified: refundRailRes.modifiedCount || 0,
    customerPayoutRailModified: payoutRailRes.modifiedCount || 0,
    reportsModified: reportRes.modifiedCount || 0,
  };
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error("Missing MONGO_URI");
    process.exit(1);
  }
  await mongoose.connect(uri);
  const summary = await runMigration();
  console.log("Migration completed:", JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
}
