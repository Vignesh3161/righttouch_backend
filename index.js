// Load environment variables before importing any module that reads process.env
// at module scope (JWT config, timezone, mail transport, payment TTL, etc.).
import "dotenv/config";

import express from "express";
import mongoose from "mongoose";
import { apiEnvelope, apiNotFound, apiErrorHandler } from "./Middleware/apiEnvelope.js";
import { ok, fail } from "./Utils/apiResponse.js";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createServer } from "http";
import { Server } from "socket.io";
import { SOCKET_EVENTS, SOCKET_ROOMS } from "./Utils/socketConstants.js";
import { createAdapter } from "@socket.io/redis-adapter";
import { createClient } from "redis";

// 🔴 Redis Socket.IO Adapter (multi-server support)
// Initialized lazily; if Redis unavailable, runs single-node with warning.
let redisPubClient = null;
let redisSubClient = null;
const initRedisAdapter = async (io) => {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  try {
    redisPubClient = createClient({ url: redisUrl, socket: { connectTimeout: 10000 } });
    redisSubClient = redisPubClient.duplicate();
    // node-redis emits 'error' on network issues; without listeners Node crashes.
    redisPubClient.on("error", (err) => console.warn(`[Redis adapter] pub client: ${err.message}`));
    redisSubClient.on("error", (err) => console.warn(`[Redis adapter] sub client: ${err.message}`));
    // node-redis keeps retrying forever when Redis is unreachable, so a bare
    // `await connect()` never settles and boot stopped here: background
    // workers (booking outbox, offer dispatch, crons) never started. Give up
    // after a few seconds and run single-node instead.
    const ADAPTER_CONNECT_TIMEOUT_MS = 5000;
    let connectTimer = null;
    try {
      await Promise.race([
        Promise.all([redisPubClient.connect(), redisSubClient.connect()]),
        new Promise((_, reject) => {
          connectTimer = setTimeout(
            () => reject(new Error(`no connection within ${ADAPTER_CONNECT_TIMEOUT_MS / 1000}s`)),
            ADAPTER_CONNECT_TIMEOUT_MS
          );
        }),
      ]);
    } catch (connectErr) {
      // Stop the background reconnect loop of both clients.
      await Promise.allSettled([redisPubClient.disconnect(), redisSubClient.disconnect()]);
      throw connectErr;
    } finally {
      clearTimeout(connectTimer);
    }
    io.adapter(createAdapter(redisPubClient, redisSubClient));
    console.log("🔴 Redis Socket.IO adapter connected — multi-server pub/sub enabled");
    console.warn("⚠️ Presence/rate-limit maps remain per-process: single-session kick and socket budgets are best-effort across replicas until moved to a shared store.");
  } catch (err) {
    console.warn(`⚠️ Redis adapter unavailable (${err.message}) — running single-node`);
    redisPubClient = null;
    redisSubClient = null;
  }
};

import { socketAuth } from "./Middleware/socketAuth.js";
import { Auth, authorizeRoles } from "./Middleware/Auth.js";
import isTechnician from "./Middleware/isTechnician.js";
import { createHandshakeLimiter } from "./Middleware/socketRateLimiter.js";
import { startSocketMetricsLogger, recordLocationDrop } from "./Utils/socketMetrics.js";
import TechnicianProfile from "./Schemas/TechnicianProfile.js";
import { setIo } from "./Utils/ioAccess.js";
import { getGpsState, normalizeCoordinates } from "./Utils/locationConfig.js";
import { getTechLastPing } from "./Utils/technicianGeo.js";
import { writeAuditLog } from "./Utils/audit.js";

/* ================= ROUTE IMPORTS ================= */
// Admin Route Imports
import adminWalletRoutes from "./Routes/adminWalletRoutes.js";
import supportContactRoutes from "./Routes/supportContactRoutes.js";
import adminKycRoutes from "./Routes/adminKycRoutes.js";
import adminPaymentRoutes from "./Routes/adminPaymentRoutes.js";
import operationalCityRoutes from "./Routes/operationalCityRoutes.js";
import adminTechnicianDistrictRoutes from "./Routes/adminTechnicianDistrictRoutes.js";
import adminZoneRoutes from "./Routes/adminZones.js";
import adminPermissionRoutes from "./Routes/adminPermissionRoutes.js";
import adminOverviewRoutes from "./Routes/adminOverviewRoutes.js";
import adminExportRoutes from "./Routes/adminExportRoutes.js";
import adminUserRoutes from "./Routes/adminUserRoutes.js";
import adminProductDashboardRoutes from "./Routes/adminProductDashboardRoutes.js";
import adminServiceAvailabilityRoutes from "./Routes/adminServiceAvailabilityRoutes.js";
import adminServiceRoutes from "./Routes/adminServiceRoutes.js";
import adminZoneGeofenceRoutes from "./Routes/adminZoneGeofenceRoutes.js";
import adminRefundsRoutes from "./Routes/adminRefunds.js";
import adminPenaltyRoutes from "./Routes/adminPenaltyRoutes.js";
import adminScheduledPoolRoutes from "./Routes/adminScheduledPool.js";
import cancellationRoutes from "./Routes/cancellationRoutes.js";
import adminQuotationRoutes from "./Routes/adminQuotationRoutes.js";
import telephonyRoutes from "./Routes/telephony.js";

// Technician Route Imports
import TechnicianRoutes from "./Routes/technician.js";
import adminSkillRequestRoutes from "./Routes/adminSkillRequestRoutes.js";
import technicianWalletRoutes from "./Routes/technicianWalletRoutes.js";
import technicianRefundsRoutes from "./Routes/technicianRefunds.js";

