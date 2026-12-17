import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../Schemas/User.js";
import Otp from "../Schemas/Otp.js";
import TempUser from "../Schemas/TempUser.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { isStandaloneTransactionError } from "../Utils/mongoTransactions.js";
import { normalizeIndianMobile } from "../Utils/phoneValidation.js";
import { generateSecureOtp, generateAuthOtp, AUTH_OTP_LENGTH } from "../Utils/otpGenerator.js";
import { reserveOtpSend, assertOtpVerifyAllowed, recordOtpFailure, clearOtpFailures } from "../Utils/otpGuard.js";
import {
  signToken,
  accessTokenExpiresIn,
  durationToSeconds,
} from "../Utils/token.js";
import sendSms from "../Utils/sendSMS.js";
import { broadcastAdminUnreadCounts } from "../Controllers/adminNotificationController.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { getIo } from "../Utils/ioAccess.js";
import { sendWelcomeNotification } from "../Utils/sendNotification.js";
import {
  issueRefreshToken,
  revokeStaleForUser,
} from "./refreshTokenService.js";
import { replaceSocketSession } from "../Utils/socketSessionControl.js";
import { normalizeAdminPermissions } from "../Utils/adminAccessCatalog.js";

/**
 * Internal Auth Service
 * Encapsulates authentication, OTP handling, JWT issuance, and login/signup business logic.
 */

// V3: request fields may arrive as objects/arrays/booleans; never call .trim() or bcrypt.compare() on them.
const asTrimmedString = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

const rejectNonStringField = (value, fieldName, { allowNumber = false } = {}) => {
  if (value === undefined || value === null) return;
  const valid = typeof value === "string" || (allowNumber && typeof value === "number" && Number.isFinite(value));
  if (!valid) {
    const err = new Error(`${fieldName} must be a string`);
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    err.details = { field: fieldName };
    throw err;
  }
};

// OT1: wrong-guess budget is carried across resends only inside this window.
// Carrying it forever let anyone lock a number out of login permanently with
// 5 bad guesses; resetting on every resend allowed unlimited guessing.
const OTP_ATTEMPT_WINDOW_MS = Math.max(5, Number(process.env.OTP_ATTEMPT_WINDOW_MINUTES) || 15) * 60 * 1000;
const carriedOtpAttempts = (record, max) => {
  if (!record?.createdAt) return 0;
  if (Date.now() - new Date(record.createdAt).getTime() > OTP_ATTEMPT_WINDOW_MS) return 0;
  return Math.min(Number(record.attempts) || 0, max);
};

// PW2: Owner/Admin password lockout policy.
const PASSWORD_MAX_FAILED_ATTEMPTS = Math.max(3, Number(process.env.PASSWORD_MAX_FAILED_ATTEMPTS) || 5);
const PASSWORD_LOCKOUT_MS = Math.max(5, Number(process.env.PASSWORD_LOCKOUT_MINUTES) || 15) * 60 * 1000;

// Shared with service-completion OTP; re-exported for existing callers/tests.
export { generateSecureOtp };

