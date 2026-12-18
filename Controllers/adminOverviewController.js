import Report from "../Schemas/Report.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import Refund from "../Schemas/Refund.js";
import TechnicianSkillRequest from "../Schemas/TechnicianSkillRequest.js";
import Rating from "../Schemas/Rating.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import { ok, fail } from "../Utils/apiResponse.js";
import { hasScreenPermission } from "../Utils/adminAccessCatalog.js";
import {
  buildTechnicianDistrictFilter,
  resolveScopedDistrictIds,
} from "../Utils/districtScope.js";
import { buildComplaintDistrictScopeFilter } from "../Utils/complaintDistrictScope.js";
import { buildRefundDistrictScopeFilter } from "../Utils/refundScope.js";

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_RANGES = new Set(["today", "7d", "30d"]);
const ALLOWED_INSIGHTS_RANGES = new Set(["7d", "30d", "90d"]);

const resolveIstStartOfTodayMs = (now = new Date()) => {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  return (
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) -
    IST_OFFSET_MS
  );
};

/**
 * Pure date-window resolver for `?range=7d|30d|90d` in IST (UTC+05:30).
 * Returns `{ range, start, end }`. Throws 400 on unknown range.
 */
export const getInsightsRangeBounds = (rawRange = "7d", now = new Date()) => {
  const normalized =
    rawRange === undefined || rawRange === null || String(rawRange).trim() === ""
      ? "7d"
      : String(rawRange).trim().toLowerCase();

  if (!ALLOWED_INSIGHTS_RANGES.has(normalized)) {
    const err = new Error("Invalid range; expected 7d, 30d, or 90d");
    err.statusCode = 400;
    err.code = "INVALID_RANGE";
    throw err;
  }

  const startOfTodayMs = resolveIstStartOfTodayMs(now);
  const daysBack = normalized === "90d" ? 89 : normalized === "30d" ? 29 : 6;
  const start = new Date(startOfTodayMs - daysBack * DAY_MS);

  return {
    range: normalized,
    start,
    end: now,
  };
};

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

// Matches Controllers/cancellationController.js pending-fee semantics using
// standard query operators so countDocuments() never gets bare $gt/$ne/$ifNull.
const PENDING_CANCELLATION_FEE_CONDITION = {
  cancellationFeePaise: { $gt: 0 },
  cancellationFeeStatus: { $nin: ["collected", "waived"] },
};

// Matches Controllers/financeController.js:79-85
const bookingPaiseExpr = (field) => ({
  $max: [
    { $ifNull: [`$financialSnapshot.${field}Paise`, 0] },
    { $ifNull: [`$${field}Paise`, 0] },
    { $multiply: [{ $ifNull: [`$${field}`, 0] }, 100] },
  ],
});

// Which screen permission an Admin needs to see each overview count. These
// match the guards on the list each count links to. Owners see everything.
// Counts an Admin may not see are left out (the dashboard reads a missing
// count as 0), so the sidebar badges and Care Inbox keep working for Admins
// without the "dashboard" screen.
export const OVERVIEW_ATTENTION_PERMISSIONS = {
  openComplaints: ["complaints", "view"],
  overdueComplaints: ["complaints", "view"],
  unassignedComplaints: ["complaints", "view"],
  refundsToApprove: ["complaints", "view"],
  bookingsWaitingForTechnician: ["scheduling", "view"],
  failedOrNoShowToday: ["scheduling", "view"],
  cancellationsNeedingAction: ["scheduling", "view"],
  pendingKyc: ["technicians", "view"],
  pendingSkillRequests: ["technicians", "view"],
  pendingBankChanges: ["technicians", "verify_kyc"],
  pendingWithdrawals: null, // Pay to Technician is Owner-only
};