// Customer / User Route Imports
import UserRoutes from "./Routes/User.js";
import AddressRoutes from "./Routes/address.js";
import customerPaymentsRoutes from "./Routes/customerPayments.js";
import userZoneRoutes from "./Routes/userZones.js";
import userReportsRoutes from "./Routes/userReports.js";
import { dropLegacyRefundIndex } from "./Utils/refundIndexMigration.js";
import productQuoteRoutes from "./Routes/productQuoteRoutes.js";

// Shared / System Route Imports
import { adminFinanceRoutes, technicianFinanceRoutes } from "./Routes/financeRoutes.js";
import { customerRewardRoutes, adminRewardRoutes } from "./Routes/rewardRoutes.js";
import { makePermissionRouter } from "./Routes/permissionRoutes.js";
import { makeDeviceRouter } from "./Routes/deviceRoutes.js";
import notificationRoutes from "./Routes/notificationRoutes.js";
import adminDispatchRoutes from "./Routes/adminDispatchRoutes.js";
import platformConfigRoutes from "./Routes/platformConfigRoutes.js";
import warrantyClaimRoutes from "./Routes/warrantyClaimRoutes.js";

// 🛡 SINGLE ACTIVE SESSION registry (module scope — Socket Analysis Fix #9)
const activeSocketByUser = new Map(); // userId -> socket.id
// NOTE: single-session + the limiters below are per-process. The Redis adapter
// fans out emits cross-server, but presence/buckets don't — with ≥2 replicas
// the same user can hold one socket per replica and budgets multiply by N.
// Full multi-server presence needs a shared store (Redis); see socketRateLimiter.

// 📍 Tech-location budget shared across reconnects (module scope, NOT per-socket).
// 1 ping / 5s == 12/min. Keyed by techProfileId so connectionStateRecovery or a
// reconnect can't reset the budget. Swept by ONE global timer (not per-socket).
const TECH_LOC_LIMIT = { max: 12, windowMs: 60000 };
const techLocationBuckets = new Map(); // techProfileId -> number[] (timestamps)
setInterval(() => {
  const cutoff = Date.now() - TECH_LOC_LIMIT.windowMs;
  for (const [techId, stamps] of techLocationBuckets) {
    const kept = stamps.filter((t) => t > cutoff);
    if (kept.length) techLocationBuckets.set(techId, kept);
    else techLocationBuckets.delete(techId);
  }
}, 60000).unref?.();

const checkTechLocationBudget = (techProfileId) => {
  const now = Date.now();
  const stamps = (techLocationBuckets.get(techProfileId) || []).filter(
    (t) => now - t < TECH_LOC_LIMIT.windowMs
  );
  if (stamps.length >= TECH_LOC_LIMIT.max) {
    recordLocationDrop();
    return false;
  }
  stamps.push(now);
  techLocationBuckets.set(techProfileId, stamps);
  return true;
};

const App = express();

App.use(apiEnvelope);

// Express 5-safe sanitizers (mutate objects in place; do not reassign req.query)
const sanitizeNoSqlPayload = (value) => {
  if (!value || typeof value !== "object") return;

  if (Array.isArray(value)) {
    value.forEach((item) => sanitizeNoSqlPayload(item));
    return;
  }

  for (const key of Object.keys(value)) {
    const shouldDropKey = key.startsWith("$") || key.includes(".");
    if (shouldDropKey) {
      delete value[key];
      continue;
    }
    sanitizeNoSqlPayload(value[key]);
  }
};

// 🔒 Input handling policy: we ONLY strip NoSQL-prototype keys ($ / dotted).
// We deliberately do NOT blanket HTML-escape every request string — that silently
// corrupts legitimate data (names, notes, addresses, product descriptions that
// contain "<" or ">") and is not real XSS protection. Output encoding must be
// context-aware and is the responsibility of the rendering/client layer. The
// verify() hook above captures req.rawBody BEFORE any mutation so webhook HMACs
// remain valid.

// Global Middlewares (None - consolidated downstream)

// E5: with credentials:true, origin:true reflects ANY origin. Outside
// development an empty ALLOWED_ORIGINS now fails closed for browsers; native
// apps send no Origin header and are unaffected. Set ALLOWED_ORIGINS to the
// admin dashboard origin(s).
const allowedOriginsArray = () => {
  const raw = process.env.ALLOWED_ORIGINS;
  if (!raw || !raw.trim()) {
    if ((process.env.NODE_ENV || "development") === "development") return true;
    console.warn("[CORS] ALLOWED_ORIGINS is empty — browser origins are refused. Set it to the admin dashboard origin.");
    return false;
  }
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
};

App.use(cors({
  origin: allowedOriginsArray(),
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "x-request-id",
    "x-rtb-fingerprint-id",
    "x-new-token",
    "Cache-Control",
    "Pragma",
  ],
  exposedHeaders: ["x-new-token", "x-rtb-fingerprint-id", "request-id", "x-request-id", "Content-Disposition"],
  optionsSuccessStatus: 204,
}));
App.use(helmet({
  contentSecurityPolicy: false,
}));

// 🔒 Security Hardening - Apply globally

App.use((req, res, next) => {
  // NOTE: req.body is NOT parsed yet at this point (express.json runs later).
  // Params and query are already populated, so they are sanitized here;
  // body sanitization is re-applied AFTER the JSON parser below.
  sanitizeNoSqlPayload(req.params);
  sanitizeNoSqlPayload(req.query);

  next();
});

