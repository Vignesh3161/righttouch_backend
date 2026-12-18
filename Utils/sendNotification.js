import { SOCKET_EVENTS, SOCKET_ROOMS } from "./socketConstants.js";
import { emitBookingStatusToCustomer } from "./customerRealtime.js";
import { toJobNewDTO } from "./socketDTO.js";
import { checkTechnicianActivation } from "./technicianActivation.js";
import { recordAck } from "./socketMetrics.js";
import { sendFcmMulticast } from "./firebase.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import User from "../Schemas/User.js";
import DeviceToken from "../Schemas/DeviceToken.js";
import Notification from "../Schemas/Notification.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import { deactivateTokenByValue } from "./permissionService.js";
import { getRedisClient } from "./redisDedupe.js";
import { getIo } from "./ioAccess.js";
import { recordPush, recordSocket } from "./broadcastMetrics.js";
import {
  isScheduledQuietHours,
  nextQuietHoursEnd,
  SCHEDULED_PUSH_COOLDOWN_MINUTES,
} from "./schedulingConfig.js";

/**
 * 📢 NOTIFICATION UTILITY
 * Handles push notifications, SMS, and real-time socket notifications
 */

/**
 * 🔌 LIVE SOCKET PRESENCE (O(1), synchronous)
 */
const roomHasLiveSockets = (io, room) => {
  try {
    if (!io || !room) return false;
    const nsp = io.of?.("/") || io;
    const roomSockets = nsp?.adapter?.rooms?.get(room);
    return Boolean(roomSockets && roomSockets.size > 0);
  } catch {
    return false;
  }
};

export const hasLiveSocket = (io, technicianId) => {
  if (!technicianId) return false;
  return roomHasLiveSockets(io, SOCKET_ROOMS.TECHNICIAN(technicianId));
};

/**
 * 🛰 JOBS-CHANGED PUSH (Socket Analysis — anti-polling fix)
 */
