import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../Schemas/User.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import { normalizeIndianMobile } from "../Utils/phoneValidation.js";
import { writeAuditLog } from "../Utils/audit.js";
import { emitAdminDashboardEvent, emitAdminUserEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import {
  ADMIN_MODULES,
  OWNER_ONLY_MODULES,
  buildFullDistrictAdminPermissions,
  countEnabledModules,
  normalizeAdminPermissions,
} from "../Utils/adminAccessCatalog.js";

/**
 * Privileged user provisioning & access governance (Owner-only).
 *
 * Owner/Admin accounts cannot self-register through the public auth flows.
 * Only an authenticated Owner may create another Admin/Owner, assign
 * districts and screen/action permissions, or change an existing user's role.
 */

const PRIVILEGED_ROLES = ["Admin", "Owner"];
const ALLOWED_ACCOUNT_STATUSES = ["Active", "Inactive", "Blocked"];
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;
const NAME_MAX_LENGTH = 80;

const createError = (message, statusCode, code, details) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
};

const assertOwnerActor = (actor) => {
  const actorRole = (actor?.role || "").toString().trim().toLowerCase();
  if (actorRole !== "owner") {
    throw createError(
      "Owner access required to manage privileged users",
      403,
      "OWNER_ONLY"
    );
  }
};

const normalizePrivilegedRole = (role) => {
  const received = role === undefined || role === null ? null : String(role).trim();
  const normalized = received ? received.toLowerCase() : "";
  const match = PRIVILEGED_ROLES.find((allowed) => allowed.toLowerCase() === normalized);

  if (!match) {
    throw createError(
      "Invalid role. Allowed roles: Admin, Owner",
      400,
      "INVALID_ROLE",
      { received: received ?? null, allowed: PRIVILEGED_ROLES }
    );
  }

  return match;
};

const normalizeName = (value, field) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw createError(`${field} must be a string`, 400, "VALIDATION_ERROR");
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > NAME_MAX_LENGTH) {
    throw createError(
      `${field} must not exceed ${NAME_MAX_LENGTH} characters`,
      400,
      "VALIDATION_ERROR"
    );
  }
  return trimmed;
};

const normalizeOptionalEmail = (value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw createError("email must be a string", 400, "VALIDATION_ERROR");
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (!/^\S+@\S+\.\S+$/.test(normalized)) {
    throw createError("Invalid email address", 400, "INVALID_EMAIL");
  }
  return normalized;
};

const validateAssignedDistricts = async (rawDistricts, { required = true } = {}) => {
  if (rawDistricts === undefined) {
    if (required) {
      throw createError(
        "At least one operational district must be assigned to an Admin account.",
        400,
        "DISTRICT_ASSIGNMENT_REQUIRED",
        { required: ["assignedDistricts"] }
      );
    }
    return undefined;
  }

  if (!Array.isArray(rawDistricts)) {
    throw createError("assignedDistricts must be an array of district IDs", 400, "VALIDATION_ERROR");
  }

  const uniqueIds = Array.from(
    new Set(rawDistricts.map((d) => String(d?._id || d || "").trim()).filter(Boolean))
  );

  if (required && uniqueIds.length === 0) {
    throw createError(
      "At least one operational district must be assigned to an Admin account.",
      400,
      "DISTRICT_ASSIGNMENT_REQUIRED",
      { required: ["assignedDistricts"] }
    );
  }

  const invalidId = uniqueIds.find((id) => !mongoose.Types.ObjectId.isValid(id));
  if (invalidId) {
    throw createError(`Invalid district ID: ${invalidId}`, 400, "INVALID_DISTRICT_ID");
  }

  if (uniqueIds.length > 0) {
    const found = await OperationalCity.find({ _id: { $in: uniqueIds } })
      .select("_id")
      .lean();
    const foundSet = new Set(found.map((d) => String(d._id)));
    const missing = uniqueIds.filter((id) => !foundSet.has(id));
    if (missing.length > 0) {
      throw createError(
        "One or more assigned districts were not found.",
        404,
        "DISTRICT_NOT_FOUND",
        { missing }
      );
    }
  }

  return uniqueIds.map((id) => new mongoose.Types.ObjectId(id));
};