// Rate limiting is applied below via `generalLimiter` (with trust-proxy-aware req.ip).

// MongoDB Connection (Moved downstream)

// Socket.IO Setup with HTTP Server
const httpServer = createServer(App);
// Ensure req.ip works behind proxies (Render/Nginx/etc.)
// Set TRUST_PROXY=true/1 in production if you're behind a reverse proxy.
const trustProxyEnv = process.env.TRUST_PROXY;
const trustProxy =
  typeof trustProxyEnv === "string"
    ? (/^\d+$/.test(trustProxyEnv.trim()) ? Number(trustProxyEnv.trim()) : trustProxyEnv.trim() === "true")
    : (process.env.NODE_ENV === "production" ? 1 : false);
App.set("trust proxy", trustProxy);

// 🔌 Initialize Socket.IO
// Socket Analysis Fix #2/B1.4: restrict browser-origin handshakes via env.
// Fix #6/B2.2-B4.6: connection-state recovery for short disconnects +
// a tight 500KB payload cap (DTOs are small; the 1MB default kills slow 2G
// clients on large payloads).
const allowedOrigins = () => {
  const raw = process.env.ALLOWED_ORIGINS;
  // E5: same fail-closed rule as HTTP CORS (native clients send no Origin).
  if (!raw || !raw.trim()) return (process.env.NODE_ENV || "development") === "development";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
};

const io = new Server(httpServer, {
  cors: { origin: allowedOrigins(), credentials: true },
  connectionStateRecovery: {
    // Replays missed events for short disconnects (tunnel/elevator/app-switch)
    maxDisconnectionDuration: 2 * 60 * 1000,
    // keep middlewares running on recovery so socket.user is re-attached
    skipMiddlewares: false,
  },
  maxHttpBufferSize: 5e5, // 500 KB
});

// 🔌 Hand the io instance to background workers (crons, auto-payout) —
// consumed lazily via getIo() to avoid circular imports.
setIo(io);

// 🛡 Handshake rate limiter MUST run before auth: a flood of junk tokens
// never reaches jwt.verify (Socket Analysis B1.3).
io.use(createHandshakeLimiter({ max: 20, windowMs: 60000 }));

// Socket.IO Middleware & Connection Handler
io.use(socketAuth);

