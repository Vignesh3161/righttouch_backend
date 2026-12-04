import mongoose from "mongoose";
import Report from "../Schemas/Report.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import {
  assertDistrictInScope,
  assertTechnicianInAdminDistrict,
  shouldEnforceDistrictScope,
} from "./districtScope.js";

const createBadRequest = (message, code) => {
  const err = new Error(message);
  err.statusCode = 400;
  if (code) err.code = code;
  return err;
};

export const getBookingModelForType = (bookingType) =>
  bookingType === "product" ? ProductBooking : ServiceBooking;

/**
 * District filter for Report list queries.
 *
 * Returns null for unscoped actors (Owner), otherwise a filter that matches
 * service complaints in scoped ServiceBookings and product complaints in
 * scoped ProductBookings. An empty scope or missing booking snapshots yield
 * no matches (fail closed).
 */
export const buildComplaintDistrictScopeFilter = async (scopedDistrictIds) => {
  if (!Array.isArray(scopedDistrictIds)) return null;

  const [serviceBookingIds, productBookingIds] = await Promise.all([
    ServiceBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id"),
    ProductBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id"),
  ]);

  const clauses = [];
  if (serviceBookingIds.length > 0) {
    clauses.push({
      bookingId: { $in: serviceBookingIds },
      bookingType: { $in: ["service", null] },
    });
  }
  if (productBookingIds.length > 0) {
    clauses.push({
      bookingId: { $in: productBookingIds },
      bookingType: "product",
    });
  }

  if (clauses.length === 0) {
    return { bookingId: { $in: [] } };
  }
  return { $or: clauses };
};

export const assertBookingOrTechnicianInDistrictScope = async (
  req,
  { bookingId = null, bookingType = "service", technicianId = null, label = "complaint" } = {}
) => {
  if (bookingId && !mongoose.Types.ObjectId.isValid(bookingId)) {
    throw createBadRequest("Invalid booking id", "INVALID_BOOKING_ID");
  }
  if (technicianId && !mongoose.Types.ObjectId.isValid(technicianId)) {
    throw createBadRequest("Invalid technician id", "INVALID_TECHNICIAN_ID");
  }
  if (!shouldEnforceDistrictScope(req)) return;

  if (bookingId) {
    const BookingModel = getBookingModelForType(bookingType);
    const booking = await BookingModel.findById(bookingId)
      .select("districtId")
      .lean();
    if (booking) {
      assertDistrictInScope(req, booking.districtId, label);
      return;
    }
  }

  if (technicianId) {
    const tech = await TechnicianProfile.findById(technicianId)
      .select("_id primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds")
      .lean();
    if (tech) {
      await assertTechnicianInAdminDistrict(req, tech);
      return;
    }
  }

  assertDistrictInScope(req, null, label);
};

export const assertReportInAdminDistrict = async (
  req,
  reportId,
  label = "complaint"
) => {
  if (!mongoose.Types.ObjectId.isValid(reportId)) {
    throw createBadRequest("Invalid complaint id", "INVALID_COMPLAINT_ID");
  }
  if (!shouldEnforceDistrictScope(req)) return;

  const report = await Report.findById(reportId)
    .select("bookingId bookingType technicianId")
    .lean();
  if (!report) {
    const err = new Error("Complaint not found");
    err.statusCode = 404;
    throw err;
  }

  await assertBookingOrTechnicianInDistrictScope(req, {
    bookingId: report.bookingId,
    bookingType: report.bookingType,
    technicianId: report.technicianId,
    label,
  });
};
