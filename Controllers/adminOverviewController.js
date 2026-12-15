import Report from "../Schemas/Report.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import Refund from "../Schemas/Refund.js";
import TechnicianSkillRequest from "../Schemas/TechnicianSkillRequest.js";
import Rating from "../Schemas/Rating.js";
import { ok, fail } from "../Utils/apiResponse.js";
import {
  buildTechnicianDistrictFilter,
  resolveScopedDistrictIds,
} from "../Utils/districtScope.js";
import { buildComplaintDistrictScopeFilter } from "../Utils/complaintDistrictScope.js";
import { buildRefundDistrictScopeFilter } from "../Utils/refundScope.js";

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_RANGES = new Set(["today", "7d", "30d"]);

/**
 * Pure date-window resolver for `?range=today|7d|30d` in IST (UTC+05:30).
 * Returns `{ range, start, end, startOfToday }`. Throws 400 on unknown range.
 */
export const getOverviewRangeBounds = (rawRange = "today", now = new Date()) => {
  const normalized =
    rawRange === undefined || rawRange === null || String(rawRange).trim() === ""
      ? "today"
      : String(rawRange).trim().toLowerCase();

  if (!ALLOWED_RANGES.has(normalized)) {
    const err = new Error("Invalid range; expected today, 7d, or 30d");
    err.statusCode = 400;
    err.code = "INVALID_RANGE";
    throw err;
  }

  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const startOfTodayMs =
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) -
    IST_OFFSET_MS;
  const startOfToday = new Date(startOfTodayMs);

  const daysBack = normalized === "30d" ? 29 : normalized === "7d" ? 6 : 0;
  const start = new Date(startOfTodayMs - daysBack * DAY_MS);

  return {
    range: normalized,
    start,
    end: now,
    startOfToday,
  };
};

// Matches Controllers/cancellationController.js:284-290
const PENDING_CANCELLATION_FEE_CONDITION = {
  $and: [
    { $gt: [{ $ifNull: ["$cancellationFeePaise", 0] }, 0] },
    { $ne: [{ $ifNull: ["$cancellationFeeStatus", "not_collected"] }, "collected"] },
    { $ne: [{ $ifNull: ["$cancellationFeeStatus", "not_collected"] }, "waived"] },
  ],
};

// Matches Controllers/financeController.js:79-85
const bookingPaiseExpr = (field) => ({
  $max: [
    { $ifNull: [`$financialSnapshot.${field}Paise`, 0] },
    { $ifNull: [`$${field}Paise`, 0] },
    { $multiply: [{ $ifNull: [`$${field}`, 0] }, 100] },
  ],
});