io.on(SOCKET_EVENTS.CONNECTION, (socket) => {
  const userId = socket.user?.userId;
  const role = socket.user?.role;
  const techProfileId = socket.user?.technicianProfileId;

  console.log(`🔌 [SOCKET CONNECTED] SocketID: ${socket.id} (User: ${userId}, Role: ${role}, TechProfile: ${techProfileId})`);

  // 🏠 Standardized User & Role Rooms — ALWAYS use userId
  if (userId) {
    socket.join(SOCKET_ROOMS.USER(userId));
    if (role) {
      socket.join(SOCKET_ROOMS.ROLE(role));
    }
    // Backward compatibility: customer_{userId}
    socket.join(SOCKET_ROOMS.CUSTOMER(userId));
    console.log(`🏠 [USER ROOMS] Joined: user:${userId}, role:${role?.toLowerCase()}`);
  }

  if (role === "Technician" && techProfileId) {
    // Technician operational room — uses techProfileId
    socket.join(SOCKET_ROOMS.TECH(techProfileId));
    socket.join(SOCKET_ROOMS.TECHNICIAN(techProfileId));
    // DO NOT join user_{techProfileId} — causes ID confusion
    console.log(`🏠 [TECH ROOM] Joined: technician_${techProfileId}`);

    TechnicianProfile.findById(techProfileId)
      .select("availability location locationUpdatedAt")
      .lean()
      .then(async (profile) => {
        if (!profile?.availability?.isOnline) return;
        const redisPingMs = await getTechLastPing(techProfileId);
        const gps = getGpsState(profile, "BROADCAST", redisPingMs);
        if (gps.valid && gps.fresh) return;
        socket.emit(SOCKET_EVENTS.TECH_LOCATION_REQUIRED, {
          code: gps.valid ? "GPS_STALE" : "GPS_REQUIRED",
          reason: gps.reason,
          ageSeconds: gps.ageSeconds,
          thresholdSeconds: gps.thresholdSeconds,
        });
      })
      .catch(() => {});
  }

  // Admin/Owner/Finance_Approver dashboard feed (only staff roles ever see it).
  if (["Admin", "Owner", "Finance_Approver", "finance_approver"].includes(role)) {
    socket.join(SOCKET_ROOMS.ADMIN_DASHBOARD);
    socket.join(SOCKET_ROOMS.ADMIN_ROOM);
    socket.join(SOCKET_ROOMS.ADMIN);
  }
  if (["Owner", "Finance_Approver", "finance_approver"].includes(role)) {
    socket.join(SOCKET_ROOMS.APPROVALS_OWNER);
  }

  // 🔍 DIAGNOSTIC: Verify room membership
  setImmediate(() => {
    const rooms = Array.from(socket.rooms);
    console.log(`🔍 [SOCKET ROOMS] ${socket.id} (User: ${userId}, TechProfile: ${techProfileId}) joined:`, rooms);
    
    if (role === "Technician" && techProfileId) {
      const inTechRoom = rooms.includes(`technician_${techProfileId}`);
      const inUserRoom = rooms.includes(`user:${userId}`);
      const inWrongUserRoom = rooms.includes(`user:${techProfileId}`);
      
      if (!inTechRoom) console.error(`❌ [ROOM VERIFY] Missing technician_${techProfileId}`);
      if (!inUserRoom) console.error(`❌ [ROOM VERIFY] Missing user:${userId}`);
      if (inWrongUserRoom) console.warn(`⚠️ [ROOM VERIFY] Incorrectly in user:${techProfileId}`);
    }
  });

  // 🛡 SINGLE ACTIVE SESSION (Socket Analysis Fix #9 / B3.4):
  // one user = one live socket. A new device silently kicks the older one so
  // job alerts / job_taken are never delivered twice.
  // NOTE: reconnection recovery resumes the SAME socket.id, so this only
  // fires on genuine multi-device connections.
  if (userId) {
    const previousSocketId = activeSocketByUser.get(userId);
    if (previousSocketId && previousSocketId !== socket.id) {
      const previousSocket = io.sockets.sockets.get(previousSocketId);
      previousSocket?.emit(SOCKET_EVENTS.SESSION_REPLACED, {
        message: "You have connected from another device.",
      });
      previousSocket?.disconnect(true);
      console.log(`🔁 User ${userId} replaced old socket ${previousSocketId}`);
    }
    activeSocketByUser.set(userId, socket.id);
  }

  // 🛡 RATE LIMITER for Socket Events (simple memory-based)
  const socketRateLimit = new Map();
  const checkRateLimit = (event, limit = 10, windowMs = 1000) => {
    const key = `${socket.id}:${event}`;
    const now = Date.now();
    const timestamps = (socketRateLimit.get(key) || []).filter(t => now - t < windowMs);
    if (timestamps.length >= limit) return false;
    timestamps.push(now);
    socketRateLimit.set(key, timestamps);
    return true;
  };

  // 📍 Location Update Listener (Real-time)
  // Budget is per-tech (module-scope) so reconnects can't reset it, and every
  // drop is acked (the old socket.use() layer dropped silently, hanging
  // client emit(..., ack) until timeout → retry storms).
  socket.on(SOCKET_EVENTS.TECH_LOCATION_UPDATE, async (data, ack) => {
    try {
      if (role !== "Technician" || !techProfileId) return;

      // Rate limit protection - Prevent spamming DB updates (1/5s, 12/min)
      if (!checkTechLocationBudget(techProfileId)) {
        return ack?.({ success: false, throttled: true, retryAfterMs: 5000, message: "Too frequent updates" });
      }

      const coords = normalizeCoordinates(data?.latitude, data?.longitude, {
        accuracy: data?.accuracy,
        isMocked: data?.isMocked,
      });
      if (!coords.valid) {
        if (coords.reason === "MOCK_GPS_DETECTED") {
          await writeAuditLog({
            actor: userId || techProfileId,
            actorRole: "Technician",
            action: "MOCK_GPS_DETECTED",
            targetType: "TechnicianProfile",
            targetId: techProfileId,
            reason: "Mock GPS location rejected on socket ping",
            metadata: { latitude: data?.latitude, longitude: data?.longitude, accuracy: data?.accuracy ?? null },
          }).catch(() => {});
        }
        return ack?.({
          success: false,
          code: coords.reason || "INVALID_COORDINATES",
          message:
            coords.reason === "GPS_INACCURATE"
              ? "GPS accuracy is too low"
              : coords.reason === "MOCK_GPS_DETECTED"
                ? "Mock GPS locations are not permitted"
                : "Invalid coordinates",
          accuracy: coords.accuracy ?? null,
        });
      }

      const result = await handleLocationUpdate(
        techProfileId,
        coords.latitude,
        coords.longitude,
        io,
        "socket",
        { accuracy: coords.accuracy, isMocked: data?.isMocked, capturedAt: data?.capturedAt }
      );

      // ✅ ACK support back to client
      ack?.({ success: true, ...result });
    } catch (err) {
      console.error("Socket Location Update Error:", err.message);
      ack?.({ success: false, message: err.message });
    }
  });

  // 📋 Job Fetch Listener (Real-time) — Socket Analysis Fix #5 (B3.2):
  // rate-limited per socket + cursor-based "unchanged" short-circuit so
  // poll-heavy clients stop paying 3 queries + 3 populates per poll.
  socket.on(SOCKET_EVENTS.TECH_GET_JOBS, async (data, ack) => {
    try {
      if (role !== "Technician" || !techProfileId) {
        return ack?.({ success: false, message: "Unauthorized" });
      }

      // sockets sometimes call emit() with only the ack callback
      if (typeof data === "function") {
        ack = data;
        data = {};
      }
      const payload = data || {};

      if (checkRateLimit(SOCKET_EVENTS.TECH_GET_JOBS, 1, 3000) === false) {
        return ack?.({ success: false, throttled: true, retryAfterMs: 3000 });
      }

      if (payload?.latitude != null && payload?.longitude != null) {
        const coords = normalizeCoordinates(payload.latitude, payload.longitude, {
          accuracy: payload?.accuracy,
          isMocked: payload?.isMocked,
        });
        if (coords.valid && checkTechLocationBudget(techProfileId)) {
          await handleLocationUpdate(
            techProfileId,
            coords.latitude,
            coords.longitude,
            io,
            "socket",
            {
              accuracy: coords.accuracy,
              isMocked: payload?.isMocked,
              forceMatching: payload?.forceRefresh === true,
              capturedAt: payload?.capturedAt,
              // A forced refresh still waits so its answer includes new offers.
              deferMatching: payload?.forceRefresh !== true,
            }
          ).catch(() => {});
        }
      }

      // Cursor short-circuit: if the client's `since` is >= the tech's
      // lastJobsChangeAt, nothing changed — answer without the heavy query.
      let latestVersion = 0;
      try {
        const tech = await TechnicianProfile.findById(techProfileId)
          .select("lastJobsChangeAt")
          .lean();
        latestVersion = tech?.lastJobsChangeAt ? new Date(tech.lastJobsChangeAt).getTime() : 0;
      } catch (err) {
        console.error("Socket Get Jobs cursor read error:", err.message);
      }

      const since = Number(payload?.since) || 0;
      const forceRefresh = payload?.forceRefresh === true;
      if (!forceRefresh && since >= latestVersion && latestVersion > 0) {
        // NOTHING CHANGED — no heavy query, no emit. The ack tells the client
        // to back off; clients should prefer the technician:jobs_changed push
        // and call get_jobs only when the push fires (or on connect/foreground).
        return ack?.({ success: true, unchanged: true, count: 0, latestVersion });
      }

      const { jobs, meta } = await fetchTechnicianJobsFeed(techProfileId);
      // Structured payload keeps older clients working (they read `jobs` from
      // a map) while exposing explicit blocked/coverage metadata to new ones.
      socket.emit(SOCKET_EVENTS.TECH_JOBS_LIST, {
        jobs,
        meta,
        latestVersion,
        forceRefresh,
      });

      // ✅ ACK support
      ack?.({
        success: true,
        unchanged: false,
        count: jobs.length,
        latestVersion,
        meta,
      });
    } catch (err) {
      console.error("Socket Get Jobs Error:", err.message);
      ack?.({ success: false, message: err.message });
    }
  });

  socket.on(SOCKET_EVENTS.DISCONNECT, () => {
    console.log(`🔌 Disconnected: ${socket.id}`);
    socketRateLimit.clear();

    // release single-active-session slot
    if (userId && activeSocketByUser.get(userId) === socket.id) {
      activeSocketByUser.delete(userId);
    }
  });

  socket.on(SOCKET_EVENTS.ERROR, (err) => {
    console.error(`🚨 Socket error on ${socket.id}:`, err?.message || err);
  });
});