const normalizeRole = (role) => {
  if (!role) return null;
  const normalized = role.toString().trim().toLowerCase();
  if (["owner", "admin", "customer", "technician"].includes(normalized)) {
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  return null;
};

// C1: public self-registration allowlist. Admin/Owner accounts must be
// provisioned through a trusted authorized flow — never public signup/OTP.
export const PUBLIC_SIGNUP_ROLES = ["Customer", "Technician"];

const assertPublicSignupRole = (normRole, rawRole) => {
  if (!normRole) {
    const err = new Error("Invalid role. Allowed roles: Customer, Technician");
    err.statusCode = 400;
    err.code = "INVALID_ROLE";
    err.details = { received: rawRole ?? null, allowed: PUBLIC_SIGNUP_ROLES };
    throw err;
  }
  if (!PUBLIC_SIGNUP_ROLES.includes(normRole)) {
    const err = new Error(
      `${normRole} registration is not allowed via public signup. Contact an authorized administrator.`
    );
    err.statusCode = 403;
    err.code = "PUBLIC_SIGNUP_ROLE_FORBIDDEN";
    err.details = { received: normRole, allowed: PUBLIC_SIGNUP_ROLES };
    throw err;
  }
  return normRole;
};

const mobileAlreadyExistsError = (existingUser, identifier) => {
  const message =
    existingUser.role === "Technician"
      ? "Mobile number already registered as a Technician. Please login with your technician account."
      : "Mobile number already registered as a Customer. Please login with your Customer account.";
  const err = new Error(message);
  err.statusCode = 409;
  err.code = "MOBILE_ALREADY_EXISTS";
  err.details = { identifier, existingRole: existingUser.role };
  return err;
};

const sessionError = (message, code, statusCode = 409) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

/**
 * Issues the access + refresh token pair for every login path.
 *
 * `replaceExistingSessions` is enabled for technicians only: a new login
 * bumps User.tokenVersion (invalidating every older access token), revokes
 * older refresh generations, and force-disconnects the old device's socket.
 */
export const issueSessionForUser = async ({
  user,
  role,
  tokenVersion,
  technicianProfileId = null,
  meta = {},
  replaceExistingSessions = false,
}) => {
  let version = Number(tokenVersion ?? user?.tokenVersion ?? 0);

  if (replaceExistingSessions && role === "Technician") {
    const updated = await User.findOneAndUpdate(
      { _id: user._id, role: "Technician" },
      { $inc: { tokenVersion: 1 } },
      { returnDocument: "after" }
    )
      .select("tokenVersion")
      .lean();

    if (!updated) {
      throw sessionError("Technician account not found", "USER_NOT_FOUND", 404);
    }
    version = updated.tokenVersion ?? 0;

    // Only prune generations older than this one: a concurrent login that
    // bumped again must not have its newer refresh token revoked by us.
    await revokeStaleForUser(user._id, version, "session_replaced");
  }

  const refresh = await issueRefreshToken({
    userId: user._id,
    role,
    tokenVersion: version,
    meta,
  });

  const expiresIn = accessTokenExpiresIn(role);
  const payload = {
    userId: user._id,
    role,
    tokenVersion: version,
    sid: refresh.familyId,
  };
  if (technicianProfileId) {
    payload.technicianProfileId = technicianProfileId;
  }
  const token = signToken(payload, { expiresIn });

  if (replaceExistingSessions && role === "Technician") {
    // A concurrent login may have bumped the generation again. Only the
    // newest generation is allowed to answer successfully.
    const current = await User.findById(user._id)
      .select("tokenVersion")
      .lean();
    if ((current?.tokenVersion ?? 0) !== version) {
      throw sessionError(
        "Another login just completed on this account. Please retry.",
        "CONCURRENT_LOGIN",
        409
      );
    }
    replaceSocketSession(
      getIo(),
      user._id,
      "You have been signed in on another device."
    );
  }

  return {
    token,
    refreshToken: refresh.refreshToken,
    refreshTokenExpiresAt: refresh.expiresAt,
    expiresInSeconds:
      durationToSeconds(expiresIn) ?? refresh.expiresInSeconds,
  };
};

/**
 * Handles user signup and OTP dispatch.
 */
export const signupAndSendOtpInternal = async ({ identifier, role, termsAndServices, privacyPolicy, inviteCode }) => {
  rejectNonStringField(identifier, "identifier", { allowNumber: true });
  rejectNonStringField(role, "role");
  const normRole = normalizeRole(role);
  const rawIdentifier = asTrimmedString(identifier);
  const normalizedIdentifier = normalizeIndianMobile(rawIdentifier);

  if (!normalizedIdentifier) {
    const invalidFormat = Boolean(rawIdentifier);
    const err = new Error(
      invalidFormat
        ? "Invalid mobile number (10 digits, optional +91 prefix)"
        : "Identifier (Mobile Number) required"
    );
    err.statusCode = 400;
    err.code = invalidFormat ? "INVALID_MOBILE_NUMBER" : "VALIDATION_ERROR";
    err.details = { required: ["identifier", "role"] };
    throw err;
  }

  if (!normRole) {
    const err = new Error("Identifier and role required");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    err.details = { required: ["identifier", "role"] };
    throw err;
  }

  // C1: close Admin/Owner self-registration on the public signup path.
  // The persisted role below comes from this validated allowlist, never
  // directly from the request body. inviteCode is intentionally no longer
  // accepted as a bypass — privileged provisioning lives outside signup.
  assertPublicSignupRole(normRole, role);

  // Customer & Technician terms/privacy validation
  if (normRole === "Customer" || normRole === "Technician") {
    const missing = [];
    if (termsAndServices !== true) missing.push("termsAndServices");
    if (privacyPolicy !== true) missing.push("privacyPolicy");

    if (missing.length > 0) {
      const err = new Error(`You must accept ${missing.join(" and ")} to continue`);
      err.statusCode = 400;
      err.code = "TERMS_OR_PRIVACY_NOT_ACCEPTED";
      err.details = {
        required: ["termsAndServices", "privacyPolicy"],
        message: "Both termsAndServices and privacyPolicy must be true",
      };
      throw err;
    }
  }

  // Check duplicate active user
  const existingUser = await User.findOne({ mobileNumber: normalizedIdentifier }).select("_id status role");
  if (existingUser) {
    if (existingUser.status === "Deleted") {
      // Anonymize zombie deleted user to free the mobile number
      const timestamp = Date.now();
      const anonymizedMobile = `deleted_${existingUser._id}_${timestamp}`;
      const anonymizedEmail = `deleted_${existingUser._id}_${timestamp}@example.invalid`;

      await User.updateOne(
        { _id: existingUser._id },
        { $set: { mobileNumber: anonymizedMobile, email: anonymizedEmail } }
      );
    } else {
      throw mobileAlreadyExistsError(existingUser, normalizedIdentifier);
    }
  }

  // Create / update temp user
  const updateFields = {
    identifier: normalizedIdentifier,
    role: normRole,
    tempstatus: "Pending",
  };
  if (termsAndServices === true) {
    updateFields.termsAndServices = true;
    updateFields.termsAndServicesAt = new Date();
  }
  if (privacyPolicy === true) {
    updateFields.privacyPolicy = true;
    updateFields.privacyPolicyAt = new Date();
  }

  const tempUser = await TempUser.findOneAndUpdate(
    { identifier: normalizedIdentifier, role: normRole },
    updateFields,
    { upsert: true, returnDocument: "after" }
  );

  if (!tempUser) {
    const err = new Error("Failed to create signup record");
    err.statusCode = 500;
    err.code = "TEMPUSER_CREATE_FAILED";
    throw err;
  }

  // H1/H2: repeat signup requests share one cooldown + one attempt budget.
  // The check-and-reissue runs transactionally (replica set) so concurrent
  // /signup calls collapse to a single OTP/SMS instead of resetting the
  // attacker's budget or spamming SMS.
  const issuedOtp = await withOtpTxn(async (session) => {
    const opts = session ? { session } : {};
    const latest = await Otp.findOne({
      identifier: normalizedIdentifier,
      role: normRole,
      purpose: "SIGNUP",
    })
      .sort({ createdAt: -1 })
      .session(session || undefined);
    if (latest && Date.now() - new Date(latest.createdAt).getTime() < OTP_RESEND_COOLDOWN_MS) {
      const err = new Error("An OTP was sent recently. Please wait before requesting another.");
      err.statusCode = 429;
      err.code = "OTP_COOLDOWN";
      throw err;
    }
    // Carry the verification budget forward — never reset it on reissue.
    const carriedAttempts = carriedOtpAttempts(latest, OTP_MAX_ATTEMPTS);

    // Clean old SIGNUP OTPs
    await Otp.deleteMany(
      {
        identifier: normalizedIdentifier,
        role: normRole,
        purpose: "SIGNUP",
      },
      opts
    );

    // Generate CSPRNG OTP
    const otp = generateAuthOtp();
    const hashedOtp = await bcrypt.hash(otp, 10);

    // Store OTP
    await Otp.create(
      [
        {
          identifier: normalizedIdentifier,
          role: normRole,
          purpose: "SIGNUP",
          otp: hashedOtp,
          attempts: carriedAttempts,
          expiresAt: Date.now() + OTP_TTL_MS, // 5 minutes
        },
      ],
      opts
    );
    return otp;
  });
  const otp = issuedOtp;

  // QA OT2: per-number daily send budget (across IPs).
  await reserveOtpSend(normalizedIdentifier);
  // Send SMS
  try {
    await sendSms(normalizedIdentifier, otp);
  } catch (smsErr) {
    const err = new Error("Failed to send OTP. Please try again.");
    err.statusCode = 500;
    err.code = "SMS_SEND_FAILED";
    throw err;
  }

  return {
    identifier: normalizedIdentifier,
    role: normRole,
    purpose: "SIGNUP",
    expiresInSeconds: 300,
    otpLength: AUTH_OTP_LENGTH,
  };
};

export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_TTL_MS = 5 * 60 * 1000;

// H1/H2: run the check-and-reissue sequence inside a transaction when the
// topology supports it (replica set in production). The cooldown read and the
// delete+create then serialize, so concurrent resends on any replica collapse
// to a single SMS. Standalone/dev falls back to sequential ops (documented,
// not distributed-safe).
const withOtpTxn = async (fn, label = "OTP operation") => {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(() => fn(session).then((r) => { result = r; }));
    return result;
  } catch (e) {
    if (!isStandaloneTransactionError(e)) throw e;
    if (process.env.NODE_ENV === "production") {
      const err = new Error("Database transactions are required for this operation");
      err.statusCode = 503;
      err.code = "DATABASE_TRANSACTION_UNAVAILABLE";
      throw err;
    }
    console.warn(
      `[authService] standalone topology — retrying ${label} non-transactionally (dev-only fallback)`
    );
    if (session) {
      await session.endSession().catch(() => {});
      session = null;
    }
    return await fn(null);
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
};

/**
 * Resends OTP with 60-second cooldown check.
 *
 * H1: the reissued OTP inherits the previous attempt count (capped) — a
 * resend never resets an attacker's verification budget.
 * H2: cooldown is checked inside the reissue transaction against the shared
 * Otp collection, so it holds across replicas for sequential requests and
 * serializes concurrent ones on a replica set.
 */
export const resendOtpInternal = async ({ identifier, mobileNumber }) => {
  rejectNonStringField(identifier, "identifier", { allowNumber: true });
  rejectNonStringField(mobileNumber, "mobileNumber", { allowNumber: true });
  const finalIdentifier = normalizeIndianMobile(asTrimmedString(identifier) || asTrimmedString(mobileNumber));
  if (!finalIdentifier) {
    const err = new Error("Valid mobile number required (10 digits, optional +91 prefix)");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }

  const issued = await withOtpTxn(async (session) => {
    const opts = session ? { session } : {};
    const lastOtp = await Otp.findOne({ identifier: finalIdentifier })
      .sort({ createdAt: -1 })
      .session(session || undefined);
    if (!lastOtp) {
      const err = new Error("No recent OTP found. Please login or signup again.");
      err.statusCode = 404;
      err.code = "OTP_NOT_FOUND";
      throw err;
    }

    // 60s cooldown check — inside the txn so concurrent resends serialize.
    if (Date.now() - new Date(lastOtp.createdAt).getTime() < OTP_RESEND_COOLDOWN_MS) {
      const err = new Error("Please wait before retrying");
      err.statusCode = 429;
      err.code = "OTP_COOLDOWN";
      throw err;
    }

    const { role, purpose } = lastOtp;
    if (role === "Owner" && purpose !== "SIGNUP") {
      const err = new Error("Owner can only resend OTP for signup");
      err.statusCode = 403;
      err.code = "FORBIDDEN";
      throw err;
    }

    // H1: carry the verification budget forward — never reset it on resend.
    const carriedAttempts = carriedOtpAttempts(lastOtp, OTP_MAX_ATTEMPTS);

    await Otp.deleteMany({ identifier: finalIdentifier, role, purpose }, opts);

    const otp = generateAuthOtp();
    const hashedOtp = await bcrypt.hash(otp, 10);

    const [created] = await Otp.create(
      [
        {
          identifier: finalIdentifier,
          role,
          purpose,
          otp: hashedOtp,
          attempts: carriedAttempts,
          expiresAt: Date.now() + OTP_TTL_MS,
        },
      ],
      opts
    );
    return { created, otp, role, purpose };
  });

  await reserveOtpSend(finalIdentifier);
  try {
    await sendSms(finalIdentifier, issued.otp);
  } catch (smsErr) {
    const err = new Error("Failed to send OTP. Please try again.");
    err.statusCode = 500;
    err.code = "SMS_SEND_FAILED";
    throw err;
  }

  return {
    identifier: finalIdentifier,
    role: issued.role,
    purpose: issued.purpose,
    expiresInSeconds: 300,
    cooldownSeconds: 60,
    otpLength: AUTH_OTP_LENGTH,
  };
};

const completeSignup = async ({ record, finalIdentifier, session }) => {
  const opts = session ? { session } : {};
  const tempUser = await TempUser.findOne({
    identifier: finalIdentifier,
    role: record.role,
  }).session(session || undefined);
  if (!tempUser) {
    const err = new Error("No signup request found. Please signup first.");
    err.statusCode = 404;
    err.code = "TEMPUSER_NOT_FOUND";
    throw err;
  }

  let user = await User.findOne({ mobileNumber: finalIdentifier }).session(
    session || undefined
  );
  if (user) {
    if (user.role !== record.role) {
      throw mobileAlreadyExistsError(user, finalIdentifier);
    }
    if (user.status === "Deleted") {
      const err = new Error("Account deleted");
      err.statusCode = 403;
      err.code = "ACCOUNT_DELETED";
      throw err;
    }
    if (user.status === "Blocked") {
      const err = new Error("Account blocked");
      err.statusCode = 403;
      err.code = "ACCOUNT_BLOCKED";
      throw err;
    }
  } else {
    try {
      const created = await User.create(
        [
          {
            role: record.role,
            mobileNumber: finalIdentifier,
            status: "Active",
            termsAndServices: tempUser.termsAndServices || false,
            privacyPolicy: tempUser.privacyPolicy || false,
            termsAndServicesAt: tempUser.termsAndServicesAt || null,
            privacyPolicyAt: tempUser.privacyPolicyAt || null,
          },
        ],
        opts
      );
      user = created[0];
    } catch (err) {
      if (!session && err?.code === 11000) {
        user = await User.findOne({ mobileNumber: finalIdentifier });
        if (!user || user.role !== record.role) {
          throw user ? mobileAlreadyExistsError(user, finalIdentifier) : err;
        }
      } else {
        throw err;
      }
    }
  }

  let technicianProfile = null;
  if (record.role === "Technician") {
    try {
      technicianProfile = await TechnicianProfile.findOneAndUpdate(
        { userId: user._id },
        {
          $setOnInsert: {
            userId: user._id,
            location: null,
            workStatus: "pending",
            profileComplete: false,
          },
        },
        {
          upsert: true,
          returnDocument: "after",
          session: session || undefined,
          setDefaultsOnInsert: true,
        }
      );
    } catch (err) {
      if (!session && err?.code === 11000) {
        technicianProfile = await TechnicianProfile.findOne({ userId: user._id });
      } else {
        throw err;
      }
    }
  }

  await TempUser.deleteOne(
    { identifier: finalIdentifier, role: record.role },
    opts
  );
  await Otp.deleteMany(
    { identifier: finalIdentifier, role: record.role },
    opts
  );

  return { user, technicianProfile };
};

/**
 * Verifies OTP for SIGNUP or LOGIN in a transaction-safe manner.
 */
export const verifyOtpInternal = async ({
  identifier,
  mobileNumber,
  otp,
  role,
  meta = {},
}) => {
  rejectNonStringField(identifier, "identifier", { allowNumber: true });
  rejectNonStringField(mobileNumber, "mobileNumber", { allowNumber: true });
  rejectNonStringField(otp, "otp", { allowNumber: true });
  rejectNonStringField(role, "role");
  const normalizedOtp = asTrimmedString(otp);
  const finalIdentifier = normalizeIndianMobile(asTrimmedString(identifier) || asTrimmedString(mobileNumber));
  if (!finalIdentifier || !normalizedOtp) {
    const err = new Error("Identifier and OTP required");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    err.details = { required: ["identifier", "otp"] };
    throw err;
  }

  // H1: atomically consume exactly one verification attempt BEFORE comparing.
  // The $inc + attempts<$lt filter run as a single atomic update, so N
  // concurrent wrong guesses consume N distinct attempts and the
  // (MAX+1)-th concurrent guess always fails closed — no read-then-increment
  // race. A correct guess also consumes its attempt; the record is deleted
  // on success below, so the budget never wrongly blocks a valid OTP.
  // QA OT2: per-number daily failure lock (across OTP records and IPs).
  await assertOtpVerifyAllowed(finalIdentifier);
  const record = await Otp.findOneAndUpdate(
    {
      identifier: finalIdentifier,
      verified: false,
      otp: { $exists: true },
      expiresAt: { $gte: Date.now() },
      attempts: { $lt: OTP_MAX_ATTEMPTS },
    },
    { $inc: { attempts: 1 } },
    { returnDocument: "after", sort: { createdAt: -1 } }
  );
  if (!record) {
    const exhausted = await Otp.findOne({
      identifier: finalIdentifier,
      verified: false,
      otp: { $exists: true },
      expiresAt: { $gte: Date.now() },
      attempts: { $gte: OTP_MAX_ATTEMPTS },
    })
      .sort({ createdAt: -1 })
      .lean();
    if (exhausted) {
      const err = new Error("Too many attempts. Request new OTP.");
      err.statusCode = 429;
      err.code = "OTP_TOO_MANY_ATTEMPTS";
      throw err;
    }
    const err = new Error("OTP expired, invalid, or already used");
    err.statusCode = 400;
    err.code = "OTP_INVALID_OR_EXPIRED";
    throw err;
  }

  const isMatch = await bcrypt.compare(normalizedOtp, record.otp);
  if (!isMatch) {
    await recordOtpFailure(finalIdentifier);
    const remainingAttempts = Math.max(0, OTP_MAX_ATTEMPTS - record.attempts);
    const err = new Error(`Invalid OTP. ${remainingAttempts} attempts remaining`);
    err.statusCode = 400;
    err.code = "OTP_INVALID";
    err.details = { attemptsRemaining: remainingAttempts };
    throw err;
  }
  await clearOtpFailures(finalIdentifier);

  if (record.purpose === "SIGNUP") {
    // C1: OTP completion cannot bypass the public-signup allowlist, even if a
    // stale/forged OTP record carries a privileged role.
    assertPublicSignupRole(record.role, record.role);

    const { user, technicianProfile } = await withOtpTxn(
      (session) => completeSignup({ record, finalIdentifier, session }),
      "signup verification"
    );

    if (record.role === "Technician") {
      broadcastAdminUnreadCounts(getIo());
      emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
        action: "registered",
        technicianProfileId: technicianProfile?._id ? String(technicianProfile._id) : null,
      });
    }

    // 🔔 Welcome notification (socket + FCM; best-effort)
    sendWelcomeNotification({
      userId: user._id,
      role: record.role,
      isNewSignup: true,
      userName: [user.fname, user.lname].filter(Boolean).join(" ").trim(),
      technicianProfileId: technicianProfile?._id || null,
    }).catch((e) => console.warn("Welcome notification error:", e.message));

    const session = await issueSessionForUser({
      user,
      role: record.role,
      tokenVersion: user.tokenVersion ?? 0,
      technicianProfileId: technicianProfile?._id || null,
      meta,
      // First login on a brand-new signup; nothing older to replace.
      replaceExistingSessions: false,
    });

    return {
      ...session,
      user: {
        _id: user._id,
        fname: user.fname || "",
        lname: user.lname || "",
        mobileNumber: user.mobileNumber,
        email: user.email || "",
        role: record.role,
        profileComplete: false,
      },
      technicianProfileId: technicianProfile?._id || null,
    };
  } else if (record.purpose === "LOGIN") {
    await Otp.updateOne({ _id: record._id }, { $set: { verified: true } });

    if (["Owner", "Admin"].includes(record.role)) {
      const err = new Error("Owner/Admin accounts use phone number and password login only");
      err.statusCode = 403;
      err.code = "PASSWORD_ONLY_LOGIN";
      throw err;
    }

    const user = await User.findOne({ mobileNumber: finalIdentifier, role: record.role });
    if (!user) {
      const err = new Error("User account not found.");
      err.statusCode = 404;
      err.code = "USER_NOT_FOUND";
      throw err;
    }

    if (user.status === "Deleted") {
      const err = new Error("Account deleted");
      err.statusCode = 403;
      err.code = "ACCOUNT_DELETED";
      throw err;
    }

    if (user.status === "Blocked") {
      const err = new Error("Account blocked");
      err.statusCode = 403;
      err.code = "ACCOUNT_BLOCKED";
      throw err;
    }

    if (user.role === "Technician") {
      const techProfile = await TechnicianProfile.findOne({ userId: user._id }).select("workStatus");
      if (techProfile?.workStatus === "deleted") {
        const err = new Error("Account deleted");
        err.statusCode = 403;
        err.code = "ACCOUNT_DELETED";
        throw err;
      }
    }

    await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    await Otp.deleteOne({ _id: record._id });

    let technicianProfileId = null;
    if (user.role === "Technician") {
      const tech = await TechnicianProfile.findOne({ userId: user._id }).select("_id");
      technicianProfileId = tech?._id || null;
    }

    // Technicians are single-device: this login invalidates older sessions
    // and force-disconnects the previous device.
    const session = await issueSessionForUser({
      user,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
      technicianProfileId,
      meta,
      replaceExistingSessions: user.role === "Technician",
    });

    // 🔔 Welcome-back notification (socket + FCM; best-effort)
    sendWelcomeNotification({
      userId: user._id,
      role: user.role,
      isNewSignup: false,
      userName: [user.fname, user.lname].filter(Boolean).join(" ").trim(),
      technicianProfileId,
    }).catch((e) => console.warn("Welcome notification error:", e.message));

    return {
      ...session,
      user: {
        _id: user._id,
        fname: user.fname || "",
        lname: user.lname || "",
        mobileNumber: user.mobileNumber,
        email: user.email || "",
        role: user.role,
        profileComplete: user.profileComplete || false,
      },
      technicianProfileId,
    };
  } else {
    const err = new Error("Invalid OTP purpose");
    err.statusCode = 400;
    err.code = "OTP_PURPOSE_INVALID";
    throw err;
  }
};

