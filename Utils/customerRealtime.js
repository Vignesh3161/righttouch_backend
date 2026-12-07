/**
 * 🚕 CUSTOMER REALTIME HELPER
 *
 * Emits booking lifecycle + live technician location to the customer's rooms.
 *
 * Before this helper existed, `updateBookingStatus` emitted `on_the_way`,
 * `reached` and `in_progress` ONLY to `admin_dashboard`. The customer app
 * listened for `booking:status_updated`, an event the backend never emitted,
 * so the booking detail screen went stale. `handleLocationUpdate` stored GPS in
 * Mongo/Redis but never told the customer.
 *
 * This module is the single place that speaks "customer realtime".
 */
import { getIo } from "./ioAccess.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "./socketConstants.js";

export const BOOKING_STATUS_LABELS = {
  pending: "Finding a technician",
  broadcasted: "Finding a technician",
  assigned: "Technician assigned",
  accepted: "Technician assigned",
  on_the_way: "Technician on the way",
  reached: "Technician reached your location",
  in_progress: "Service in progress",
  completed: "Service completed",
  cancelled: "Booking cancelled",
  cancelled_by_customer: "Booking cancelled",
  cancelled_by_technician: "Booking cancelled",
  expired: "Booking expired",
  no_show: "Customer not available",
  rescheduled: "Booking rescheduled",
};

export const normalizeStatusKey = (status) =>
  String(status || "").trim().toLowerCase().replace(/\s+/g, "_");

export const bookingStatusLabel = (status) =>
  BOOKING_STATUS_LABELS[normalizeStatusKey(status)] || "Booking updated";

const toId = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value?.toString === "function") return value.toString();
  return null;
};

const customerRooms = (customerId) => {
  const id = toId(customerId);
  if (!id) return [];
  return [SOCKET_ROOMS.USER(id), SOCKET_ROOMS.CUSTOMER(id)];
};