// 🛰 Standardized /realtime namespace (JWT handshake, room isolation, server-emit only)
const realtimeNs = io.of("/realtime");
realtimeNs.use(createHandshakeLimiter({ max: 20, windowMs: 60000 }));
realtimeNs.use(socketAuth);
realtimeNs.on(SOCKET_EVENTS.CONNECTION, (socket) => {
  const userId = socket.user?.userId;
  const role = socket.user?.role;
  const techProfileId = socket.user?.technicianProfileId;
  const rtRateMap = new Map();

  const allowRtEvent = (event, limit = 15, windowMs = 1000) => {
    const now = Date.now();
    const list = (rtRateMap.get(event) || []).filter((t) => now - t < windowMs);
    if (list.length >= limit) return false;
    list.push(now);
    rtRateMap.set(event, list);
    return true;
  };

  if (userId) socket.join(SOCKET_ROOMS.USER(userId));
  if (role) socket.join(SOCKET_ROOMS.ROLE(role));
  if (role === "Technician" && techProfileId) socket.join(SOCKET_ROOMS.TECH(techProfileId));
  if (["Owner", "Finance_Approver", "finance_approver"].includes(role)) {
    socket.join(SOCKET_ROOMS.APPROVALS_OWNER);
  }

  socket.on("complaint:join", async (payload, ack) => {
    if (!allowRtEvent("complaint:join")) {
      return ack?.({ success: false, message: "Rate limit exceeded" });
    }
    const reportId = payload?.reportId;
    if (!reportId || !mongoose.Types.ObjectId.isValid(reportId)) {
      return ack?.({ success: false, message: "Invalid reportId" });
    }
    const ReportModel = (await import("./Schemas/Report.js")).default;
    const r = await ReportModel.findById(reportId)
      .select("customerId technicianId reporterId")
      .lean();
    if (!r) return ack?.({ success: false, message: "Complaint not found" });

    const isStaff = ["admin", "owner", "finance_approver"].includes(String(role || "").toLowerCase());
    const isParticipant =
      String(r.customerId) === String(userId) ||
      (techProfileId && String(r.technicianId) === String(techProfileId)) ||
      String(r.reporterId) === String(userId);
    if (!isStaff && !isParticipant) {
      return ack?.({ success: false, message: "Access denied" });
    }
    socket.join(SOCKET_ROOMS.COMPLAINT(reportId));
    return ack?.({ success: true, room: SOCKET_ROOMS.COMPLAINT(reportId) });
  });

  socket.onAny((eventName, _payload, ack) => {
    if (eventName !== "complaint:join") {
      if (typeof ack === "function") {
        ack({ success: false, message: "Server-emit only namespace: use REST APIs for mutations" });
      }
    }
  });

  socket.on(SOCKET_EVENTS.DISCONNECT, () => {
    rtRateMap.clear();
  });
});

