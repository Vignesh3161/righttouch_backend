import jwt from "jsonwebtoken";
import User from "../Schemas/User.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { verifyTokenOptions } from "../Utils/token.js";
import { isSessionFamilyActive } from "../Services/refreshTokenService.js";
import {
  hasScreenPermission,
  normalizeAdminPermissions,
} from "../Utils/adminAccessCatalog.js";

const resolveUserFromAuthHeader = async (authHeader) => {
  if (!authHeader || typeof authHeader !== "string") {
    return { ok: false, status: 401, message: "Unauthorized" };
  }

  const [scheme, token] = authHeader.split(" ");
  if (scheme !== "Bearer" || !token) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }

  const decoded = jwt.verify(token, process.env.JWT_SECRET, verifyTokenOptions());

  // 🔒 DB check: block deleted/blocked users even if token is still valid
  const user = await User.findById(decoded.userId)
    .select("status role tokenVersion assignedDistricts adminPermissions")
    .lean();

  if (!user) {
    return { ok: false, status: 401, message: "Account not found" };
  }

  if (user.status === "Deleted") {
    return { ok: false, status: 403, message: "User not found" };
  }

  if (user.status === "Blocked") {
    return { ok: false, status: 403, message: "This account has been blocked. Contact support." };
  }

  // H4: token-generation check — password change, role change, or explicit
  // revocation bumps User.tokenVersion and kills all older tokens. Missing
  // on both sides (legacy) ⇒ 0 ⇒ compatible.
  if ((decoded.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) {
    return { ok: false, status: 401, message: "Session revoked. Please login again." };
  }

  // Enforce single-session logout for JWTs carrying a `sid` (RefreshToken familyId).
  if (decoded.sid) {
    const sidActive = await isSessionFamilyActive({
      userId: decoded.userId,
      sid: decoded.sid,
    });
    if (!sidActive) {
      return { ok: false, status: 401, message: "Session revoked. Please login again." };
    }
  }

  // H4: the AUTHORITATIVE role comes from the database, never from the
  // token claim — a demoted Admin's old token cannot keep privileges.
  const effectiveRole = user.role || decoded.role;
  const isAdmin = String(effectiveRole || "").toLowerCase() === "admin";

  let resolvedTechProfileId = null;

  // 🔒 Extra check for technicians: also block if profile is soft-deleted, and auto-resolve profile ID if missing
  if (effectiveRole === "Technician") {
    // H6: resolve the profile from the authenticated user identity, never
    // from a client-influenced token claim. A stale/forged profile id in
    // the token is discarded, not trusted.
    const techProfile = await TechnicianProfile.findOne({ userId: decoded.userId })
      .select("_id workStatus")
      .lean();
    if (techProfile) {
      resolvedTechProfileId = techProfile._id;
      if (techProfile.workStatus === "deleted") {
        return { ok: false, status: 403, message: "User not found" };
      }
      // H5: suspended technicians lose HTTP access consistently (socket
      // handshake and isTechnician enforce the same rule).
      if (techProfile.workStatus === "suspended") {
        return { ok: false, status: 403, message: "Technician account suspended. Contact support." };
      }
    }
  }

  return {
    ok: true,
    user: {
      _id: decoded.userId,
      userId: decoded.userId,
      role: effectiveRole,
      email: decoded.email,
      technicianProfileId: resolvedTechProfileId,
      sid: decoded.sid || null,
      assignedDistricts: isAdmin
        ? (Array.isArray(user.assignedDistricts)
            ? user.assignedDistricts.map((id) => String(id))
            : [])
        : [],
      adminPermissions: isAdmin
        ? normalizeAdminPermissions(user.adminPermissions)
        : null,
      districtScopeEnforced: isAdmin,
    },
  };
};

export const Auth = async (req, res, next) => {
  try {
    const resolved = await resolveUserFromAuthHeader(req.headers.authorization);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ success: false, message: resolved.message, result: {} });
    }
    req.user = resolved.user;
    next();
  } catch (err) {
    console.error("Auth Middleware - Error:", err.message);
    return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
  }
};