/** Haversine distance in kilometres. */
export const haversineKm = (lat1, lon1, lat2, lon2) => {
  const n1 = Number(lat1);
  const n2 = Number(lat2);
  const o1 = Number(lon1);
  const o2 = Number(lon2);
  if (![n1, n2, o1, o2].every(Number.isFinite)) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(n2 - n1);
  const dLon = toRad(o2 - o1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(n1)) * Math.cos(toRad(n2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((R * c).toFixed(2));
};

/** Very small ETA estimate: average city speed with a floor of 2 minutes. */
export const estimateEtaMinutes = (distanceKm, averageSpeedKmh = 22) => {
  const km = Number(distanceKm);
  if (!Number.isFinite(km) || km < 0) return null;
  const speed = Number(averageSpeedKmh) > 0 ? Number(averageSpeedKmh) : 22;
  return Math.max(2, Math.round((km / speed) * 60));
};

const buildTechnicianSummary = (technician) => {
  if (!technician) return null;
  const user = technician.userId && typeof technician.userId === "object" ? technician.userId : {};
  const name =
    technician.name ||
    technician.technicianName ||
    [user.fname, user.lname].filter(Boolean).join(" ").trim() ||
    null;
  return {
    id: toId(technician._id) || toId(technician.technicianId) || null,
    userId: toId(technician.userId) || toId(technician.userId?._id) || null,
    name: name || "Your technician",
    phone: technician.phone || user.mobileNumber || null,
    image: technician.profileImage || technician.image || null,
    rating:
      technician.rating ??
      technician.ratingSummary?.average ??
      technician.ratingSummary?.avg ??
      null,
  };
};

/**
 * Emit a booking status change to the customer (canonical + legacy aliases).
 *
 * @param {Object} opts
 * @param {Object} opts.booking  ServiceBooking doc/lean object
 * @param {String} opts.status   New status
 * @param {Object} [opts.technician]
 * @param {Object} [opts.extra]  Extra payload fields (location, etaMinutes, ...)
 * @param {Object} [opts.io]     Optional io override
 */
export const emitBookingStatusToCustomer = ({
  io = null,
  booking,
  status,
  technician = null,
  extra = {},
} = {}) => {
  const socket = io || getIo();
  const customerId = toId(booking?.customerId);
  const bookingId = toId(booking?._id) || toId(booking?.bookingId);
  if (!socket || typeof socket.to !== "function" || !customerId || !bookingId) return false;

  const normalized = normalizeStatusKey(status || booking?.status);
  const tech = buildTechnicianSummary(technician);
  const payload = {
    bookingId,
    customerId,
    status: normalized,
    statusLabel: bookingStatusLabel(normalized),
    technician: tech,
    technicianId: tech?.id || null,
    technicianName: tech?.name || null,
    technicianPhone: tech?.phone || null,
    updatedAt: new Date().toISOString(),
    ...extra,
  };

  const rooms = customerRooms(customerId);
  for (const room of rooms) {
    socket.to(room).emit(SOCKET_EVENTS.BOOKING_STATUS_UPDATED, payload);
  }

  // Legacy aliases the customer app already subscribes to.
  const aliases = [];
  if (normalized === "accepted" || normalized === "assigned") {
    aliases.push(SOCKET_EVENTS.BOOKING_ACCEPTED);
  }
  if (normalized === "on_the_way") {
    aliases.push(SOCKET_EVENTS.TECHNICIAN_STARTED_TRAVEL, SOCKET_EVENTS.BOOKING_STARTED);
  }
  if (normalized === "reached") {
    aliases.push(SOCKET_EVENTS.BOOKING_ARRIVED, SOCKET_EVENTS.TECHNICIAN_ARRIVED);
  }
  if (normalized === "in_progress") {
    aliases.push(SOCKET_EVENTS.BOOKING_STARTED);
  }
  if (normalized === "completed") {
    aliases.push(SOCKET_EVENTS.BOOKING_COMPLETED, "booking_completed");
  }
  if (normalized.startsWith("cancel")) {
    aliases.push(SOCKET_EVENTS.BOOKING_CANCELLED);
  }

  for (const room of rooms) {
    for (const alias of aliases) {
      socket.to(room).emit(alias, payload);
    }
  }

  // Mirror to the admin dashboard for live ops visibility.
  socket.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit(SOCKET_EVENTS.BOOKING_STATUS_UPDATED, payload);
  return true;
};

/**
 * Emit a live technician location ping to the customer of an active booking.
 */
export const emitCustomerLocationUpdate = ({
  io = null,
  customerId,
  bookingId,
  technician = null,
  location,
  status = null,
  distanceKm = null,
  etaMinutes = null,
  accuracy = null,
  locationUpdatedAt = null,
} = {}) => {
  const socket = io || getIo();
  const custId = toId(customerId);
  const bookId = toId(bookingId);
  if (!socket || typeof socket.to !== "function" || !custId || !bookId) return false;
  if (!location || !Number.isFinite(Number(location.latitude)) || !Number.isFinite(Number(location.longitude))) {
    return false;
  }

  const tech = buildTechnicianSummary(technician);
  const payload = {
    bookingId: bookId,
    customerId: custId,
    status: status ? normalizeStatusKey(status) : null,
    statusLabel: status ? bookingStatusLabel(status) : null,
    technician: tech,
    technicianId: tech?.id || null,
    location: {
      latitude: Number(location.latitude),
      longitude: Number(location.longitude),
      accuracy: accuracy != null ? Number(accuracy) : null,
      updatedAt: locationUpdatedAt || new Date().toISOString(),
    },
    distanceKm: distanceKm != null ? Number(distanceKm) : null,
    etaMinutes: etaMinutes != null ? Number(etaMinutes) : null,
    emittedAt: new Date().toISOString(),
  };

  for (const room of customerRooms(custId)) {
    socket.to(room).emit(SOCKET_EVENTS.LOCATION_UPDATE_EMIT, payload);
    socket.to(room).emit(SOCKET_EVENTS.BOOKING_ETA_UPDATED, payload);
  }
  return true;
};

export default {
  BOOKING_STATUS_LABELS,
  bookingStatusLabel,
  normalizeStatusKey,
  haversineKm,
  estimateEtaMinutes,
  emitBookingStatusToCustomer,
  emitCustomerLocationUpdate,
};