import { handleLocationUpdate } from "./Utils/technicianLocation.js";
import { fetchTechnicianJobsFeed } from "./Utils/technicianJobFetch.js";
import { initBookingCrons } from "./Utils/bookingCron.js";
import { initPaymentCrons } from "./Utils/paymentCrons.js";
import { validateFcmConfig } from "./Utils/firebase.js";
import { startDispatchWorker, stopDispatchWorker } from "./Utils/dispatchQueue.js";
import { startBookingOutboxWorker, stopBookingOutboxWorker } from "./Utils/bookingOutboxWorker.js";
import { startTechnicianPresenceSweeper, stopTechnicianPresenceSweeper } from "./Utils/technicianPresenceSweeper.js";
import { getBroadcastMetrics } from "./Utils/broadcastMetrics.js";
import { pruneStaleGeoMembers } from "./Utils/technicianGeo.js";
import { withCronLock } from "./Utils/cronLock.js";
import { startAttemptExpirySweeper, stopAttemptExpirySweeper } from "./Utils/attemptExpirySweeper.js";
import { startPaymentNotificationWorker, stopPaymentNotificationWorker } from "./Utils/paymentNotificationWorker.js";
import { processQuotationDeliveries } from "./Services/quotationDeliveryService.js";
import { expireQuotations } from "./Services/quotationService.js";
import { startNotificationWorker, stopNotificationWorker } from "./Utils/notificationWorker.js";
import { validateSecrets } from "./Utils/secretValidation.js";
import { enforceTransactionSupport } from "./Utils/mongoTransactions.js";
import { assertScheduleSlotBootConfig } from "./Utils/schedulingConfig.js";
import { initSlotConfig } from "./Utils/slotConfig.js";
import { initGstConfig } from "./Utils/gstConfig.js";

// Middleware to attach io to all requests
App.use((req, res, next) => {
  req.io = io;
  next();
});

// NOTE: Background workers/crons are intentionally NOT started here.
// They must wait for the MongoDB connection to be ready — otherwise
// Mongoose buffers every operation for 10s and floods the log with
// "buffering timed out after 10000ms" errors. See startBackgroundWorkers() below.

// ✅ Single JSON parser with rawBody capture (needed for payment webhooks)

App.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf?.toString("utf8");
    },
  })
);

// 🔒 Body sanitization — MUST run after express.json() so req.body exists.
// Only NoSQL-prototype keys are stripped; values are left intact.
App.use((req, res, next) => {
  sanitizeNoSqlPayload(req.body);
  next();
});

// 🔒 General API Rate Limiter (applies to all routes)
//
// H3: the limiter key MUST be Express's `req.ip` — never a hand-parsed
// X-Forwarded-For. `req.ip` already resolves the client address through the
// configured `trust proxy` hop count, so a client cannot evade limits by
// spoofing forwarded headers when the app is directly exposed, and legitimate
// proxy chains keep working once TRUST_PROXY matches the real hop count.
// Operator requirement: set TRUST_PROXY to the exact number of trusted
// reverse proxies in front of this process (see the trust-proxy setup above).
const getClientIp = (req) => {
  if (req.ip) return req.ip;
  return req.socket?.remoteAddress || "unknown";
};

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  //sk
  max: 1000, // 1000 requests per window (increased for development)
  handler: (req, res) =>
    fail(res, 429, "Too many requests, please try again later"),
  standardHeaders: true,
  legacyHeaders: false,
  // Don't crash the process if req.ip is temporarily unavailable (e.g. aborted connections)
  validate: { ip: false, trustProxy: false },
  keyGenerator: (req) => getClientIp(req),
  // Socket.IO uses its own transport endpoints; don't rate-limit those via Express
  skip: (req) => typeof req.path === "string" && req.path.startsWith("/socket.io"),
});

App.use(generalLimiter);

// 🔥 Global Timeout Middleware (Fix Flutter timeout)
App.use((req, res, next) => {
  res.setTimeout(60000, () => {
    console.log("⏳ Request timed out");
    if (!res.headersSent) {
      fail(res, 408, "Request timeout", {}, {
        details: "Request took too long to process",
      });
    }
  });
  next();
});

mongoose.set("strictQuery", false);

// 🔌 Background workers/crons — started ONLY once Mongo is connected, so
// their operations never buffer-timeout. Re-started on every reconnect so a
// dropped connection doesn't leave them dead.
let backgroundStarted = false;
const startBackgroundWorkers = async () => {
  if (backgroundStarted) return;
  backgroundStarted = true;

  // ⏰ Initialize new booking cron jobs (pass io for real-time socket events)
  initBookingCrons(io);

  // 🚚 Dispatch queue worker — async fan-out for broadcast notifications
  startDispatchWorker(io);

  // 📤 Booking outbox worker — broadcast only AFTER booking transaction commit
  startBookingOutboxWorker(io);

  // Auto-offline is disabled by default. A movement/heartbeat ping must never
  // be the reason a technician is forced offline; enable the legacy sweep
  // explicitly via env if operations ever need it again.
  if (process.env.TECH_AUTO_OFFLINE_ENABLED === "true") {
    startTechnicianPresenceSweeper(io);
  }

  // 🗺 Redis GEO pruner — drops technicians whose heartbeat expired (app
  // closed without going offline) from the radius pre-filter only. Does not
  // change online status. One server runs it at a time (cron lock).
  const geoPruneTimer = setInterval(() => {
    withCronLock("tech_geo_prune", 50 * 1000, () => pruneStaleGeoMembers())
      .then((res) => {
        const removed = res?.result?.removed || 0;
        if (removed > 0) console.log(`🗺 GEO prune removed ${removed} stale technician(s)`);
      })
      .catch((err) => console.warn("[GEO prune] failed:", err.message));
  }, 60 * 1000);
  geoPruneTimer.unref?.();

  // 📊 Broadcast funnel metrics (5-minute rolling counters; post to logs so
  // "matched but never delivered" is visible without a metrics backend).
  const broadcastMetricsTimer = setInterval(() => {
    const metrics = getBroadcastMetrics();
    if (Object.keys(metrics).length > 0) {
      console.log("📊 broadcast_metrics", JSON.stringify(metrics));
    }
  }, 5 * 60 * 1000);
  broadcastMetricsTimer.unref?.();

  // 💰 Initialize distributed-locked payment, refund & complaint crons
  await initPaymentCrons();

  // 💳 Customer payment-management: attempt expiry sweeper + real-time status worker
  startAttemptExpirySweeper();
  startPaymentNotificationWorker();

  // 🔔 Central notification system (outbox → socket + FCM push; SMS for OTP)
  startNotificationWorker(5000);

  // 📝 Quotation delivery worker (outbox → in_app + WhatsApp) + expiry sweeper
  setInterval(() => processQuotationDeliveries(25).catch((e) => console.error("[QuotationDelivery]", e.message)), 30 * 1000).unref?.();
  setInterval(() => expireQuotations().catch((e) => console.error("[QuotationExpiry]", e.message)), 60 * 60 * 1000).unref?.();

  console.log("✅ Background workers & crons started after Mongo connection.");
};