const validateAdminPermissionsInput = (rawPerms, { defaultToFull = false } = {}) => {
  if (rawPerms === undefined || rawPerms === null) {
    if (defaultToFull) return buildFullDistrictAdminPermissions();
    return undefined;
  }

  const normalized = normalizeAdminPermissions(rawPerms);
  if (countEnabledModules(normalized) < 1) {
    throw createError(
      "At least one screen permission must be enabled for an Admin account.",
      400,
      "SCREEN_PERMISSIONS_REQUIRED",
      { required: ["adminPermissions"] }
    );
  }
  return normalized;
};

const serializeDistrictRef = (d) => {
  if (!d) return null;
  if (typeof d === "string" || d instanceof mongoose.Types.ObjectId) {
    return { _id: String(d) };
  }
  return {
    _id: String(d._id),
    name: d.name || "",
    city: d.city || "",
    state: d.state || "",
    active: d.active !== false,
  };
};

const serializeUser = (user) => {
  if (!user) return null;
  const doc = typeof user.toObject === "function" ? user.toObject() : user;
  const isOwner = String(doc.role || "").toLowerCase() === "owner";

  return {
    _id: doc._id,
    fname: doc.fname || "",
    lname: doc.lname || "",
    mobileNumber: doc.mobileNumber,
    email: doc.email || "",
    role: doc.role,
    status: doc.status,
    createdAt: doc.createdAt || null,
    lastLoginAt: doc.lastLoginAt || null,
    assignedDistricts: isOwner
      ? []
      : (Array.isArray(doc.assignedDistricts)
          ? doc.assignedDistricts.map(serializeDistrictRef).filter(Boolean)
          : []),
    adminPermissions: isOwner
      ? null
      : normalizeAdminPermissions(doc.adminPermissions),
    isUnrestricted: isOwner,
  };
};

const assertPassword = (password) => {
  if (typeof password !== "string" || password.length === 0) {
    throw createError("Password is required", 400, "VALIDATION_ERROR", {
      required: ["password"],
    });
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw createError(
      `Password must be at least ${PASSWORD_MIN_LENGTH} characters long`,
      400,
      "VALIDATION_ERROR"
    );
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw createError(
      `Password must not exceed ${PASSWORD_MAX_LENGTH} characters`,
      400,
      "VALIDATION_ERROR"
    );
  }
  assertPasswordStrength(password);
};

/**
 * PW1: privileged accounts need more than a length check. Reject passwords
 * with fewer than 3 character classes, a single repeated character, or a
 * plain run of consecutive digits/letters (e.g. "12345678", "abcdefgh").
 */
const assertPasswordStrength = (password) => {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((rx) => rx.test(password)).length;
  const repeated = /^(.)\1+$/.test(password);
  const codes = [...password].map((c) => c.charCodeAt(0));
  const sequential =
    codes.length > 2 &&
    (codes.every((c, i) => i === 0 || c - codes[i - 1] === 1) ||
      codes.every((c, i) => i === 0 || c - codes[i - 1] === -1));
  if (classes < 3 || repeated || sequential) {
    const err = new Error(
      "Password is too weak. Use at least 3 of: lowercase, uppercase, digits, symbols — and avoid repeated or sequential characters."
    );
    err.statusCode = 400;
    err.code = "WEAK_PASSWORD";
    throw err;
  }
};

const isDuplicateKeyError = (err) => err?.code === 11000;

/**
 * Return the canonical Admin RBAC catalog for Owner UI screens.
 */
export const getAdminAccessCatalog = ({ actor }) => {
  assertOwnerActor(actor);
  return {
    modules: Object.values(ADMIN_MODULES),
    ownerOnlyModules: OWNER_ONLY_MODULES,
    fullDistrictPreset: buildFullDistrictAdminPermissions(),
  };
};

/**
 * List the current Owner/Admin team (sanitized — no password/token fields).
 */
export const listPrivilegedUsers = async ({ actor }) => {
  assertOwnerActor(actor);

  const users = await User.find({
    role: { $in: PRIVILEGED_ROLES },
    status: { $ne: "Deleted" },
  })
    .select(
      "_id fname lname mobileNumber email role status createdAt lastLoginAt assignedDistricts adminPermissions"
    )
    .populate("assignedDistricts", "_id name city state active")
    .sort({ createdAt: 1 })
    .lean();

  return users.map(serializeUser);
};

