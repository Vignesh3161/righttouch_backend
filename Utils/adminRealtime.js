/**
 * Admin Dashboard realtime helper.
 *
 * Emits minimal, PII-free change notifications to privileged dashboard rooms
 * (`admin_dashboard` or specific `user:<id>`). Safe to call from services,
 * controllers, workers, and tests where no Socket.IO instance is active.
 */
import { getIo } from "./ioAccess.js";
import { SOCKET_ROOMS } from "./socketConstants.js";

export const emitAdminDashboardEvent = (event, payload = {}) => {
  const io = getIo();
  if (!io || typeof io.to !== "function" || !event) return false;
  io.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit(event, {
    ...payload,
    emittedAt: new Date().toISOString(),
  });
  return true;
};

export const emitAdminUserEvent = (userId, event, payload = {}) => {
  const io = getIo();
  if (!io || typeof io.to !== "function" || !userId || !event) return false;
  io.to(SOCKET_ROOMS.USER(String(userId))).emit(event, {
    ...payload,
    emittedAt: new Date().toISOString(),
  });
  return true;
};

export default {
  emitAdminDashboardEvent,
  emitAdminUserEvent,
};