// 🩺 Health endpoints — wire into the process supervisor / LB health checks
App.get("/health/live", (req, res) => {
  return ok(res, 200, "Alive", { status: "ok", uptime: process.uptime() });
});

App.get("/health/ready", async (req, res) => {
  const mongoOk = mongoose.connection.readyState === 1;
  if (mongoOk) {
    return ok(res, 200, "Ready", { status: "ready", mongo: true });
  }
  return fail(res, 503, "Service not ready", {
    status: "not_ready",
    mongo: mongoOk,
  });
});

App.get("/health/fcm", Auth, authorizeRoles("Owner"), async (req, res) => {
  const { isFcmEnabled, validateFcmConfig } = await import("./Utils/firebase.js");
  const fcmEnabled = isFcmEnabled();
  const validation = fcmEnabled ? validateFcmConfig() : { valid: false, reason: "not_initialized" };
  const status = fcmEnabled && validation.valid ? 200 : 503;
  const result = {
    fcmEnabled,
    fcmProjectId: validation.projectId,
    valid: validation.valid,
    reason: validation.reason,
    expectedProjectId: validation.expected,
  };
  if (status === 200) return ok(res, 200, "FCM ready", result);
  return fail(res, 503, "FCM unavailable", result);
});

App.get("/health/metrics", Auth, authorizeRoles("Owner"), async (req, res) => {
  const { notificationMetrics } = await import("./Utils/notificationMetrics.js");
  return ok(res, 200, "Notification metrics", notificationMetrics.getSummary());
});

App.get("/health/socket-rooms/:userId", Auth, authorizeRoles("Admin", "Owner"), async (req, res) => {
  const { userId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return fail(res, 400, "Invalid userId");
  }

  const techProfile = await TechnicianProfile.findOne({ userId }).select("_id workStatus").lean();
  const techProfileId = techProfile?._id?.toString();

  const expectedRooms = [
    `user:${userId}`,
    `role:technician`,
    `customer_${userId}`,
  ];

  if (techProfileId) {
    expectedRooms.push(`technician_${techProfileId}`);
  }

  // Check actual socket rooms
  const actualRooms = new Set();
  io.sockets.sockets.forEach(socket => {
    if (socket.user?.userId === userId) {
      socket.rooms.forEach(r => actualRooms.add(r));
    }
  });

  const missing = expectedRooms.filter(r => !actualRooms.has(r));
  const unexpected = Array.from(actualRooms).filter(r =>
    !expectedRooms.includes(r) && !r.startsWith("socket:")
  );

  return ok(res, 200, "Socket room status", {
    userId,
    techProfileId,
    expectedRooms,
    actualRooms: Array.from(actualRooms),
    missingRooms: missing,
    unexpectedRooms: unexpected,
    healthy: missing.length === 0 && unexpected.length === 0,
  });
});

/* ==========================================================================
   API ROUTE REGISTRATION (ORGANIZED BY ROLE & DOMAIN)
   ========================================================================== */

/* --------------------------------------------------------------------------
   1. ADMIN & OWNER MANAGEMENT ROUTES (/api/admin)
   -------------------------------------------------------------------------- */
App.use("/api", supportContactRoutes); // /api/support-contacts/partner + /api/admin/settings/support-contacts
App.use("/api/admin", adminWalletRoutes);
App.use("/api/admin", adminSkillRequestRoutes);
App.use("/api/admin", operationalCityRoutes);
App.use("/api/admin", adminTechnicianDistrictRoutes);
App.use("/api/admin", adminZoneRoutes);
App.use("/api/admin", adminFinanceRoutes);
App.use("/api/admin", adminRefundsRoutes);
App.use("/api/admin", adminPenaltyRoutes);
App.use("/api/admin/scheduled-pool", adminScheduledPoolRoutes);
App.use("/api/admin", cancellationRoutes);
App.use("/api/admin", adminQuotationRoutes);
App.use("/api/admin", adminProductDashboardRoutes);
App.use("/api/admin", adminServiceAvailabilityRoutes);
App.use("/api/admin", adminServiceRoutes);
App.use("/api/admin/zone-geofence", adminZoneGeofenceRoutes);
App.use("/api/admin", adminKycRoutes);
App.use("/api/admin/payments", adminPaymentRoutes);
App.use("/api/admin/notifications", Auth, authorizeRoles("Admin", "Owner"), notificationRoutes);
App.use("/api/admin/permissions", adminPermissionRoutes);
App.use("/api/admin", adminOverviewRoutes);
App.use("/api/admin", adminExportRoutes);
App.use("/api/admin", adminUserRoutes);