/**
 * Create an Admin or Owner account with a password.
 * Owner actors only. Admin accounts require assignedDistricts and screen permissions.
 */
export const createPrivilegedUser = async ({ actor, body = {} }) => {
  assertOwnerActor(actor);

  const role = normalizePrivilegedRole(body.role);
  const rawIdentifier = body.identifier ?? body.mobileNumber;
  const mobileNumber = normalizeIndianMobile(rawIdentifier);

  if (!mobileNumber) {
    throw createError(
      "Valid mobile number required (10 digits, optional +91 prefix)",
      400,
      rawIdentifier ? "INVALID_MOBILE_NUMBER" : "VALIDATION_ERROR",
      { required: ["identifier", "password", "role"] }
    );
  }

  assertPassword(body.password);

  const fname = normalizeName(body.fname, "fname");
  const lname = normalizeName(body.lname, "lname");
  const email = normalizeOptionalEmail(body.email);

  let assignedDistricts = [];
  let adminPermissions = null;
  if (role === "Admin") {
    assignedDistricts = await validateAssignedDistricts(body.assignedDistricts, {
      required: true,
    });
    adminPermissions = validateAdminPermissionsInput(body.adminPermissions, {
      defaultToFull: true,
    });
  }

  const existingUser = await User.findOne({ mobileNumber })
    .select("_id role status")
    .lean();

  if (existingUser) {
    throw createError(
      "Mobile number is already registered. Use the role-change endpoint instead.",
      409,
      "MOBILE_ALREADY_EXISTS",
      { identifier: mobileNumber, existingRole: existingUser.role }
    );
  }

  if (email) {
    const existingEmail = await User.findOne({ email }).select("_id role").lean();
    if (existingEmail) {
      throw createError(
        "Email address is already registered",
        409,
        "EMAIL_ALREADY_EXISTS",
        { email, existingRole: existingEmail.role }
      );
    }
  }

  const hashedPassword = await bcrypt.hash(body.password, 10);

  let user;
  try {
    user = await User.create({
      role,
      mobileNumber,
      password: hashedPassword,
      fname,
      lname,
      email,
      status: "Active",
      assignedDistricts,
      adminPermissions,
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const field = err?.keyPattern?.email ? "email" : "mobileNumber";
      throw createError(
        field === "email"
          ? "Email address is already registered"
          : "Mobile number is already registered. Use the role-change endpoint instead.",
        409,
        field === "email" ? "EMAIL_ALREADY_EXISTS" : "MOBILE_ALREADY_EXISTS"
      );
    }
    throw err;
  }

  const populatedUser = await User.findById(user._id)
    .select(
      "_id fname lname mobileNumber email role status createdAt lastLoginAt assignedDistricts adminPermissions"
    )
    .populate("assignedDistricts", "_id name city state active")
    .lean();

  await writeAuditLog({
    actor: actor?.userId || actor?._id || null,
    actorRole: actor?.role || "Owner",
    action: "PRIVILEGED_USER_CREATED",
    targetType: "User",
    targetId: user._id,
    after: {
      role: user.role,
      mobileNumber: user.mobileNumber,
      fname: user.fname || "",
      lname: user.lname || "",
      email: user.email || "",
      status: user.status,
      assignedDistricts: assignedDistricts.map(String),
      adminPermissions,
    },
    reason: "Owner created a privileged user",
  });

  const serialized = serializeUser(populatedUser || user);
  emitAdminDashboardEvent(SOCKET_EVENTS.ADMIN_ACCESS_UPDATED, {
    action: "user_created",
    userId: String(user._id),
    role: user.role,
  });
  return serialized;
};

/**
 * Update an Admin's assigned districts, screen/action permissions, or status.
 * Owner actors only.
 */
export const updatePrivilegedUserAccess = async ({
  actor,
  targetUserId,
  assignedDistricts,
  adminPermissions,
  status,
  reason,
}) => {
  assertOwnerActor(actor);

  if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
    throw createError("Invalid user id", 400, "VALIDATION_ERROR");
  }

  const targetUser = await User.findById(targetUserId).select(
    "_id fname lname mobileNumber email role status tokenVersion assignedDistricts adminPermissions"
  );

  if (!targetUser || targetUser.status === "Deleted") {
    throw createError("User not found", 404, "USER_NOT_FOUND");
  }

  if (!PRIVILEGED_ROLES.includes(targetUser.role)) {
    throw createError(
      "Only Admin or Owner accounts can be managed here",
      400,
      "TARGET_NOT_PRIVILEGED"
    );
  }

  const before = {
    status: targetUser.status,
    assignedDistricts: (targetUser.assignedDistricts || []).map(String),
    adminPermissions: targetUser.adminPermissions || null,
  };

  let shouldRevokeSessions = false;

  if (status !== undefined) {
    if (!ALLOWED_ACCOUNT_STATUSES.includes(status)) {
      throw createError(
        `Invalid status. Allowed: ${ALLOWED_ACCOUNT_STATUSES.join(", ")}`,
        400,
        "VALIDATION_ERROR"
      );
    }

    if (
      targetUser.role === "Owner" &&
      targetUser.status === "Active" &&
      status !== "Active"
    ) {
      const otherActiveOwners = await User.countDocuments({
        _id: { $ne: targetUser._id },
        role: "Owner",
        status: "Active",
      });
      if (otherActiveOwners < 1) {
        throw createError(
          "Cannot deactivate or block the last active Owner.",
          409,
          "LAST_ACTIVE_OWNER"
        );
      }
    }

    if (targetUser.status !== status) {
      targetUser.status = status;
      if (status !== "Active") {
        shouldRevokeSessions = true;
      }
    }
  }

  if (targetUser.role === "Owner") {
    if (assignedDistricts !== undefined || adminPermissions !== undefined) {
      throw createError(
        "Owner accounts have unrestricted global access and cannot be limited by district or screen permissions.",
        400,
        "OWNER_UNRESTRICTED"
      );
    }
  } else {
    if (assignedDistricts !== undefined) {
      targetUser.assignedDistricts = await validateAssignedDistricts(assignedDistricts, {
        required: true,
      });
    }
    if (adminPermissions !== undefined) {
      targetUser.adminPermissions = validateAdminPermissionsInput(adminPermissions, {
        defaultToFull: false,
      });
      targetUser.markModified("adminPermissions");
    }

    if (
      !Array.isArray(targetUser.assignedDistricts) ||
      targetUser.assignedDistricts.length === 0
    ) {
      throw createError(
        "At least one operational district must be assigned to an Admin account.",
        400,
        "DISTRICT_ASSIGNMENT_REQUIRED"
      );
    }
  }

  if (shouldRevokeSessions) {
    targetUser.tokenVersion = (Number(targetUser.tokenVersion) || 0) + 1;
  }

  await targetUser.save();

  const populated = await User.findById(targetUser._id)
    .select(
      "_id fname lname mobileNumber email role status createdAt lastLoginAt assignedDistricts adminPermissions"
    )
    .populate("assignedDistricts", "_id name city state active")
    .lean();

  await writeAuditLog({
    actor: actor?.userId || actor?._id || null,
    actorRole: actor?.role || "Owner",
    action: "ADMIN_ACCESS_UPDATED",
    targetType: "User",
    targetId: targetUser._id,
    before,
    after: {
      status: targetUser.status,
      assignedDistricts: (targetUser.assignedDistricts || []).map(String),
      adminPermissions: targetUser.adminPermissions || null,
    },
    reason:
      typeof reason === "string" && reason.trim()
        ? reason.trim().slice(0, 500)
        : "Owner updated Admin district/screen access",
    metadata: { sessionsRevoked: shouldRevokeSessions },
  });

  const serialized = serializeUser(populated || targetUser);
  emitAdminDashboardEvent(SOCKET_EVENTS.ADMIN_ACCESS_UPDATED, {
    action: "access_updated",
    userId: String(targetUser._id),
    role: targetUser.role,
  });
  emitAdminUserEvent(targetUser._id, SOCKET_EVENTS.ADMIN_ACCESS_UPDATED, {
    action: "access_updated",
    userId: String(targetUser._id),
    role: targetUser.role,
    sessionsRevoked: shouldRevokeSessions,
  });
  return serialized;
};