export const emitJobsChanged = (io, technicianProfileId, { action, bookingId, broadcastId, reasons, userId } = {}) => {
  try {
    if (!io || !technicianProfileId) return;

    // Technician sockets join BOTH technician_<profileId> and user:<userId>.
    // Union the rooms in one broadcast so the same socket never receives the
    // event twice (Socket.IO de-duplicates recipients across chained to()).
    const techRoom = SOCKET_ROOMS.TECHNICIAN(technicianProfileId);
    const target = userId
      ? io.to(SOCKET_ROOMS.USER(userId)).to(techRoom)
      : io.to(techRoom);

    target.emit(SOCKET_EVENTS.TECH_JOBS_CHANGED, {
      changed: true,
      at: new Date().toISOString(),
    });

    // Backward compatibility flat event
    if (action || bookingId) {
      target.emit("jobs_changed", {
        action: action || "changed",
        bookingId: bookingId ? String(bookingId) : undefined,
        broadcastId: broadcastId ? String(broadcastId) : undefined,
        reasons: reasons || [],
        at: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.error("emitJobsChanged error:", err.message);
  }
};

/**
 * 🛰 JOB-EXPIRED PUSH
 */
export const emitJobExpired = (io, technicianProfileId, { bookingId, broadcastId, expiresAt, reason, reasons, userId } = {}) => {
  try {
    if (!io || !technicianProfileId || !bookingId) return;
    
    const payload = {
      bookingId: String(bookingId),
      broadcastId: broadcastId ? String(broadcastId) : undefined,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : new Date().toISOString(),
      reason: reason || "offer_expired",
      reasons: reasons || [reason || "offer_expired"],
    };
    
    // Technician sockets join BOTH technician_<profileId> and user:<userId>.
    // Union the rooms so the same socket receives each event exactly once.
    const techRoom = SOCKET_ROOMS.TECHNICIAN(technicianProfileId);
    const target = userId
      ? io.to(SOCKET_ROOMS.USER(userId)).to(techRoom)
      : io.to(techRoom);

    target.emit(SOCKET_EVENTS.JOB_EXPIRED, payload);

    // Feed removal event
    target.emit("jobs_changed", {
      action: "removed",
      bookingId: String(bookingId),
      broadcastId: broadcastId ? String(broadcastId) : undefined,
      reasons: reasons || [reason || "offer_expired"],
      at: new Date().toISOString(),
    });
  } catch (err) {
    console.error("emitJobExpired error:", err.message);
  }
};

/**
 * Send push notification via FCM to Customer, Technician, or Admin.
 * @param {String} recipientId - User _id or TechnicianProfile _id
 * @param {Object} payload - { title, body, data, badge }
 * @param {Object} [options] - { recipientType: "customer" | "technician" | "admin" }
 * @returns {Object} result
 */
/**
 * FCM error codes that indicate a PERMANENTLY invalid token.
 * These tokens will never work again and should be pruned.
 * Source: https://firebase.google.com/docs/cloud-messaging/manage-tokens
 */
const PERMANENT_TOKEN_FAILURE_CODES = new Set([
  "not-registered",      // App uninstalled, token expired
  "unregistered",        // Alias for not-registered
  "invalid-registration", // Token format invalid (malformed)
]);

/**
 * FCM error codes that indicate TEMPORARY or CONFIG issues.
 * These should NOT cause token pruning.
 */
const TEMPORARY_TOKEN_FAILURE_CODES = new Set([
  "invalid-argument",    // Often project mismatch or config issue
  "sender-id-mismatch",  // Project mismatch - CONFIG ISSUE
  "quota-exceeded",      // Rate limiting - TEMPORARY
  "unavailable",         // FCM service temporarily unavailable
  "internal",            // FCM internal error - TEMPORARY
  "third-party-auth-error", // APNs auth issue - TEMPORARY
]);

const isPermanentTokenFailure = (errorCode) => {
  if (!errorCode) return false;
  const code = String(errorCode).toLowerCase();
  return (
    PERMANENT_TOKEN_FAILURE_CODES.has(code) ||
    code.includes("not-registered") ||
    code.includes("unregistered") ||
    code.includes("invalid-registration")
  );
};

const isTemporaryTokenFailure = (errorCode) => {
  if (!errorCode) return false;
  const code = String(errorCode).toLowerCase();
  return TEMPORARY_TOKEN_FAILURE_CODES.has(code);
};

const pruneInvalidTokens = async (recipientId, recipientType, tokens, errorCodes = {}) => {
  if (!tokens || !tokens.length) return;
  const $pull = { fcmTokens: { $in: tokens } };
  try {
    if (recipientType === "technician") {
      await TechnicianProfile.updateOne({ _id: recipientId }, { $pull });
      const tech = await TechnicianProfile.findById(recipientId).select("userId").lean();
      if (tech?.userId) {
        await User.updateOne({ _id: tech.userId }, { $pull });
      }
    } else {
      await User.updateOne({ _id: recipientId }, { $pull });
    }
    // Also mark dead in DeviceToken collection
    await DeviceToken.updateMany({ fcmToken: { $in: tokens } }, { $set: { isActive: false } });
    console.log(`🧹 Pruned ${tokens.length} permanently invalid FCM token(s) for ${recipientType} ${recipientId}`);
  } catch (err) {
    console.warn(`⚠️ Token prune warning for ${recipientId}:`, err.message);
  }
};

export const sendPushNotification = async (recipientId, payload, options = {}) => {
  const recipientType = options.recipientType === "admin"
    ? "admin"
    : options.recipientType === "customer"
    ? "customer"
    : "technician";

  try {
    let rawTokens = [];

    // 1. Gather tokens from DeviceToken collection (active tokens)
    const deviceDocs = await DeviceToken.find({
      userId: recipientId,
      isActive: true,
    }).select("fcmToken").lean().catch(() => []);

    deviceDocs.forEach((d) => {
      if (d.fcmToken) rawTokens.push(d.fcmToken);
    });

    // 2. Gather tokens from legacy User / TechnicianProfile arrays
    if (recipientType === "customer" || recipientType === "admin") {
      const user = await User.findById(recipientId).select("fcmTokens").lean().catch(() => null);
      if (user?.fcmTokens) rawTokens.push(...user.fcmTokens);
    } else {
      const tech = await TechnicianProfile.findById(recipientId).select("fcmTokens userId").lean().catch(() => null);
      if (tech?.fcmTokens) rawTokens.push(...tech.fcmTokens);
      if (tech?.userId) {
        const user = await User.findById(tech.userId).select("fcmTokens").lean().catch(() => null);
        if (user?.fcmTokens) rawTokens.push(...user.fcmTokens);
        const userDeviceDocs = await DeviceToken.find({
          userId: tech.userId,
          isActive: true,
        }).select("fcmToken").lean().catch(() => []);
        userDeviceDocs.forEach((d) => {
          if (d.fcmToken) rawTokens.push(d.fcmToken);
        });
      }
    }

    // 3. De-duplicate and validate
    const tokens = [...new Set(rawTokens)].filter(
      (t) => typeof t === "string" && t.trim().length > 10
    );

    if (!tokens.length) {
      console.warn(`[push] no FCM token for ${recipientType} ${recipientId}; push skipped`);
      return { success: true, skipped: true, reason: "no_fcm_token" };
    }

    const result = await sendFcmMulticast(tokens, payload, { recipientType });

    if (result?.skipped) {
      return { success: true, skipped: true, reason: result.reason || "fcm_not_configured" };
    }

    // 🧹 Prune tokens FCM rejected as PERMANENTLY invalid
    // DO NOT prune for temporary/config errors (project mismatch, quota, etc.)
    const permanentFailures = (result.failedTokens || [])
      .filter((f) => isPermanentTokenFailure(f.error))
      .map((f) => f.token)
      .filter(Boolean);

    const temporaryFailures = (result.failedTokens || [])
      .filter((f) => isTemporaryTokenFailure(f.error))
      .map((f) => ({ token: f.token, error: f.error }));

    if (permanentFailures.length) {
      await pruneInvalidTokens(recipientId, recipientType, permanentFailures).catch((e) =>
        console.warn(`⚠️ FCM token prune failed for ${recipientId}:`, e.message)
      );
      await Promise.all(permanentFailures.map((t) => deactivateTokenByValue(t))).catch(() => {});
    }

    if (temporaryFailures.length) {
      console.warn(
        `⚠️ FCM temporary/config failures (NOT pruning tokens): ${temporaryFailures.length}/${tokens.length}`,
        temporaryFailures.slice(0, 3).map((f) => f.error)
      );
    }

    if (result.success === false) {
      const allPermanent =
        (result.failedTokens?.length || 0) > 0 &&
        permanentFailures.length === result.failedTokens.length;
      return {
        success: false,
        error: result.error || "fcm_all_failed",
        retryable: result.retryable !== false && !allPermanent,
        permanentFailures: permanentFailures.length,
        temporaryFailures: temporaryFailures.length,
      };
    }

    return { success: true, ...result, permanentFailures: permanentFailures.length, temporaryFailures: temporaryFailures.length };
  } catch (error) {
    console.error("❌ Push notification error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Send socket notification (real-time)
 */
export const sendSocketNotification = (io, technicianId, event, data) => {
  try {
    if (!io) {
      console.warn("⚠️ Socket.io not initialized");
      return { success: false, message: "Socket.io not available" };
    }

    io.to(SOCKET_ROOMS.TECHNICIAN(technicianId)).emit(event, data);
    console.log(`🔌 Socket notification sent to Technician ${technicianId}:`, event);
    return { success: true, message: "Socket notification sent" };
  } catch (error) {
    console.error("❌ Socket notification error:", error.message);
    return { success: false, error: error.message };
  }
};

/* ============================================================
   🛡 DEDUPE CACHE — closes the "double-fire" match race
   Uses Redis for multi-instance safety with in-memory fallback
   ============================================================ */
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const IN_MEMORY_FALLBACK = new Map();
const FALLBACK_CLEANUP_INTERVAL = 60000;

async function alreadySent(broadcastId, technicianId, version = 1) {
  if (!broadcastId || !technicianId) return false;
  const key = `dedupe:jobnew:${broadcastId}:${version}:${technicianId}`;
  
  // Try Redis first (lazily connects on first use)
  try {
    const client = await getRedisClient();
    if (client) {
      const result = await client.set(key, '1', { NX: true, EX: Math.ceil(DEDUPE_WINDOW_MS / 1000) });
      return result === null; // null means key already existed
    }
  } catch (err) {
    console.warn('[Dedupe] Redis error, falling back to memory:', err.message);
  }
  
  // In-memory fallback
  if (IN_MEMORY_FALLBACK.has(key)) return true;
  IN_MEMORY_FALLBACK.set(key, Date.now());
  return false;
}

/**
 * Release a reservation when NOTHING was delivered. Without this, a failed
 * first attempt would suppress the outbox retry for the whole dedupe window.
 */
async function releaseDedupe(broadcastId, technicianId, version = 1) {
  if (!broadcastId || !technicianId) return;
  const key = `dedupe:jobnew:${broadcastId}:${version}:${technicianId}`;
  IN_MEMORY_FALLBACK.delete(key);
  try {
    const client = await getRedisClient();
    if (client) await client.del(key);
  } catch (err) {
    console.warn('[Dedupe] release failed:', err.message);
  }
}

// Fallback cleanup
setInterval(() => {
  const cutoff = Date.now() - DEDUPE_WINDOW_MS;
  for (const [key, ts] of IN_MEMORY_FALLBACK) {
    if (ts < cutoff) IN_MEMORY_FALLBACK.delete(key);
  }
}, FALLBACK_CLEANUP_INTERVAL).unref?.();

/**
 * Notify a single technician about a new job.
 *
 * Delivery contract:
 * - Dedupe is reserved BEFORE delivery and released if nothing was delivered,
 *   so a transient socket/FCM failure can be retried by the outbox.
 * - Socket and FCM are both attempted. Success means at least one transport
 *   delivered; `degraded` exposes socket-ok/push-failed.
 * - `options.deliverPush === false` is used by the legacy bulk path which
 *   sends one batched FCM call for all technicians.
 */
export const buildNewJobPushData = ({
  bookingId,
  serviceId,
  serviceName,
  location,
  expiresAt,
  bookingType,
  scheduledAt,
  slotLabel,
  tipAmountPaise,
  technicianAmountPaise,
} = {}) => {
  const idStr = String(bookingId || "");
  return {
    type: "new_job",
    bookingId: idStr,
    bookingCode: idStr ? idStr.slice(-6).toUpperCase() : "",
    serviceId: String(serviceId || ""),
    serviceName: String(serviceName || ""),
    location: String(location || ""),
    expiresAt: String(expiresAt || ""),
    bookingType: bookingType === "schedule" ? "schedule" : "instant",
    scheduledAt: String(scheduledAt || ""),
    slotLabel: String(slotLabel || ""),
    tipAmountPaise: String(Math.max(Number(tipAmountPaise) || 0, 0)),
    technicianAmountPaise: String(Math.max(Number(technicianAmountPaise) || 0, 0)),
  };
};

export const notifyTechnicianOfNewJob = async (io, technicianId, jobData, broadcast, options = {}) => {
  let deliverPush = options.deliverPush !== false;
  const isScheduled = jobData?.bookingType === "schedule" || Boolean(jobData?.scheduledAt);
  try {
    const activation = await checkTechnicianActivation(technicianId);
    if (!activation.isActive) {
      console.log(`⚠️ Skipped job:new for ineligible technician ${technicianId} (${activation.message})`);
      return { success: false, skipped: true, reason: activation.message };
    }

    const techProfile = await TechnicianProfile.findById(technicianId)
      .select("availability.isOnline userId notificationPreferences")
      .lean();
    if (!techProfile?.availability?.isOnline && !isScheduled) {
      console.log(`⚠️ Skipped job:new for offline technician ${technicianId}`);
      return { success: false, skipped: true, reason: "technician_offline" };
    }
    if (isScheduled && techProfile?.notificationPreferences?.scheduledOffersEnabled === false) {
      return { success: false, skipped: true, reason: "scheduled_offers_disabled" };
    }

    const jobDTO = toJobNewDTO(jobData, broadcast);
    const offerTitle = isScheduled ? "🗓 New Scheduled Job Available" : "🆕 New Job Available";
    const tipPaise = Math.max(Number(jobDTO.tipAmountPaise) || 0, 0);
    const tipSuffix = tipPaise > 0 ? ` · Tip ₹${(tipPaise / 100).toFixed(0)}` : "";
    const offerBody =
      (isScheduled
        ? `Scheduled ${jobDTO.serviceName || "service"}${jobDTO.slotLabel ? ` · ${jobDTO.slotLabel}` : ""}`
        : `New ${jobDTO.serviceName || "service"} job in your area`) + tipSuffix;

    if (await alreadySent(jobDTO.broadcastId, technicianId, jobDTO.version)) {
      console.log(`⚠️ Skipped duplicate job:new ${jobDTO.broadcastId} → tech ${technicianId}`);
      return { success: false, skipped: true, reason: "duplicate" };
    }

    // 1️⃣ Socket notification first (hot path)
    let socketDelivered = false;
    let socketError = null;
    if (io) {
      try {
        const userRoom = techProfile?.userId ? SOCKET_ROOMS.USER(techProfile.userId) : null;
        const techRoom = SOCKET_ROOMS.TECHNICIAN(technicianId);
        const hasLiveTarget =
          roomHasLiveSockets(io, techRoom) || roomHasLiveSockets(io, userRoom);

        // Technician sockets join BOTH rooms; union them so job:new is
        // delivered once per socket even when both rooms resolve to it.
        const jobTarget = userRoom
          ? io.to(userRoom).to(techRoom)
          : io.to(techRoom);
        jobTarget.emit(SOCKET_EVENTS.JOB_NEW, jobDTO);
        if (userRoom) {
          io.to(userRoom).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
            id: `job-${jobDTO.bookingId}`,
            type: "JOB_NEW",
            title: offerTitle,
            message: offerBody,
            bookingId: String(jobDTO.bookingId || ""),
            bookingType: jobDTO.bookingType,
            scheduledAt: jobDTO.scheduledAt,
            slotLabel: jobDTO.slotLabel,
            createdAt: new Date().toISOString(),
          });
        }
        socketDelivered = hasLiveTarget;
        if (hasLiveTarget) {
          console.log(`⚡ [JOB_NEW EMIT] Dispatched to Tech ${technicianId} (rooms: ${userRoom || "none"}, ${techRoom})`);
        } else {
          socketError = "no_live_socket";
          console.log(`📭 [JOB_NEW] No live socket for Tech ${technicianId}; relying on push/outbox retry`);
        }
      } catch (err) {
        socketError = err.message;
        console.warn(`⚠️ Socket emit failed for tech ${technicianId}:`, err.message);
      }
    } else {
      socketError = "socket_unavailable";
    }
    recordSocket(socketDelivered);
    const socketResult = socketDelivered
      ? { success: true, message: "Job alert emitted to live socket" }
      : { success: false, error: socketError };

    const prefs = techProfile?.notificationPreferences || {};
    if (isScheduled && deliverPush && !socketDelivered &&
        isScheduledQuietHours(new Date(), prefs.quietHoursStart, prefs.quietHoursEnd)) {
      const deferUntil = nextQuietHoursEnd(new Date(), prefs.quietHoursEnd);
      const autoCancelAtMs = options.autoCancelAt
        ? new Date(options.autoCancelAt).getTime()
        : NaN;
      // If quiet hours would outlast the booking's auto-cancel deadline,
      // delivering at quiet-hours end would be useless — notify now instead.
      if (!Number.isFinite(autoCancelAtMs) || deferUntil.getTime() < autoCancelAtMs) {
        await releaseDedupe(jobDTO.broadcastId, technicianId, jobDTO.version);
        console.log(`🌙 [JOB_NEW] Deferring push for tech ${technicianId} until quiet hours end`);
        return {
          success: false,
          skipped: true,
          deferUntil: deferUntil.toISOString(),
          reason: "quiet_hours",
          socket: socketResult,
        };
      }
      console.log(`🌙 [JOB_NEW] Bypassing quiet hours for tech ${technicianId} — auto-cancel precedes quiet-hours end`);
    }

    const cooldownMs = SCHEDULED_PUSH_COOLDOWN_MINUTES * 60 * 1000;
    if (isScheduled && deliverPush && !socketDelivered && cooldownMs > 0 &&
        broadcast?.lastPushedAt) {
      const lastPushedAt = new Date(broadcast.lastPushedAt).getTime();
      if (Number.isFinite(lastPushedAt) && Date.now() - lastPushedAt < cooldownMs) {
        return {
          success: false,
          skipped: true,
          reason: "push_cooldown",
          socket: socketResult,
        };
      }
    }

    // 2️⃣ FCM push (awaited so failures are visible to the outbox)
    let pushResult = null;
    if (deliverPush) {
      pushResult = await sendPushNotification(technicianId, {
        title: offerTitle,
        body: offerBody,
        data: buildNewJobPushData({
          bookingId: jobDTO.bookingId,
          serviceId: jobDTO.serviceId,
          serviceName: jobDTO.serviceName,
          location: jobDTO.address,
          expiresAt: jobData?.expiresAt || broadcast?.expiresAt || "",
          bookingType: jobDTO.bookingType,
          scheduledAt: jobDTO.scheduledAt,
          slotLabel: jobDTO.slotLabel,
          tipAmountPaise: jobDTO.tipAmountPaise,
          technicianAmountPaise: jobDTO.technicianAmountPaise,
        }),
      }, { recipientType: "technician" }).catch((err) => ({
        success: false,
        error: err.message,
      }));

      const pushDelivered = pushResult?.success === true && !pushResult?.skipped;
      const pushSkipped = pushResult?.skipped === true;
      recordPush({
        delivered: pushDelivered,
        skipped: pushSkipped,
        failed: !pushDelivered && !pushSkipped,
      });

      if (isScheduled && pushDelivered && broadcast?._id) {
        await JobBroadcast.updateOne(
          {
            _id: broadcast._id,
            status: "sent",
            ...(broadcast.version != null ? { version: broadcast.version } : {}),
          },
          {
            $set: {
              lastPushedAt: new Date(),
              lastPushedVersion: broadcast.version || 1,
            },
            $inc: { pushCount: 1 },
          }
        ).catch((err) => {
          console.warn(`[JOB_NEW] Failed to record push cooldown for ${broadcast._id}:`, err.message);
        });
      }

      if (!socketDelivered && !pushDelivered) {
        await releaseDedupe(jobDTO.broadcastId, technicianId, jobDTO.version);
        console.warn(`❌ [JOB_NEW] No transport delivered booking=${jobDTO.bookingId} tech=${technicianId}: ${pushResult?.error || pushResult?.reason || socketError}`);
        return {
          success: false,
          retryable: true,
          error: pushResult?.error || pushResult?.reason || socketError || "delivery_failed",
          socket: socketResult,
          push: pushResult,
        };
      }

      return {
        success: true,
        delivered: socketDelivered || pushDelivered,
        degraded: socketDelivered && !pushDelivered,
        socket: socketResult,
        push: pushResult,
      };
    }

    // Legacy batch path: socket must have succeeded; batch FCM is sent by caller.
    if (!socketDelivered) {
      await releaseDedupe(jobDTO.broadcastId, technicianId, jobDTO.version);
      return { success: false, retryable: true, error: socketError || "socket_unavailable", socket: socketResult };
    }
    return { success: true, delivered: true, socket: socketResult, push: null };
  } catch (error) {
    console.error(`❌ Error notifying technician ${technicianId}:`, error.message);
    return { success: false, retryable: true, error: error.message };
  }
};

/**
 * Batch-send push notifications across multiple recipients with a SINGLE DB query.
 */
export const sendPushNotificationBatch = async (recipientIds, payload, options = {}) => {
  if (!recipientIds?.length) return { success: true, count: 0 };
  const recipientType = options.recipientType || "technician";

  try {
    const stringIds = [...new Set(recipientIds.map(String).filter(Boolean))];
    const rawTokens = [];
    const lookupUserIds = new Set(stringIds);

    if (recipientType === "technician") {
      const techs = await TechnicianProfile.find({ _id: { $in: stringIds } })
        .select("fcmTokens userId")
        .lean()
        .catch(() => []);
      const techUserIds = [];
      for (const tech of techs) {
        if (Array.isArray(tech.fcmTokens)) rawTokens.push(...tech.fcmTokens);
        if (tech.userId) {
          const uid = String(tech.userId);
          lookupUserIds.add(uid);
          techUserIds.push(tech.userId);
        }
      }
      if (techUserIds.length) {
        const users = await User.find({ _id: { $in: techUserIds } })
          .select("fcmTokens")
          .lean()
          .catch(() => []);
        for (const u of users) {
          if (Array.isArray(u.fcmTokens)) rawTokens.push(...u.fcmTokens);
        }
      }
    } else {
      const users = await User.find({ _id: { $in: stringIds } })
        .select("fcmTokens")
        .lean()
        .catch(() => []);
      for (const u of users) {
        if (Array.isArray(u.fcmTokens)) rawTokens.push(...u.fcmTokens);
      }
    }

    // ⚡ Query DeviceToken across resolved User IDs (and raw recipientIds for legacy compatibility)
    const deviceDocs = await DeviceToken.find({
      userId: { $in: [...lookupUserIds] },
      isActive: true,
    }).select("userId fcmToken").lean().catch(() => []);

    for (const d of deviceDocs) {
      if (d?.fcmToken) rawTokens.push(d.fcmToken);
    }

    const tokens = [...new Set(rawTokens.filter(t => typeof t === "string" && t.trim().length > 10))];

    if (!tokens.length) {
      return { success: true, skipped: true, reason: "no_fcm_tokens" };
    }

    const result = await sendFcmMulticast(tokens, payload, { recipientType });
    return { success: true, count: tokens.length, ...result };
  } catch (err) {
    console.warn(`[sendPushNotificationBatch] Error for ${recipientType}s:`, err.message);
    return { success: false, error: err.message };
  }
};

/**
 * Broadcast new job to technicians — Socket FIRST, batch FCM in background
 */
export const broadcastJobToTechnicians = async (io, technicianIds, jobData, broadcastMap) => {
  try {
    const results = {
      socket: [],
    };

    // ⚡ 1. EMIT WEBSOCKETS IMMEDIATELY (Hot path < 10ms)
    await Promise.allSettled(
      technicianIds.map(async (technicianId) => {
        const broadcast = broadcastMap?.get(technicianId?.toString?.() || technicianId);
        const notifyResult = await notifyTechnicianOfNewJob(io, technicianId, jobData, broadcast, {
          // One batched FCM call below covers every technician.
          deliverPush: false,
        });
        results.socket.push({ technicianId, ...notifyResult });
      })
    );

    // ⚡ 2. BATCH FCM PUSH IN BACKGROUND (1 Query, Non-blocking)
    const batchTipPaise = Math.max(Number(jobData.tipAmountPaise) || 0, 0);
    const pushPayload = {
      title: jobData.bookingType === "schedule" ? "🗓 New Scheduled Job Available" : "🆕 New Job Available",
      body:
        (jobData.bookingType === "schedule"
          ? `Scheduled ${jobData.serviceName || "service"}${jobData.slotLabel ? ` · ${jobData.slotLabel}` : ""}`
          : `New ${jobData.serviceName || "service"} job in your area`) +
        (batchTipPaise > 0 ? ` · Tip ₹${(batchTipPaise / 100).toFixed(0)}` : ""),
      data: buildNewJobPushData({
        bookingId: jobData.bookingId,
        serviceId: jobData.serviceId,
        serviceName: jobData.serviceName,
        location: jobData.address,
        expiresAt: jobData.expiresAt,
        bookingType: jobData.bookingType,
        scheduledAt: jobData.scheduledAt,
        slotLabel: jobData.slotLabel,
        tipAmountPaise: batchTipPaise,
        technicianAmountPaise: jobData.technicianAmountPaise,
      }),
    };

    sendPushNotificationBatch(technicianIds, pushPayload, { recipientType: "technician" }).catch((e) =>
      console.warn("[broadcastJobToTechnicians] Background batch push error:", e.message)
    );

    const delivered = technicianIds.length;
    console.log(`✅ [BROADCAST COMPLETED] ${delivered} technicians notified via live Socket + background FCM`);
    return { success: true, results };
  } catch (error) {
    console.error("❌ Broadcast error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Notify customer about job acceptance (Socket + FCM Push + In-App DB)
 */
export const notifyCustomerJobAccepted = async (io, customerProfileId, jobData) => {
  try {
    console.log(`📱 Notifying Customer ${customerProfileId} - Job Accepted`);
    const bookingIdStr = String(jobData.bookingId?._id || jobData.bookingId || "");
    const techName = jobData.technicianName || "A technician";
    const userRoom = SOCKET_ROOMS.USER(customerProfileId);
    const custRoom = SOCKET_ROOMS.CUSTOMER(customerProfileId);

    const notificationPayload = {
      bookingId: bookingIdStr,
      technicianId: jobData.technicianId?.toString?.() || jobData.technicianId,
      status: jobData.status || "accepted",
      technicianName: techName,
      title: "Technician Assigned!",
      message: `${techName} has accepted your booking.`,
      timestamp: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    // 1️⃣ Socket notification FIRST (real-time hot path)
    if (io) {
      io.to(userRoom).emit(SOCKET_EVENTS.BOOKING_ACCEPTED, notificationPayload);
      io.to(userRoom).emit(SOCKET_EVENTS.JOB_ACCEPTED_NOTIFY, notificationPayload);
      io.to(userRoom).emit(SOCKET_EVENTS.BOOKING_STATUS_UPDATED, {
        ...notificationPayload,
        status: "accepted",
        statusLabel: "Technician assigned",
      });
      io.to(userRoom).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
        type: "BOOKING_ACCEPTED",
        title: "Technician Assigned!",
        message: `${techName} has accepted your booking.`,
        bookingId: bookingIdStr,
        createdAt: new Date().toISOString(),
      });

      // Legacy room support
      io.to(custRoom).emit(SOCKET_EVENTS.JOB_ACCEPTED_NOTIFY, notificationPayload);
      io.to(custRoom).emit(SOCKET_EVENTS.BOOKING_STATUS_UPDATED, {
        ...notificationPayload,
        status: "accepted",
        statusLabel: "Technician assigned",
      });
      // Admin dashboard live feed
      io.to(SOCKET_ROOMS.ADMIN_DASHBOARD).emit(SOCKET_EVENTS.BOOKING_ACCEPTED, notificationPayload);
      console.log(`⚡ [BOOKING_ACCEPTED EMIT] Emitted to Customer ${customerProfileId} (rooms: ${userRoom}, ${custRoom})`);
    }

    // 2️⃣ Persistent Notification in MongoDB (Layer A)
    Notification.create({
      recipientId: customerProfileId,
      recipientType: "customer",
      eventType: "BOOKING_ACCEPTED",
      title: "Technician Assigned!",
      body: `${techName} has accepted your booking.`,
      data: {
        bookingId: bookingIdStr,
        technicianId: String(jobData.technicianId || ""),
      },
      category: "booking",
      sourceType: "Booking",
      sourceId: bookingIdStr,
    }).catch((e) => console.warn("Failed to create in-app notification for booking acceptance:", e.message));

    // 3️⃣ FCM Push notification in background
    sendPushNotification(
      customerProfileId,
      {
        title: "Technician Assigned!",
        body: `${techName} has accepted your booking.`,
        data: {
          type: "job_accepted",
          bookingId: bookingIdStr,
        },
      },
      { recipientType: "customer" }
    ).catch((e) => console.warn("Failed to dispatch customer FCM push:", e.message));

    return { success: true, message: "Customer notified via Socket, Push & In-App" };
  } catch (error) {
    console.error("❌ Customer notification error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Notify other technicians that job was taken
 */
export const notifyJobTaken = (io, technicianIds, bookingId) => {
  try {
    if (!io) return { success: false, message: "Socket.io not available" };

    technicianIds.forEach((technicianId) => {
      io.to(SOCKET_ROOMS.TECHNICIAN(technicianId)).emit(SOCKET_EVENTS.JOB_TAKEN, {
        bookingId: String(bookingId),
        message: "This job has been accepted by another technician",
        timestamp: new Date(),
      });
    });

    console.log(`✅ Notified ${technicianIds.length} technicians - Job taken`);
    return { success: true };
  } catch (error) {
    console.error("❌ Job taken notification error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Notify a technician with reliable fallback (Socket -> Push -> SMS).
 */
export const notifyTechnicianWithFallback = async (io, technicianId, payload, critical = false) => {
  try {
    const { event, data, pushTitle, pushBody, smsMessage } = payload;
    let delivered = false;

    // 1️⃣ Try Socket Notification
    if (io) {
      try {
        await new Promise((resolve) => {
          io.to(SOCKET_ROOMS.TECHNICIAN(technicianId)).emit(event, data, () => {
            delivered = true;
            resolve();
          });
          setTimeout(() => {
            if (!delivered) resolve();
          }, 500).unref?.();
        });
        if (delivered) console.log(`✅ [ReliableNotify] Socket delivered to Tech ${technicianId}`);
      } catch (socketErr) {
        console.warn(`🕒 [ReliableNotify] Socket failed for Tech ${technicianId}`);
      }
    }

    if (delivered) return { success: true, via: "socket" };

    // 2️⃣ Fallback to Firebase Push
    await sendPushNotification(
      technicianId,
      {
        title: pushTitle || "RightTouch Update",
        body: pushBody || "You have a new update",
        data: { ...data, type: event },
      },
      { recipientType: "technician" }
    );

    return { success: true, via: "push" };
  } catch (error) {
    console.error("❌ Reliable notification error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Welcome notification on first signup / login.
 * Delivers live Socket.IO event + FCM push (best-effort; never blocks auth).
 * In-app DB rows are intentionally skipped so repeated logins don't spam the feed.
 */
export const sendWelcomeNotification = async ({
  userId,
  role = "Customer",
  isNewSignup = true,
  userName = "",
  technicianProfileId = null,
} = {}) => {
  try {
    if (!userId) return { success: false, reason: "missing_userId" };

    const normalizedRole = String(role || "Customer").toLowerCase();
    const recipientType =
      normalizedRole === "admin" || normalizedRole === "owner"
        ? "admin"
        : normalizedRole === "technician"
        ? "technician"
        : "customer";

    const greeting = userName ? `, ${userName}` : "";
    const title = isNewSignup ? "Welcome to RightTouch! 🎉" : "Welcome back! 👋";
    const body = isNewSignup
      ? `Welcome to the RightTouch family${greeting}. Your service is our priority!`
      : `Welcome back${greeting}. Great to see you again!`;
    const eventType = isNewSignup ? "WELCOME_SIGNUP" : "WELCOME_LOGIN";

    // 1. Real-time Socket.IO emit
    const io = getIo();
    if (io) {
      io.to(SOCKET_ROOMS.USER(userId)).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
        type: eventType,
        title,
        message: body,
        body,
        createdAt: new Date().toISOString(),
      });
    }

    // 2. FCM push (fire-and-forget so auth responses stay fast).
    // Technician pushes resolve via profile id (legacy token arrays) and the
    // profile's userId (DeviceToken rows), so prefer it when available.
    const pushRecipientId =
      normalizedRole === "technician" ? technicianProfileId || userId : userId;

    sendPushNotification(
      pushRecipientId,
      {
        title,
        body,
        data: {
          type: "welcome",
          route: "/notifications",
        },
      },
      { recipientType }
    ).catch((e) => console.warn("Failed to dispatch welcome push:", e.message));

    return { success: true };
  } catch (err) {
    console.warn("sendWelcomeNotification warning:", err.message);
    return { success: false, error: err.message };
  }
};
