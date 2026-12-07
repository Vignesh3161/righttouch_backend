/**
 * 👨‍🔧 TECHNICIAN REALTIME HELPER
 *
 * Single source of truth for telling a technician (and the admin dashboard)
 * that their account state changed — approval, KYC, bank, training, district
 * or zone permission, forced offline, deletion.
 *
 * Before this helper existed, every admin mutation wrote Mongo but only emitted
 * `technician:changed` to `admin_dashboard`. The technician app therefore never
 * learned about approvals/permission changes and stayed stale until a manual
 * refresh. This module emits to the technician's own rooms too.
 *
 * Safe to call from controllers, services and workers: if no Socket.IO
 * instance is registered yet the call is a no-op.
 */
import { getIo } from "./ioAccess.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "./socketConstants.js";
import { emitAdminDashboardEvent } from "./adminRealtime.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";

const PROFILE_SELECT = [
  "userId",
  "workStatus",
  "trainingCompleted",
  "profileComplete",
  "availability.isOnline",
  "availability.offlineReason",
  "availability.offlineAt",
  "enabledDistrictIds",
  "allowedCityIds",
  "enabledCityZoneIds",
  "primaryDistrictId",
  "districtId",
  "cityZoneId",
  "currentDistrictId",
  "currentCityZoneId",
  "zoneMismatch",
  "locationUpdatedAt",
].join(" ");

const KYC_SELECT = [
  "verificationStatus",
  "kycVerified",
  "bankVerified",
  "bankVerificationStatus",
  "bankUpdateRequired",
].join(" ");

const toId = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value?.toString === "function") return value.toString();
  return null;
};

export const buildTechnicianStateSnapshot = (profile = {}, kyc = null) => {
  const availability = profile.availability || {};
  return {
    technicianId: toId(profile._id),
    userId: toId(profile.userId),
    workStatus: profile.workStatus || null,
    trainingCompleted: profile.trainingCompleted === true,
    profileComplete: profile.profileComplete === true,
    isOnline: availability.isOnline === true,
    offlineReason: availability.offlineReason || null,
    offlineAt: availability.offlineAt || null,
    kycStatus: kyc?.verificationStatus || null,
    kycVerified: kyc?.kycVerified === true || kyc?.verificationStatus === "approved",
    bankVerified: kyc?.bankVerified === true || kyc?.bankVerificationStatus === "approved",
    bankVerificationStatus: kyc?.bankVerificationStatus || null,
    bankUpdateRequired: kyc?.bankUpdateRequired === true,
    enabledDistrictIds: (profile.enabledDistrictIds || []).map(toId).filter(Boolean),
    allowedCityIds: (profile.allowedCityIds || []).map(toId).filter(Boolean),
    enabledCityZoneIds: (profile.enabledCityZoneIds || []).map(toId).filter(Boolean),
    primaryDistrictId: toId(profile.primaryDistrictId) || toId(profile.districtId),
    cityZoneId: toId(profile.cityZoneId),
    currentDistrictId: toId(profile.currentDistrictId),
    currentCityZoneId: toId(profile.currentCityZoneId),
    zoneMismatch: profile.zoneMismatch === true,
    locationUpdatedAt: profile.locationUpdatedAt || null,
  };
};

/**
 * Emit a technician state change to:
 *  - the technician: `technician:profile_updated` + legacy `permission_status_changed`
 *  - the admin dashboard: `technician:changed`
 *
 * @param {Object} opts
 * @param {String} opts.technicianId  TechnicianProfile id
 * @param {String} [opts.action]      e.g. "kyc_approved", "district_granted"
 * @param {String} [opts.userId]      Optional userId override (avoids a lookup)
 * @param {Object} [opts.snapshot]    Optional pre-built snapshot
 * @param {Boolean} [opts.includeAdmin=true]
 * @returns {Promise<Boolean>}
 */
export const emitTechnicianStateChanged = async ({
  technicianId,
  action = "updated",
  userId = null,
  snapshot = null,
  includeAdmin = true,
  extra = {},
} = {}) => {
  const techId = toId(technicianId);
  if (!techId) return false;

  let snap = snapshot;
  if (!snap || !snap.userId) {
    const [profile, kyc] = await Promise.all([
      TechnicianProfile.findById(techId).select(PROFILE_SELECT).lean().catch(() => null),
      TechnicianKyc.findOne({ technicianId: techId }).select(KYC_SELECT).lean().catch(() => null),
    ]);
    if (profile) snap = buildTechnicianStateSnapshot(profile, kyc);
  }

  const resolvedUserId = toId(userId) || toId(snap?.userId) || null;
  const payload = {
    technicianId: techId,
    userId: resolvedUserId,
    action,
    snapshot: snap || null,
    ...(snap || {}),
    ...extra,
    emittedAt: new Date().toISOString(),
  };

  const io = getIo();
  if (io && typeof io.to === "function") {
    const rooms = new Set([
      SOCKET_ROOMS.TECH(techId),
      SOCKET_ROOMS.TECHNICIAN(techId),
    ]);
    if (resolvedUserId) rooms.add(SOCKET_ROOMS.USER(resolvedUserId));
    for (const room of rooms) {
      io.to(room).emit(SOCKET_EVENTS.TECHNICIAN_PROFILE_UPDATED, payload);
      // Backwards-compatible event the technician app already listens for.
      io.to(room).emit(SOCKET_EVENTS.PERMISSION_STATUS_CHANGED, payload);
    }
  }

  if (includeAdmin) {
    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action,
      technicianId: techId,
      userId: resolvedUserId,
      workStatus: snap?.workStatus ?? null,
      isOnline: snap?.isOnline ?? null,
      kycStatus: snap?.kycStatus ?? null,
      bankVerified: snap?.bankVerified ?? null,
    });
  }

  return true;
};

/**
 * Tell a technician they were forced offline by the system (KYC revoke,
 * suspension, training revoke, stale GPS, session revoke).
 */
export const emitTechnicianForcedOffline = async ({
  technicianId,
  userId = null,
  reason = "system",
  message = null,
} = {}) => {
  const techId = toId(technicianId);
  if (!techId) return false;
  const resolvedUserId = toId(userId);

  const io = getIo();
  if (io && typeof io.to === "function") {
    const payload = {
      technicianId: techId,
      userId: resolvedUserId,
      reason,
      message: message || "You have been set offline by the system.",
      isOnline: false,
      emittedAt: new Date().toISOString(),
    };
    const rooms = new Set([
      SOCKET_ROOMS.TECH(techId),
      SOCKET_ROOMS.TECHNICIAN(techId),
    ]);
    if (resolvedUserId) rooms.add(SOCKET_ROOMS.USER(resolvedUserId));
    for (const room of rooms) {
      io.to(room).emit(SOCKET_EVENTS.TECH_OFFLINE, payload);
    }
  }

  // Also send the full state so the app can re-render pending requirements.
  await emitTechnicianStateChanged({
    technicianId: techId,
    userId: resolvedUserId,
    action: "forced_offline",
    extra: { reason, message },
  }).catch(() => {});

  return true;
};

export default {
  buildTechnicianStateSnapshot,
  emitTechnicianStateChanged,
  emitTechnicianForcedOffline,
};
