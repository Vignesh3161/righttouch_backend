import mongoose from "mongoose";
import Refund from "../Schemas/Refund.js";
import Payment from "../Schemas/Payment.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import {
  assertDistrictInScope,
  getAssignedDistrictObjectIds,
  shouldEnforceDistrictScope,
} from "./districtScope.js";

const createError = (message, statusCode, code) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
};

export const buildRefundDistrictScopeFilter = async (req) => {
  if (!shouldEnforceDistrictScope(req)) return null;

  const scopedDistrictIds = getAssignedDistrictObjectIds(req) || [];
  const [serviceBookingIds, productBookingIds] = await Promise.all([
    ServiceBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id"),
    ProductBooking.find({ districtId: { $in: scopedDistrictIds } }).distinct("_id"),
  ]);

  return {
    bookingId: { $in: [...serviceBookingIds, ...productBookingIds] },
  };
};

export const assertRefundInAdminDistrict = async (req, refundOrId, label = "refund") => {
  if (!shouldEnforceDistrictScope(req)) return;

  const refundId =
    typeof refundOrId === "object" && refundOrId?._id
      ? refundOrId._id
      : refundOrId;
  if (!mongoose.Types.ObjectId.isValid(refundId)) {
    throw createError("Invalid refund id", 400, "INVALID_REFUND_ID");
  }

  const refund = await Refund.findById(refundId)
    .select("bookingId bookingType")
    .lean();
  if (!refund) throw createError("Refund not found", 404, "REFUND_NOT_FOUND");

  const BookingModel =
    refund.bookingType === "product" ? ProductBooking : ServiceBooking;
  const booking = await BookingModel.findById(refund.bookingId)
    .select("districtId")
    .lean();
  if (!booking) {
    throw createError(`Refund ${label} booking not found`, 404, "BOOKING_NOT_FOUND");
  }
  assertDistrictInScope(req, booking.districtId, label);
};

export const assertPaymentInAdminDistrict = async (req, paymentId, label = "payment") => {
  if (!shouldEnforceDistrictScope(req)) return;
  if (!mongoose.Types.ObjectId.isValid(paymentId)) {
    throw createError("Invalid payment id", 400, "INVALID_PAYMENT_ID");
  }

  const payment = await Payment.findById(paymentId)
    .select("bookingId itemType")
    .lean();
  if (!payment) throw createError("Payment not found", 404, "PAYMENT_NOT_FOUND");

  const BookingModel = payment.itemType === "product" ? ProductBooking : ServiceBooking;
  const booking = await BookingModel.findById(payment.bookingId)
    .select("districtId")
    .lean();
  if (!booking) {
    throw createError(`Payment ${label} booking not found`, 404, "BOOKING_NOT_FOUND");
  }
  assertDistrictInScope(req, booking.districtId, label);
};