export const filterOverviewForUser = (user, payload) => {
  const role = String(user?.role || "").trim().toLowerCase();
  if (role === "owner") return payload;

  const attention = {};
  for (const [key, value] of Object.entries(payload.attention || {})) {
    const need = OVERVIEW_ATTENTION_PERMISSIONS[key];
    if (need && hasScreenPermission(user, need[0], need[1])) attention[key] = value;
  }
  const result = { ...payload, attention };
  if (!hasScreenPermission(user, "dashboard", "view")) delete result.health;
  return result;
};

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

    const activeTechIds = scopedTechIds
      ? scopedTechIds
      : await TechnicianProfile.find({ workStatus: { $ne: "deleted" } }).distinct("_id");

    const techIdScope = scopedTechIds ? { technicianId: { $in: scopedTechIds } } : {};

    const [
      // 1. Matches Services/complaintService.js active unresolved complaints (status="open" | "under_review")
      openComplaints,
      // 2. Matches Services/complaintService.js:744-746 (overdue=true)
      overdueComplaints,
      // 3. Matches Services/complaintService.js:751-755 (assignedAdminId="unassigned") on active complaints
      unassignedComplaints,
      // 4. Matches Controllers/serviceBookController.js:4264-4268 (assignment="unassigned") & 4369-4387
      bookingsWaitingForTechnician,
      // 5. Matches Controllers/serviceBookController.js:4283-4291 (failedOrNoShow=true) & expired jobs today
      failedOrNoShowToday,
      // 6. Matches AdminManagement.js:1291-1300 (kycFilter="pending": !verified && !rejected)
      settledOrRejectedKycTechIds,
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
        status: { $in: ["open", "under_review"] },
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
      activeTechIds.length
        ? TechnicianKyc.distinct("technicianId", {
            technicianId: { $in: activeTechIds },
            $or: [
              { kycVerified: true },
              { verificationStatus: { $in: ["approved", "rejected"] } },
            ],
          })
        : Promise.resolve([]),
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

    const settledKycSet = new Set((settledOrRejectedKycTechIds || []).map((id) => String(id)));
    const pendingKyc = Math.max(
      0,
      activeTechIds.filter((id) => !settledKycSet.has(String(id))).length
    );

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

    return ok(res, 200, "Admin overview", filterOverviewForUser(req.user, {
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
    }));
  } catch (err) {
    return fail(res, err.statusCode || 500, err.message || "Failed to load admin overview", {
      code: err.code,
    });
  }
};

const formatTechnicianRow = (row) => {
  const fullName = `${row.fname || ""} ${row.lname || ""}`.trim();
  return {
    technicianId: row.technicianId,
    name: fullName || row.username || row.mobileNumber || "Technician",
    count: row.count || 0,
  };
};

