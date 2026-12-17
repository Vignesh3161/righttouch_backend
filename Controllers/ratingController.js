import Rating from "../Schemas/Rating.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import {
  createServiceRating,
  createProductRating,
  updateRating,
  adminUpdateRating,
  deleteRating,
  adminDeleteRating,
  rebuildRatingAggregate,
  isValidObjectId,
} from "../Services/ratingService.js";
import { okLegacy } from "../Utils/apiResponse.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { parseObjectIdParam, escapeRegExp } from "../Utils/safeQuery.js";
import {
  assertDistrictInScope,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const requireUser = (req, res) => {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    return null;
  }
  return userId;
};

/* ===============================
   CREATE RATING
   =============================== */
export const userRating = async (req, res) => {
  try {
    const userId = requireUser(req, res);
    if (!userId) return;

    const { bookingId, bookingType, rates, comment } = req.body;

    if (!isValidObjectId(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid bookingId", result: {} });
    }
    if (!bookingId || !bookingType || rates === undefined || !comment) {
      return res.status(400).json({
        success: false,
        message: "bookingId, bookingType, rates, and comment are required",
        result: {},
      });
    }

    const { rating, aggregates } = await (bookingType === "service"
      ? createServiceRating({ userId, bookingId, rates, comment })
      : createProductRating({ userId, bookingId, rates, comment }));

    const successMessage =
      bookingType === "service"
        ? "Service rating submitted successfully"
        : "Product rating submitted successfully";

    const data = {
      ratingId: rating._id,
      bookingId: rating.bookingId,
      rates: rating.rates,
      content: rating.content,
    };

    if (bookingType === "service") {
      data.technician = aggregates.technician || null;
      data.service = aggregates.service || null;
    } else {
      data.product = aggregates.product || null;
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.RATING_CHANGED, {
      action: "created",
      ratingId: String(rating._id),
      bookingType,
    });

    // TODO(api-contract): remove legacy top-level data mirror after clients migrate.
    return okLegacy(res, 201, successMessage, data, { data });
  } catch (error) {
    const status = error.statusCode || 500;
    const code = error.code;
    if (code === "duplicate") {
      return res.status(409).json({ success: false, message: error.message, result: {} });
    }
    if (code === "not_completed") {
      return res.status(400).json({ success: false, message: error.message, result: {} });
    }
    if (status !== 500) {
      return res.status(status).json({ success: false, message: error.message, result: {} });
    }
    console.error("Create rating error:", error);
    res.status(500).json({ success: false, message: "Server Error: " + error.message, result: { error: error.message } });
  }
};

/* ===============================
   GET ALL RATINGS (admin/owner filtered)
   =============================== */
export const getAllRatings = async (req, res) => {
  try {
    const { search, serviceId, technicianId, userId, bookingType, productId, rates } = req.query;

    const query = {};
    const parsedServiceId = parseObjectIdParam(serviceId, "serviceId");
    const parsedTechnicianId = parseObjectIdParam(technicianId, "technicianId");
    const parsedUserId = parseObjectIdParam(userId, "userId");
    const parsedProductId = parseObjectIdParam(productId, "productId");
    if (parsedServiceId) query.serviceId = parsedServiceId;
    if (parsedTechnicianId) query.technicianId = parsedTechnicianId;
    if (parsedUserId) query.userId = parsedUserId;
    if (parsedProductId) query.productId = parsedProductId;
    if (typeof bookingType === "string" && bookingType.trim()) {
      query.bookingType = bookingType.trim();
    }
    if (rates !== undefined && rates !== null && String(rates).trim() !== "") {
      const rateNum = Number(rates);
      if (!Number.isFinite(rateNum)) {
        return res.status(400).json({ success: false, code: "INVALID_RATES", message: "Invalid rates filter", result: {} });
      }
      query.rates = rateNum;
    }

    if (typeof search === "string" && search.trim()) {
      const term = search.trim();
      const searchAsNumber = Number(term);
      query.$or = [{ comment: { $regex: escapeRegExp(term), $options: "i" } }];
      if (Number.isFinite(searchAsNumber)) query.$or.push({ rates: searchAsNumber });
    }

    const scopedDistrictIds = resolveScopedDistrictIds(req);
    if (scopedDistrictIds) {
      const scopedBookingIds = await ServiceBooking.find({
        districtId: { $in: scopedDistrictIds },
      }).distinct("_id");
      query.bookingId = { $in: scopedBookingIds };
    }

    const ratings = await Rating.find(query)
      .populate("serviceId", "serviceName")
      .populate("productId", "productName")
      .populate("userId", "fname lname email mobileNumber")
      .populate({
        path: "technicianId",
        populate: { path: "userId", select: "fname lname username email mobileNumber" },
      })
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      message: ratings.length ? "Ratings fetched successfully" : "No ratings found",
      result: ratings || [],
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server Error",
      result: error.statusCode ? {} : { error: error.message },
    });
  }
};

/* ===============================
   GET RATING BY ID (ownership aware)
   =============================== */
export const getRatingById = async (req, res) => {
  try {
    const { id } = req.params;
    const ratingOid = parseObjectIdParam(id, "rating id");
    if (!ratingOid) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid rating id", result: {} });
    }
    const userId = req.user?.userId;
    const role = (req.user?.role || "").toLowerCase();

    const rating = await Rating.findById(ratingOid)
      .populate("serviceId", "serviceName")
      .populate("productId", "productName")
      .populate("userId", "email")
      .populate({
        path: "technicianId",
        populate: { path: "userId", select: "username email" },
      });

    if (!rating) {
      return res.status(404).json({ success: false, message: "Rating not found", result: {} });
    }

    if (role !== "admin" && role !== "owner" && rating.userId?.toString() !== userId) {
      return res.status(403).json({ success: false, message: "Not authorized to view this rating", result: {} });
    }

    res.status(200).json({ success: true, message: "Rating fetched successfully", result: rating });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server Error",
      result: { error: error.message },
    });
  }
};