/**
 * Soft optional auth for public catalog routes: populates req.user when a
 * valid active Bearer token is sent, and falls back to anonymous (req.user = null)
 * when absent, malformed, or expired so public catalog browsing never 401s.
 */
export const optionalAuthSoft = async (req, res, next) => {
  try {
    if (!req.headers.authorization) {
      req.user = null;
      return next();
    }
    const resolved = await resolveUserFromAuthHeader(req.headers.authorization);
    req.user = resolved.ok ? resolved.user : null;
    next();
  } catch {
    req.user = null;
    next();
  }
};

// 🔹 Role-based access middleware
export const authorizeRoles = (...allowedRoles) => {
  return (req, res, next) => {
    // Auth middleware MUST run before this
    if (!req.user || !req.user.role) {
      return res.status(401).json({ success: false, message: "Authentication required", result: {} });
    }

    const isAllowed = allowedRoles
      .map((r) => r.toLowerCase())
      .includes((req.user.role || "").toLowerCase());

    if (!isAllowed) {
      return res.status(403).json({ success: false, message: `Access denied: ${allowedRoles.join(", ")} only`, result: {} });
    }

    next();
  };
};

/**
 * Screen & action permission middleware.
 * - Owner always passes.
 * - Non-Admin roles (e.g., Finance_Approver on refund endpoints) pass if already allowed by authorizeRoles.
 * - Admin must have `moduleKey` enabled (and `actionKey` granted if provided) AND at least 1 assigned district.
 */
export const requireScreenPermission = (moduleKey, actionKey = null) => {
  return (req, res, next) => {
    if (!req.user || !req.user.role) {
      return res.status(401).json({ success: false, message: "Authentication required", result: {} });
    }
    const roleLower = String(req.user.role).toLowerCase();
    if (roleLower === "owner") return next();
    if (roleLower !== "admin") return next();

    if (
      (req.user.districtScopeEnforced || Array.isArray(req.user.assignedDistricts)) &&
      (!Array.isArray(req.user.assignedDistricts) || req.user.assignedDistricts.length === 0)
    ) {
      return res.status(403).json({
        success: false,
        code: "ADMIN_NO_DISTRICT_ASSIGNED",
        message: "No operational district is assigned to your Admin account. Please contact an Owner.",
        result: {},
      });
    }

    if (!hasScreenPermission(req.user, moduleKey, actionKey)) {
      return res.status(403).json({
        success: false,
        code: "SCREEN_ACCESS_DENIED",
        message: actionKey
          ? `Access denied: missing "${moduleKey}:${actionKey}" permission.`
          : `Access denied: "${moduleKey}" screen permission is not enabled for your account.`,
        result: {},
      });
    }

    return next();
  };
};

/**
 * Allows Admin access if ANY of the provided `[moduleKey, actionKey?]` tuples is granted.
 * Useful for shared read endpoints consumed by multiple operational modules.
 */
export const requireAnyScreenPermission = (checks = []) => {
  return (req, res, next) => {
    if (!req.user || !req.user.role) {
      return res.status(401).json({ success: false, message: "Authentication required", result: {} });
    }
    const roleLower = String(req.user.role).toLowerCase();
    if (roleLower === "owner" || roleLower !== "admin") return next();

    if (
      (req.user.districtScopeEnforced || Array.isArray(req.user.assignedDistricts)) &&
      (!Array.isArray(req.user.assignedDistricts) || req.user.assignedDistricts.length === 0)
    ) {
      return res.status(403).json({
        success: false,
        code: "ADMIN_NO_DISTRICT_ASSIGNED",
        message: "No operational district is assigned to your Admin account. Please contact an Owner.",
        result: {},
      });
    }

    const allowed = checks.some(([mod, act = null]) =>
      hasScreenPermission(req.user, mod, act)
    );
    if (!allowed) {
      return res.status(403).json({
        success: false,
        code: "SCREEN_ACCESS_DENIED",
        message: "Access denied: required screen permission is not enabled for your account.",
        result: {},
      });
    }

    return next();
  };
};
