import jwt from "jsonwebtoken";
import User from "../Schemas/User.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { verifyTokenOptions } from "../Utils/token.js";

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
  const user = await User.findById(decoded.userId).select("status role tokenVersion").lean();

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

  // H4: the AUTHORITATIVE role comes from the database, never from the
  // token claim — a demoted Admin's old token cannot keep privileges.
  const effectiveRole = user.role || decoded.role;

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