export const getAdminOverview = async (req, res) => {
  try {
    const now = new Date();
    const { range, start: rangeStart, end: rangeEnd, startOfToday } = getOverviewRangeBounds(
      req.query?.range,
      now
    );

    const scopedDistrictIds = resolveScopedDistrictIds(req);
    const bookingScope = scopedDistrictIds ? { districtId: { $in: scopedDistrictIds } } : {};

    const [complaintScope, refundScope, techFilter, scopedRatingBookingIds] = await Promise.all([
      buildComplaintDistrictScopeFilter(scopedDistrictIds),
      buildRefundDistrictScopeFilter(req),
      scopedDistrictIds ? buildTechnicianDistrictFilter(scopedDistrictIds) : Promise.resolve(null),
      scopedDistrictIds
        ? ServiceBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id")
        : Promise.resolve(null),
    ]);

    const scopedTechIds = scopedDistrictIds
      ? techFilter
        ? await TechnicianProfile.find(techFilter).distinct("_id")
        : []
      : null;

    const techIdScope = scopedTechIds ? { technicianId: { $in: scopedTechIds } } : {};

    const [
      // 1. Matches Services/complaintService.js:731-732 & 748 (status="open")
      openComplaints,
      // 2. Matches Services/complaintService.js:744-746 (overdue=true)
      overdueComplaints,
      // 3. Matches Services/complaintService.js:751-755 (assignedAdminId="unassigned") on active complaints
      unassignedComplaints,
      // 4. Matches Controllers/serviceBookController.js:4264-4268 (assignment="unassigned") & 4369-4387
      bookingsWaitingForTechnician,
      // 5. Matches Controllers/serviceBookController.js:4283-4291 (hasNoShow=true) & expired jobs today
      failedOrNoShowToday,
      // 6. Matches Controllers/technicianKycController.js:554 & AdminManagement.js:1255 (kycFilter="pending")
      pendingKyc,
      // 7. Matches TechnicianPayouts.js:102 (status="requested,pending") & Controllers/adminWalletController.js:580-594
      pendingWithdrawals,
      // 8. Matches AdminPayments.js / refundUtils.js:98-102 (getRefundBucket "awaiting")
      refundsToApprove,
      // 9. Matches Services/skillRequestService.js:184 (status="pending")
      pendingSkillRequests,
      // 10. Matches Controllers/technicianKycController.js:1156 ("pendingBankChange.status": "pending")
      pendingBankChanges,
      // 11. Matches Controllers/cancellationController.js:284-339 (needsAction=true)
      cancellationsNeedingAction,
      // 12. Health bookings & revenue (matches Controllers/financeController.js:79-98)
      healthBookingsAgg,
      // 13. Health ratings
      healthRatingsAgg,
    ] = await Promise.all([
      Report.countDocuments({
        status: "open",
        ...(complaintScope || {}),
      }),
      Report.countDocuments({
        status: { $in: ["open", "under_review"] },
        slaDeadline: { $lte: now },
        ...(complaintScope || {}),
      }),
      Report.countDocuments({
        status: { $in: ["open", "under_review"] },
        ...(complaintScope || {}),
        $and: [
          { $or: [{ assignedAdminId: null }, { assignedAdminId: { $exists: false } }] },
        ],
      }),
      ServiceBooking.countDocuments({
        isArchived: { $ne: true },
        technicianId: null,
        status: { $in: ["pending", "broadcasted"] },
        ...bookingScope,
      }),
      ServiceBooking.countDocuments({
        isArchived: { $ne: true },
        updatedAt: { $gte: startOfToday },
        ...bookingScope,
        $or: [
          { status: "expired" },
          { noShowAt: { $ne: null } },
          { customerNoShowStatus: { $exists: true, $nin: [null, "none"] } },
        ],
      }),
      TechnicianKyc.countDocuments({
        verificationStatus: "pending",
        kycVerified: { $ne: true },
        ...techIdScope,
      }),
      WithdrawalRequest.countDocuments({
        status: { $in: ["requested", "pending"] },
        ...techIdScope,
      }),
      Refund.countDocuments({
        $or: [{ awaitingApproval: true }, { status: "verified" }],
        ...(refundScope || {}),
      }),
      TechnicianSkillRequest.countDocuments({
        status: "pending",
        ...techIdScope,
      }),
      TechnicianKyc.countDocuments({
        "pendingBankChange.status": "pending",
        ...techIdScope,
      }),
      ServiceBooking.countDocuments({
        status: { $in: ["cancelled", "canceled"] },
        ...bookingScope,
        $or: [
          PENDING_CANCELLATION_FEE_CONDITION,
          {
            cancellationRefundStatus: {
              $in: [
                "manual_refund_required",
                "manual_review",
                "failed",
                "unretryable",
                "unrefundable_source",
              ],
            },
          },
        ],
      }),
      ServiceBooking.aggregate([
        {
          $match: {
            isArchived: { $ne: true },
            createdAt: { $gte: rangeStart, $lte: rangeEnd },
            ...bookingScope,
          },
        },
        {
          $group: {
            _id: null,
            bookings: { $sum: 1 },
            completed: {
              $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
            },
            cancelled: {
              $sum: {
                $cond: [{ $in: ["$status", ["cancelled", "canceled"]] }, 1, 0],
              },
            },
            revenuePaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$paymentStatus", "paid"] },
                      { $not: [{ $in: ["$status", ["cancelled", "canceled", "expired"]] }] },
                    ],
                  },
                  bookingPaiseExpr("totalAmount"),
                  0,
                ],
              },
            },
          },
        },
      ]),
      Rating.aggregate([
        {
          $match: {
            createdAt: { $gte: rangeStart, $lte: rangeEnd },
            ...(scopedRatingBookingIds ? { bookingId: { $in: scopedRatingBookingIds } } : {}),
          },
        },
        {
          $group: {
            _id: null,
            averageRating: { $avg: "$rates" },
            ratingCount: { $sum: 1 },
          },
        },
      ]),
    ]);

    const hb = healthBookingsAgg[0] || {
      bookings: 0,
      completed: 0,
      cancelled: 0,
      revenuePaise: 0,
    };
    const hr = healthRatingsAgg[0] || { averageRating: 0, ratingCount: 0 };

    const bookings = hb.bookings || 0;
    const completed = hb.completed || 0;
    const cancelled = hb.cancelled || 0;
    const completionRate =
      bookings > 0 ? Math.round((completed / bookings) * 1000) / 10 : 0;
    const cancellationRate =
      bookings > 0 ? Math.round((cancelled / bookings) * 1000) / 10 : 0;
    const averageRating = hr.ratingCount > 0 ? Math.round(hr.averageRating * 100) / 100 : 0;

    return ok(res, 200, "Admin overview", {
      range,
      attention: {
        openComplaints,
        overdueComplaints,
        unassignedComplaints,
        bookingsWaitingForTechnician,
        failedOrNoShowToday,
        pendingKyc,
        pendingWithdrawals,
        refundsToApprove,
        pendingSkillRequests,
        pendingBankChanges,
        cancellationsNeedingAction,
      },
      health: {
        bookings,
        completed,
        completionRate,
        cancelled,
        cancellationRate,
        averageRating,
        ratingCount: hr.ratingCount || 0,
        revenuePaise: Math.round(hb.revenuePaise || 0),
      },
    });
  } catch (err) {
    return fail(res, err.statusCode || 500, err.message || "Failed to load admin overview", {
      code: err.code,
    });
  }
};