/* ===============================
   GET MY RATINGS
   =============================== */
export const getMyRatings = async (req, res) => {
  try {
    const userId = requireUser(req, res);
    if (!userId) return;

    const ratings = await Rating.find({ userId })
      .populate("serviceId", "serviceName")
      .populate("productId", "productName")
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, message: "My ratings fetched successfully", result: ratings });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server Error",
      result: { error: error.message },
    });
  }
};

/* ===============================
   UPDATE RATING
   =============================== */
export const updateRatingController = async (req, res) => {
  try {
    const userId = requireUser(req, res);
    if (!userId) return;

    const { rates, comment } = req.body;
    const { rating, aggregates } = await updateRating(req.params.id, userId, { rates, comment });

    const data = {
      ratingId: rating._id,
      bookingId: rating.bookingId,
      rates: rating.rates,
      content: rating.content,
    };
    if (rating.bookingType === "service") {
      data.technician = aggregates.technician || null;
      data.service = aggregates.service || null;
    } else {
      data.product = aggregates.product || null;
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.RATING_CHANGED, {
      action: "updated",
      ratingId: String(rating._id),
    });

    // TODO(api-contract): remove legacy top-level data mirror after clients migrate.
    return okLegacy(res, 200, "Rating updated successfully", data, { data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status !== 500) {
      return res.status(status).json({ success: false, message: error.message, result: {} });
    }
    console.error("Update rating error:", error);
    res.status(500).json({ success: false, message: "Server Error", result: { error: error.message } });
  }
};

/* ===============================
   DELETE RATING
   =============================== */
export const deleteRatingController = async (req, res) => {
  try {
    const userId = requireUser(req, res);
    if (!userId) return;

    const { rating, aggregates } = await deleteRating(req.params.id, userId);

    const data = { ratingId: rating._id, bookingId: rating.bookingId };
    if (rating.bookingType === "service") {
      data.technician = aggregates.technician || { avg: 0, count: 0 };
      data.service = aggregates.service || { avg: 0, count: 0 };
    } else {
      data.product = aggregates.product || { avg: 0, count: 0 };
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.RATING_CHANGED, {
      action: "deleted",
      ratingId: String(rating._id),
    });

    // TODO(api-contract): remove legacy top-level data mirror after clients migrate.
    return okLegacy(res, 200, "Rating deleted successfully", data, { data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status !== 500) {
      return res.status(status).json({ success: false, message: error.message, result: {} });
    }
    console.error("Delete rating error:", error);
    res.status(500).json({ success: false, message: "Server Error", result: { error: error.message } });
  }
};

export const adminUpdateRatingController = async (req, res) => {
  try {
    if (shouldEnforceDistrictScope(req) && isValidObjectId(req.params.id)) {
      const existingRating = await Rating.findById(req.params.id).select("bookingId").lean();
      if (existingRating?.bookingId) {
        const booking = await ServiceBooking.findById(existingRating.bookingId).select("districtId").lean();
        assertDistrictInScope(req, booking?.districtId, "rating");
      } else if (existingRating) {
        assertDistrictInScope(req, null, "rating");
      }
    }
    const { rates, comment } = req.body;
    const { rating, aggregates } = await adminUpdateRating(req.params.id, { rates, comment });

    const data = {
      ratingId: rating._id,
      bookingId: rating.bookingId,
      rates: rating.rates,
      content: rating.content,
    };
    if (rating.bookingType === "service") {
      data.technician = aggregates.technician || null;
      data.service = aggregates.service || null;
    } else {
      data.product = aggregates.product || null;
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.RATING_CHANGED, {
      action: "updated",
      ratingId: String(rating._id),
    });

    // TODO(api-contract): remove legacy top-level data mirror after clients migrate.
    return okLegacy(res, 200, "Rating updated successfully", data, { data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status !== 500) {
      return res.status(status).json({ success: false, message: error.message, result: {} });
    }
    console.error("Admin update rating error:", error);
    return res.status(500).json({ success: false, message: "Server Error", result: { error: error.message } });
  }
};

export const adminDeleteRatingController = async (req, res) => {
  try {
    const { rating, aggregates } = await adminDeleteRating(req.params.id);

    const data = { ratingId: rating._id, bookingId: rating.bookingId };
    if (rating.bookingType === "service") {
      data.technician = aggregates.technician || { avg: 0, count: 0 };
      data.service = aggregates.service || { avg: 0, count: 0 };
    } else {
      data.product = aggregates.product || { avg: 0, count: 0 };
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.RATING_CHANGED, {
      action: "deleted",
      ratingId: String(rating._id),
    });

    // TODO(api-contract): remove legacy top-level data mirror after clients migrate.
    return okLegacy(res, 200, "Rating deleted successfully", data, { data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status !== 500) {
      return res.status(status).json({ success: false, message: error.message, result: {} });
    }
    console.error("Admin delete rating error:", error);
    res.status(500).json({ success: false, message: "Server Error", result: { error: error.message } });
  }
};

/* ===============================
   ADMIN: REBUILD AGGREGATE (reconcile)
   =============================== */
export const rebuildAggregateController = async (req, res) => {
  try {
    const { targetType, targetId } = req.params;
    const result = await rebuildRatingAggregate(targetType, targetId);
    res.status(200).json({
      success: true,
      message: `${targetType} aggregate rebuilt`,
      result,
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message, result: {} });
  }
};