/* --------------------------------------------------------------------------
   2. TECHNICIAN ROUTES (/api/technician)
   -------------------------------------------------------------------------- */
App.use("/api/technician", TechnicianRoutes);
App.use("/api/technician", technicianWalletRoutes);
App.use("/api/technician", technicianFinanceRoutes);
App.use("/api/technician", technicianRefundsRoutes);
App.use("/api/telephony", telephonyRoutes);
App.use("/api/technician/notifications", Auth, isTechnician, notificationRoutes);
App.use("/api/technician/permissions", Auth, makePermissionRouter("Technician"));
App.use("/api/technician/device-token", Auth, makeDeviceRouter("Technician"));

/* --------------------------------------------------------------------------
   3. CUSTOMER / USER ROUTES (/api/user)
   -------------------------------------------------------------------------- */
App.use("/api/user", UserRoutes);
App.use("/api/user/payments", customerPaymentsRoutes);
App.use("/api/user/reports", userReportsRoutes);
App.use("/api/user", productQuoteRoutes);
App.use("/api/user/notifications", Auth, notificationRoutes);
App.use("/api/user/permissions", Auth, makePermissionRouter("Customer"));
App.use("/api/user/device-token", Auth, makeDeviceRouter("Customer"));
App.use("/api/user/rewards", Auth, customerRewardRoutes);
App.use("/api/admin/rewards", Auth, authorizeRoles("Owner"), adminRewardRoutes);
App.use("/api/addresses", AddressRoutes);
App.use("/api", userZoneRoutes);

/* --------------------------------------------------------------------------
   4. SHARED & SYSTEM ROUTES
   -------------------------------------------------------------------------- */
App.use("/api/admin/dispatch", adminDispatchRoutes);
App.use("/api/config", platformConfigRoutes);
App.use("/api/warranty-claims", warrantyClaimRoutes);

App.use(apiNotFound);

// ❗ GLOBAL ERROR HANDLER (MUST BE LAST)
App.use(apiErrorHandler);

// 🚀 UNIFIED SERVER STARTUP SEQUENCE
const startServer = async () => {
  try {
    validateSecrets();
  } catch (err) {
    // validateSecrets() throws in production — fail closed, do not bind.
    console.error("❌ Secret validation failed:", err.message);
    if (process.env.NODE_ENV === "production") process.exit(1);
  }

  // 1. Start HTTP & WebSocket Server immediately so Cloud Run / container health checks pass
  const port = parseInt(process.env.PORT, 10) || 7372;
  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`🚀 Server running on port ${port} (0.0.0.0)`);
    console.log(`🔌 Socket.IO ready for real-time notifications`);
  });

  // 2. Start Socket metrics logger
  startSocketMetricsLogger(io, 60000);

  try {
    // 3. Connect MongoDB Atlas with optimized connection pooling
    if (!process.env.MONGO_URI) {
      console.error("❌ MONGO_URI is not defined in environment variables!");
      return;
    }

    await mongoose.connect(process.env.MONGO_URI, {
      maxPoolSize: 50,
      minPoolSize: 5,
      maxIdleTimeMS: 30000,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    });
    console.log("✅ Connected to MongoDB Atlas...");

    // 3a. Financial mutations require multi-document transactions — fail
    // closed in production on standalone topologies (warn in dev/test).
    const transactionSupported = await enforceTransactionSupport();
    assertScheduleSlotBootConfig({ transactionSupported });
    await initSlotConfig();
    await initGstConfig();
    await dropLegacyRefundIndex();

    // 3b. Initialize Redis Socket.IO Adapter for multi-server pub/sub
    await initRedisAdapter(io);

    // 3c. Validate FCM configuration
    const fcmValidation = validateFcmConfig();
    if (!fcmValidation.valid) {
      console.warn(`⚠️ FCM validation: ${fcmValidation.reason}`, fcmValidation);
    } else {
      console.log(`✅ FCM validated for project: ${fcmValidation.projectId}`);
    }

    // 4. Start Background Workers & Crons
    await startBackgroundWorkers();
  } catch (err) {
    console.error("❌ Database or background workers startup failed:", err);
  }
};

// Mongo connection lifecycle listeners
mongoose.connection.on("disconnected", () => {
  console.warn("⚠️ MongoDB disconnected — workers will pause until reconnect.");
});
mongoose.connection.on("reconnected", () => {
  console.log("✅ MongoDB reconnected — workers resumed.");
  initSlotConfig().catch((err) => console.error("Slot config reload failed:", err.message));
  initGstConfig().catch((err) => console.error("GST config reload failed:", err.message));
});
mongoose.connection.on("error", (err) => {
  console.error("MongoDB connection error:", err.message);
});

startServer();

// 🛑 GRACEFUL SHUTDOWN (Crash & Recovery hardening)
const shutdown = async (signal) => {
  console.log(`🛑 ${signal} received — shutting down gracefully...`);
  try {
    stopDispatchWorker();
    stopBookingOutboxWorker();
    stopTechnicianPresenceSweeper();
    stopAttemptExpirySweeper();
    stopPaymentNotificationWorker();
    stopNotificationWorker();
    io.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await mongoose.connection.close();
    // Close Redis clients (adapter + dedupe/GEO)
    if (redisPubClient?.isOpen) await redisPubClient.quit();
    if (redisSubClient?.isOpen) await redisSubClient.quit();
    const { closeRedisClient } = await import("./Utils/redisDedupe.js");
    await closeRedisClient().catch(() => {});
  } catch (err) {
    console.error("Shutdown error:", err.message);
  }
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
// Reloaded district routes mapping