/**
 * Change an existing privileged user's role (Admin <-> Owner).
 * Owner actors only. Demoting the last active Owner is blocked.
 */
export const changeUserRole = async ({
  actor,
  targetUserId,
  role,
  reason,
  assignedDistricts,
  adminPermissions,
}) => {
  assertOwnerActor(actor);

  if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
    throw createError("Invalid user id", 400, "VALIDATION_ERROR");
  }

  const newRole = normalizePrivilegedRole(role);

  const targetUser = await User.findById(targetUserId).select(
    "_id fname lname mobileNumber email role status tokenVersion assignedDistricts adminPermissions"
  );

  if (!targetUser || targetUser.status === "Deleted") {
    throw createError("User not found", 404, "USER_NOT_FOUND");
  }

  if (!PRIVILEGED_ROLES.includes(targetUser.role)) {
    throw createError(
      "Only Admin or Owner accounts can be role-managed here",
      400,
      "TARGET_NOT_PRIVILEGED",
      { currentRole: targetUser.role, allowed: PRIVILEGED_ROLES }
    );
  }

  const previousRole = targetUser.role;

  if (previousRole === newRole) {
    throw createError(
      `User already has the ${newRole} role`,
      400,
      "ROLE_UNCHANGED",
      { currentRole: previousRole }
    );
  }

  if (
    previousRole === "Owner" &&
    targetUser.status === "Active" &&
    newRole !== "Owner"
  ) {
    const otherActiveOwners = await User.countDocuments({
      _id: { $ne: targetUser._id },
      role: "Owner",
      status: "Active",
    });

    if (otherActiveOwners < 1) {
      throw createError(
        "Cannot demote the last active Owner. Promote another Owner first.",
        409,
        "LAST_ACTIVE_OWNER"
      );
    }
  }

  if (newRole === "Owner") {
    targetUser.assignedDistricts = [];
    targetUser.adminPermissions = null;
  } else {
    const resolvedDistricts =
      assignedDistricts !== undefined
        ? await validateAssignedDistricts(assignedDistricts, { required: true })
        : Array.isArray(targetUser.assignedDistricts) && targetUser.assignedDistricts.length > 0
        ? targetUser.assignedDistricts
        : await validateAssignedDistricts(undefined, { required: true });

    targetUser.assignedDistricts = resolvedDistricts;
    targetUser.adminPermissions =
      adminPermissions !== undefined
        ? validateAdminPermissionsInput(adminPermissions, { defaultToFull: true })
        : targetUser.adminPermissions
        ? normalizeAdminPermissions(targetUser.adminPermissions)
        : buildFullDistrictAdminPermissions();
    targetUser.markModified("adminPermissions");
  }

  targetUser.role = newRole;
  // Revoke every JWT issued before this role change. The Auth middleware
  // compares this counter against the token claim on every request.
  targetUser.tokenVersion = (Number(targetUser.tokenVersion) || 0) + 1;
  await targetUser.save();

  const populated = await User.findById(targetUser._id)
    .select(
      "_id fname lname mobileNumber email role status createdAt lastLoginAt assignedDistricts adminPermissions"
    )
    .populate("assignedDistricts", "_id name city state active")
    .lean();

  await writeAuditLog({
    actor: actor?.userId || actor?._id || null,
    actorRole: actor?.role || "Owner",
    action: "PRIVILEGED_USER_ROLE_CHANGED",
    targetType: "User",
    targetId: targetUser._id,
    before: { role: previousRole },
    after: {
      role: newRole,
      assignedDistricts: (targetUser.assignedDistricts || []).map(String),
      adminPermissions: targetUser.adminPermissions || null,
    },
    reason:
      typeof reason === "string" && reason.trim()
        ? reason.trim().slice(0, 500)
        : "Owner changed a privileged user's role",
    metadata: { tokenVersionBumped: true, sessionsRevoked: true },
  });

  const serialized = serializeUser(populated || targetUser);
  emitAdminDashboardEvent(SOCKET_EVENTS.ADMIN_ACCESS_UPDATED, {
    action: "role_changed",
    userId: String(targetUser._id),
    role: targetUser.role,
  });
  emitAdminUserEvent(targetUser._id, SOCKET_EVENTS.ADMIN_ACCESS_UPDATED, {
    action: "role_changed",
    userId: String(targetUser._id),
    role: targetUser.role,
    sessionsRevoked: true,
  });
  return serialized;
};