const TECHNICIAN_NAME_LOOKUP_STAGES = [
  {
    $lookup: {
      from: "technicianprofiles",
      localField: "_id",
      foreignField: "_id",
      as: "tech",
    },
  },
  { $unwind: { path: "$tech", preserveNullAndEmptyArrays: true } },
  {
    $lookup: {
      from: "users",
      localField: "tech.userId",
      foreignField: "_id",
      as: "user",
    },
  },
  { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
  {
    $project: {
      _id: 0,
      technicianId: "$_id",
      count: 1,
      fname: "$user.fname",
      lname: "$user.lname",
      username: "$user.username",
      mobileNumber: "$user.mobileNumber",
    },
  },
];

export const getAdminInsights = async (req, res) => {
  try {
    const now = new Date();
    const { range, start, end } = getInsightsRangeBounds(req.query?.range, now);

    const scopedDistrictIds = resolveScopedDistrictIds(req);
    const bookingScope = scopedDistrictIds ? { districtId: { $in: scopedDistrictIds } } : {};

    const [complaintScope, scopedRatingBookingIds, districts] = await Promise.all([
      buildComplaintDistrictScopeFilter(scopedDistrictIds),
      scopedDistrictIds
        ? ServiceBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id")
        : Promise.resolve(null),
      OperationalCity.find(scopedDistrictIds ? { _id: { $in: scopedDistrictIds } } : {})
        .select("_id name city")
        .lean(),
    ]);

    const [
      customerRetentionAgg,
      topComplaintCategoriesAgg,
      ratingDistAgg,
      techComplaintsAgg,
      techCancellationsAgg,
      bookingsByDistrictAgg,
      complaintsByDistrictAgg,
    ] = await Promise.all([
      // 1. New vs returning customers over range
      ServiceBooking.aggregate([
        {
          $match: {
            isArchived: { $ne: true },
            createdAt: { $gte: start, $lte: end },
            customerId: { $ne: null },
            ...bookingScope,
          },
        },
        { $group: { _id: "$customerId" } },
        {
          $lookup: {
            from: "servicebookings",
            let: { cid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$customerId", "$$cid"] },
                      { $lt: ["$createdAt", start] },
                      { $ne: ["$isArchived", true] },
                    ],
                  },
                },
              },
              { $limit: 1 },
              { $project: { _id: 1 } },
            ],
            as: "prior",
          },
        },
        {
          $group: {
            _id: null,
            newCustomers: {
              $sum: { $cond: [{ $eq: [{ $size: "$prior" }, 0] }, 1, 0] },
            },
            returningCustomers: {
              $sum: { $cond: [{ $gt: [{ $size: "$prior" }, 0] }, 1, 0] },
            },
          },
        },
      ]),
      // 2. Top complaint categories
      Report.aggregate([
        {
          $match: {
            createdAt: { $gte: start, $lte: end },
            ...(complaintScope || {}),
          },
        },
        {
          $group: {
            _id: { $ifNull: ["$category", "other"] },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 10 },
        { $project: { _id: 0, category: "$_id", count: 1 } },
      ]),
      // 3. Rating distribution (1..5)
      Rating.aggregate([
        {
          $match: {
            createdAt: { $gte: start, $lte: end },
            ...(scopedRatingBookingIds ? { bookingId: { $in: scopedRatingBookingIds } } : {}),
          },
        },
        {
          $group: {
            _id: "$rates",
            count: { $sum: 1 },
          },
        },
      ]),
      // 4. Technicians with most complaints (top 10)
      Report.aggregate([
        {
          $match: {
            createdAt: { $gte: start, $lte: end },
            technicianId: { $ne: null },
            ...(complaintScope || {}),
          },
        },
        { $group: { _id: "$technicianId", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
        ...TECHNICIAN_NAME_LOOKUP_STAGES,
      ]),
      // 5. Technicians with most cancellations (top 10)
      ServiceBooking.aggregate([
        {
          $match: {
            isArchived: { $ne: true },
            createdAt: { $gte: start, $lte: end },
            status: { $in: ["cancelled", "canceled"] },
            technicianId: { $ne: null },
            ...bookingScope,
          },
        },
        { $group: { _id: "$technicianId", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
        ...TECHNICIAN_NAME_LOOKUP_STAGES,
      ]),
      // 6a. Bookings & cancellations per district
      ServiceBooking.aggregate([
        {
          $match: {
            isArchived: { $ne: true },
            createdAt: { $gte: start, $lte: end },
            districtId: { $ne: null },
            ...bookingScope,
          },
        },
        {
          $group: {
            _id: "$districtId",
            bookings: { $sum: 1 },
            cancellations: {
              $sum: { $cond: [{ $in: ["$status", ["cancelled", "canceled"]] }, 1, 0] },
            },
          },
        },
      ]),
      // 6b. Complaints per district (resolved through booking districtId)
      Report.aggregate([
        {
          $match: {
            createdAt: { $gte: start, $lte: end },
            ...(complaintScope || {}),
          },
        },
        {
          $lookup: {
            from: "servicebookings",
            localField: "bookingId",
            foreignField: "_id",
            as: "sb",
          },
        },
        {
          $lookup: {
            from: "productbookings",
            localField: "bookingId",
            foreignField: "_id",
            as: "pb",
          },
        },
        {
          $addFields: {
            resolvedDistrictId: {
              $ifNull: [
                { $arrayElemAt: ["$sb.districtId", 0] },
                { $arrayElemAt: ["$pb.districtId", 0] },
              ],
            },
          },
        },
        { $match: { resolvedDistrictId: { $ne: null } } },
        { $group: { _id: "$resolvedDistrictId", complaints: { $sum: 1 } } },
      ]),
    ]);

    const retention = customerRetentionAgg[0] || { newCustomers: 0, returningCustomers: 0 };
    const newCustomers = retention.newCustomers || 0;
    const returningCustomers = retention.returningCustomers || 0;
    const totalCustomers = newCustomers + returningCustomers;
    const repeatRate =
      totalCustomers > 0 ? Math.round((returningCustomers / totalCustomers) * 1000) / 10 : 0;

    const ratingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    ratingDistAgg.forEach((row) => {
      const star = Math.min(5, Math.max(1, Math.round(Number(row._id) || 0)));
      if (star >= 1 && star <= 5) {
        ratingDistribution[star] += row.count || 0;
      }
    });

    const districtMap = new Map();
    districts.forEach((d) => {
      const id = String(d._id);
      districtMap.set(id, {
        districtId: id,
        name: d.name || d.city || id,
        bookings: 0,
        complaints: 0,
        cancellations: 0,
      });
    });

    bookingsByDistrictAgg.forEach((row) => {
      const id = String(row._id);
      const entry = districtMap.get(id) || {
        districtId: id,
        name: id,
        bookings: 0,
        complaints: 0,
        cancellations: 0,
      };
      entry.bookings = row.bookings || 0;
      entry.cancellations = row.cancellations || 0;
      districtMap.set(id, entry);
    });

    complaintsByDistrictAgg.forEach((row) => {
      const id = String(row._id);
      const entry = districtMap.get(id) || {
        districtId: id,
        name: id,
        bookings: 0,
        complaints: 0,
        cancellations: 0,
      };
      entry.complaints = row.complaints || 0;
      districtMap.set(id, entry);
    });

    const byDistrict = Array.from(districtMap.values()).sort((a, b) => b.bookings - a.bookings);

    return ok(res, 200, "Admin insights", {
      range,
      newCustomers,
      returningCustomers,
      repeatRate,
      topComplaintCategories: topComplaintCategoriesAgg,
      ratingDistribution,
      techniciansMostComplaints: techComplaintsAgg.map(formatTechnicianRow),
      techniciansMostCancellations: techCancellationsAgg.map(formatTechnicianRow),
      byDistrict,
    });
  } catch (err) {
    return fail(res, err.statusCode || 500, err.message || "Failed to load admin insights", {
      code: err.code,
    });
  }
};
