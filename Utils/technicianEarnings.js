import mongoose from "mongoose";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";

/**
 * P17 #12: ledger rows store money in `amountPaise`; `amount` (rupees) is
 * null on new rows. Sum paise, falling back to rupees*100 for legacy rows.
 */
const PAISE = { $ifNull: ["$amountPaise", { $round: [{ $multiply: [{ $ifNull: ["$amount", 0] }, 100] }, 0] }] };
const creditFrom = (source) => ({
  $cond: [{ $and: [{ $eq: ["$type", "credit"] }, { $eq: ["$source", source] }] }, PAISE, 0],
});

export const getTechnicianEarningsSummary = async (technicianId) => {
  const techId = new mongoose.Types.ObjectId(String(technicianId));
  const [ledger, jobsCompleted] = await Promise.all([
    WalletTransaction.aggregate([
      { $match: { technicianId: techId } },
      {
        $group: {
          _id: null,
          jobPaise: { $sum: creditFrom("job") },
          tipsPaise: { $sum: creditFrom("tip") },
          bonusesPaise: { $sum: creditFrom("bonus") },
          penaltiesPaise: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "debit"] }, { $eq: ["$source", "penalty"] }] }, PAISE, 0] } },
          // Penalties given back (credit with source "penalty").
          penaltyReversalsPaise: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "credit"] }, { $eq: ["$source", "penalty"] }] }, PAISE, 0] } },
          withdrawnPaise: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "debit"] }, { $eq: ["$source", "withdraw"] }] }, PAISE, 0] } },
        },
      },
    ]),
    ServiceBooking.countDocuments({ technicianId: techId, status: "completed" }),
  ]);
  const l = ledger[0] || {};
  const jobPaise = l.jobPaise || 0;
  const tipsPaise = l.tipsPaise || 0;
  const bonusesPaise = l.bonusesPaise || 0;
  return {
    totalEarningsPaise: jobPaise + tipsPaise + bonusesPaise,
    jobPaise,
    tipsPaise,
    bonusesPaise,
    penaltiesPaise: l.penaltiesPaise || 0,
    penaltyReversalsPaise: l.penaltyReversalsPaise || 0,
    netPenaltiesPaise: Math.max(0, (l.penaltiesPaise || 0) - (l.penaltyReversalsPaise || 0)),
    withdrawnPaise: l.withdrawnPaise || 0,
    jobsCompleted,
  };
};