/**
 * Sets password for Owner post-OTP verification.
 */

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

export const setPasswordInternal = async ({ userId, password }) => {
  if (!userId) {
    const err = new Error("Unauthorized");
    err.statusCode = 401;
    err.code = "UNAUTHORIZED";
    throw err;
  }

  rejectNonStringField(password, "password");

  if (!password) {
    const err = new Error("Password is required");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }

  if (password.length < 8) {
    const err = new Error("Password must be at least 8 characters long");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }

  // H7: upper bound keeps the approved minimum intact while preventing
  // oversized-input abuse against the password hasher (bcrypt silently
  // truncates past 72 bytes, which would otherwise give a false sense of
  // added strength and burn CPU).
  if (password.length > 128) {
    const err = new Error("Password must not exceed 128 characters");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }
  assertPasswordStrength(password);

  const user = await User.findById(userId);
  if (!user) {
    const err = new Error("User not found");
    err.statusCode = 404;
    err.code = "USER_NOT_FOUND";
    throw err;
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  user.password = hashedPassword;
  // H4+H7: a password change revokes every previously issued token (including
  // the one used for this call) — the user re-authenticates for a new session.
  user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
  await user.save();

  return true;
};

/**
 * H4: explicitly revoke all sessions for a user (role change, suspension
 * lift, admin security action). No current code path mutates User.role —
 * verified by audit — so this is the designated hook for any future
 * privileged-account lifecycle change: bump, then re-issue.
 */
export const bumpTokenVersion = async (userId) => {
  if (!userId) {
    const err = new Error("userId required");
    err.statusCode = 400;
    throw err;
  }
  const updated = await User.findByIdAndUpdate(
    userId,
    { $inc: { tokenVersion: 1 } },
    { returnDocument: "after" }
  ).select("tokenVersion");
  if (!updated) {
    const err = new Error("User not found");
    err.statusCode = 404;
    throw err;
  }
  return updated.tokenVersion ?? 0;
};

/**
 * Handles user login (password for Owner/Admin, OTP request for Customer/Technician).
 */
export const loginInternal = async ({
  identifier,
  mobileNumber,
  role,
  password,
  privileged,
  meta = {},
}) => {
  rejectNonStringField(identifier, "identifier", { allowNumber: true });
  rejectNonStringField(mobileNumber, "mobileNumber", { allowNumber: true });
  rejectNonStringField(role, "role");
  rejectNonStringField(password, "password");

  const finalIdentifier = normalizeIndianMobile(asTrimmedString(identifier) || asTrimmedString(mobileNumber));
  const requestedRole = privileged ? null : normalizeRole(role);

  if (!finalIdentifier) {
    const err = new Error("Valid mobile number required (10 digits, optional +91 prefix)");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }

  const wantsPassword = privileged || ["Owner", "Admin"].includes(requestedRole);
  if (wantsPassword && (!password || password.length === 0)) {
    const err = new Error("Password is required for login");
    err.statusCode = 400;
    err.code = "PASSWORD_REQUIRED";
    throw err;
  }

  const invalidCredentialsError = () => {
    const err = new Error("Invalid mobile number or password");
    err.statusCode = 401;
    err.code = "INVALID_CREDENTIALS";
    return err;
  };

  const user = await User.findOne({ mobileNumber: finalIdentifier })
    .select("+password role status tokenVersion assignedDistricts adminPermissions failedPasswordAttempts passwordLockedUntil")
    .populate("assignedDistricts", "_id name city state active");
  if (!user && wantsPassword) {
    // N1: the Owner/Admin password path must not reveal which numbers exist.
    throw invalidCredentialsError();
  }
  if (!user) {
    const err = new Error("User not found. Please signup first.");
    err.statusCode = 404;
    err.code = "USER_NOT_FOUND";
    throw err;
  }

  const normalizedRole = user.role;
  if (!privileged && requestedRole && requestedRole !== user.role) {
    if (wantsPassword || ["Owner", "Admin"].includes(user.role)) {
      throw invalidCredentialsError();
    }
    const err = new Error(
      `This account is registered as a ${user.role}. Please use the ${user.role} app to login.`
    );
    err.statusCode = 403;
    err.code = "ROLE_MISMATCH";
    err.details = { registeredRole: user.role, requestedRole };
    throw err;
  }

  if (user.status === "Blocked") {
    if (wantsPassword || ["Owner", "Admin"].includes(user.role)) {
      throw invalidCredentialsError();
    }
    const err = new Error("Account is blocked. Please contact support.");
    err.statusCode = 403;
    err.code = "ACCOUNT_BLOCKED";
    throw err;
  }

  if (user.status === "Deleted") {
    if (wantsPassword || ["Owner", "Admin"].includes(user.role)) {
      throw invalidCredentialsError();
    }
    const err = new Error("Account deleted");
    err.statusCode = 403;
    err.code = "ACCOUNT_DELETED";
    throw err;
  }

  // Owner & Admin password login
  if (privileged || normalizedRole === "Owner" || normalizedRole === "Admin") {
    if (privileged && !["Owner", "Admin"].includes(user.role)) {
      // Do not disclose that a non-privileged account exists for this number.
      throw invalidCredentialsError();
    }

    if (!user.password || !password) {
      throw invalidCredentialsError();
    }

    // PW2: per-account lockout (the IP limiter alone allows distributed guessing).
    if (user.passwordLockedUntil && new Date(user.passwordLockedUntil) > new Date()) {
      const retryAfterSeconds = Math.ceil((new Date(user.passwordLockedUntil).getTime() - Date.now()) / 1000);
      const err = new Error(`Too many failed attempts. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`);
      err.statusCode = 429;
      err.code = "ACCOUNT_LOCKED";
      err.retryAfterSeconds = retryAfterSeconds;
      throw err;
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      const updated = await User.findOneAndUpdate(
        { _id: user._id },
        { $inc: { failedPasswordAttempts: 1 } },
        { returnDocument: "after", projection: { failedPasswordAttempts: 1 } }
      );
      if ((updated?.failedPasswordAttempts || 0) >= PASSWORD_MAX_FAILED_ATTEMPTS) {
        await User.updateOne(
          { _id: user._id },
          { $set: { passwordLockedUntil: new Date(Date.now() + PASSWORD_LOCKOUT_MS), failedPasswordAttempts: 0 } }
        );
      }
      const err = new Error("Invalid mobile number or password");
      err.statusCode = 401;
      err.code = "INVALID_CREDENTIALS";
      throw err;
    }

    await User.updateOne(
      { _id: user._id },
      { $set: { lastLoginAt: new Date(), failedPasswordAttempts: 0, passwordLockedUntil: null } }
    );

    // Owner/Admin remain multi-device: every login gets its own family.
    const session = await issueSessionForUser({
      user,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
      meta,
      replaceExistingSessions: false,
    });

    const isAdminAccount = user.role === "Admin";
    return {
      type: "PASSWORD_LOGIN",
      ...session,
      userId: user._id,
      role: user.role,
      assignedDistricts: isAdminAccount
        ? (Array.isArray(user.assignedDistricts)
            ? user.assignedDistricts.map((d) => ({
                _id: String(d._id || d),
                name: d.name || "",
                city: d.city || "",
                state: d.state || "",
                active: d.active !== false,
              }))
            : [])
        : [],
      adminPermissions: isAdminAccount
        ? normalizeAdminPermissions(user.adminPermissions)
        : null,
    };
  }

  // Customer & Technician OTP login
  if (normalizedRole === "Technician") {
    const techProfile = await TechnicianProfile.findOne({ userId: user._id }).select("workStatus");
    if (techProfile?.workStatus === "deleted") {
      const err = new Error("Account deleted");
      err.statusCode = 403;
      err.code = "ACCOUNT_DELETED";
      throw err;
    }
  }

  // QA OT2: login OTPs share the resend cooldown and carry the attempt budget,
  // so repeated /login calls cannot mint fresh 5-guess budgets.
  const lastLoginOtp = await Otp.findOne({
    identifier: finalIdentifier,
    role: normalizedRole,
    purpose: "LOGIN",
  }).sort({ createdAt: -1 });
  if (lastLoginOtp && Date.now() - new Date(lastLoginOtp.createdAt).getTime() < OTP_RESEND_COOLDOWN_MS) {
    const err = new Error("An OTP was sent recently. Please wait before requesting another.");
    err.statusCode = 429;
    err.code = "OTP_COOLDOWN";
    throw err;
  }
  const carriedLoginAttempts = carriedOtpAttempts(lastLoginOtp, OTP_MAX_ATTEMPTS);
  await reserveOtpSend(finalIdentifier);

  await Otp.deleteMany({
    identifier: finalIdentifier,
    role: normalizedRole,
    purpose: "LOGIN",
  });

  const otp = generateAuthOtp();
  const hashedOtp = await bcrypt.hash(otp, 10);

  await Otp.create({
    identifier: finalIdentifier,
    role: normalizedRole,
    purpose: "LOGIN",
    otp: hashedOtp,
    attempts: carriedLoginAttempts,
    expiresAt: Date.now() + OTP_TTL_MS,
  });

  try {
    await sendSms(finalIdentifier, otp);
  } catch (smsErr) {
    const err = new Error("Failed to send OTP. Please try again.");
    err.statusCode = 500;
    err.code = "SMS_SEND_FAILED";
    throw err;
  }

  return {
    type: "OTP_SENT",
    identifier: finalIdentifier,
    role: normalizedRole,
    purpose: "LOGIN",
    expiresInSeconds: 300,
    otpLength: AUTH_OTP_LENGTH,
  };
};

/**
 * Accepts Terms and Privacy policy for authenticated user.
 */
export const acceptTermsInternal = async ({ userId, termsAndServices, privacyPolicy }) => {
  if (!userId) {
    const err = new Error("Unauthorized");
    err.statusCode = 401;
    err.code = "UNAUTHORIZED";
    throw err;
  }

  const updateData = {};
  if (termsAndServices === true) {
    updateData.termsAndServices = true;
    updateData.termsAndServicesAt = new Date();
  }
  if (privacyPolicy === true) {
    updateData.privacyPolicy = true;
    updateData.privacyPolicyAt = new Date();
  }

  if (Object.keys(updateData).length === 0) {
    const err = new Error("Provide either termsAndServices: true or privacyPolicy: true");
    err.statusCode = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }

  const user = await User.findByIdAndUpdate(userId, updateData, { returnDocument: "after" }).select("-password");
  if (!user) {
    const err = new Error("User not found");
    err.statusCode = 404;
    err.code = "USER_NOT_FOUND";
    throw err;
  }

  return {
    termsAndServices: user.termsAndServices,
    privacyPolicy: user.privacyPolicy,
    termsAndServicesAt: user.termsAndServicesAt,
    privacyPolicyAt: user.privacyPolicyAt,
  };
};

/**
 * Checks user existence by identifier (Admin/Owner debug).
 */
export const checkUserByIdentifierInternal = async (identifier) => {
  if (!identifier) {
    const err = new Error("Identifier required");
    err.statusCode = 400;
    throw err;
  }

  const user = await User.findOne({ mobileNumber: identifier }).select(
    "+password _id role fname lname mobileNumber email status createdAt"
  );
  if (!user) {
    const err = new Error("User not found with this identifier");
    err.statusCode = 404;
    err.result = { identifier };
    throw err;
  }

  const hasPassword = !!user.password;
  const techProfile = await TechnicianProfile.findOne({ userId: user._id }).select("_id workStatus");
  const userObj = user.toObject();
  delete userObj.password;

  return {
    user: userObj,
    hasPassword,
    hasTechnicianProfile: !!techProfile,
    technicianProfile: techProfile || null,
  };
};
