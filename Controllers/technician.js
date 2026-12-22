import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import User from "../Schemas/User.js";
import Service from "../Schemas/Service.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import { broadcastPendingJobsToTechnician } from "../Utils/technicianMatching.js";
import { geoAdd, geoRemove, setTechLastPing, getTechLastPing } from "../Utils/technicianGeo.js";
import { handleLocationUpdate, revalidateActiveBroadcasts } from "../Utils/technicianLocation.js";
import { getGpsState, normalizeCoordinates } from "../Utils/locationConfig.js";
import { revokeSocketSession } from "../Utils/socketSessionControl.js";
import {
  resolveZoneFromCoordinates,
  resolveDistrictAndZoneFromCoordinates,
} from "../Utils/resolveZoneFromCoordinates.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import { getAvailabilitySnapshot } from "../Services/serviceAvailabilityService.js";
import CityZone from "../Schemas/CityZone.js";
import { okLegacy } from "../Utils/apiResponse.js";
import { getIo } from "../Utils/ioAccess.js";
import { emitJobsChanged, sendPushNotification } from "../Utils/sendNotification.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { emitTechnicianStateChanged, emitTechnicianForcedOffline } from "../Utils/technicianRealtime.js";
import { broadcastAdminUnreadCounts } from "./adminNotificationController.js";
import { SOCKET_ROOMS, SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { getDekForKycDoc, decryptBankDetails } from "../Utils/kycFieldCrypto.js";
import { maskAccount } from "../Utils/kycPrivacy.js";
import { writeAuditLog } from "../Utils/audit.js";
import { assertNoUnreviewedSkillAdds } from "../Services/skillRequestService.js";
import { getAllowedDistrictIds, getAllowedZoneIds, getTechnicianCoverageState } from "../Services/technicianEligibilityService.js";
import {
  assertTechnicianInAdminDistrict,
  buildTechnicianDistrictFilter,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const getTechnicianPermissionZoneIds = (technician) =>
  [...new Set((technician?.enabledCityZoneIds || []).map((z) => String(z._id || z)).filter(Boolean))];

// Strict mapping gate shared by onboarding, profile update and add-skills.
// Returns service IDs that have no active mapping in any of the technician's
// permitted zones. No zones yet (onboarding) => allow profile skills; job
// eligibility will still block until a zone is granted.
const findSkillsBlockedByZone = async ({ technician, serviceIds }) => {
  const zoneIds = getTechnicianPermissionZoneIds(technician);
  if (!zoneIds.length || !serviceIds.length) return [];

  const mappings = await ZoneServiceMapping.find({
    zoneId: { $in: zoneIds },
    serviceId: { $in: serviceIds },
    active: true,
  })
    .select("serviceId")
    .lean();

  const approved = new Set(mappings.map((m) => String(m.serviceId)));
  return serviceIds
    .map((id) => String(id?._id || id))
    .filter((id) => !approved.has(id));
};

// C3: masked-bank policy for ordinary list/detail responses. Full bank values
// are only returned to the owning technician (self-service) or via the audited
// KYC full-PII endpoint; everyone else sees masked values.
const maskHolderName = (name) => {
  if (!name) return name;
  const s = String(name).trim();
  if (s.length <= 1) return "***";
  return `${s[0]}***`;
};

const maskUpiId = (upi) => {
  if (!upi) return upi;
  const s = String(upi);
  const at = s.lastIndexOf("@");
  if (at <= 0) return maskAccount(s);
  return `***${s.slice(at)}`;
};

const maskIfscCode = (ifsc) => {
  if (!ifsc) return ifsc;
  const s = String(ifsc);
  if (s.length <= 4) return "****";
  return `${s.slice(0, 4)}***`;
};

const sanitizeBankDetails = (bank, { full = false } = {}) => {
  if (!bank) return bank;
  if (full) return bank;
  const masked = {
    ...bank,
    accountHolderName: maskHolderName(bank.accountHolderName ?? bank.accountName),
    accountNumber: maskAccount(bank.accountNumber),
    ifscCode: maskIfscCode(bank.ifscCode),
    upiId: maskUpiId(bank.upiId),
  };
  // Legacy alias: never leave the unmasked holder name beside the masked one.
  if (masked.accountName && masked.accountName !== masked.accountHolderName) {
    masked.accountName = masked.accountHolderName;
  }
  return masked;
};

import OperationalCity from "../Schemas/OperationalCity.js";
import { containsRegex } from "../Utils/safeQuery.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";
import { ensureApprovedDistrictZones } from "../Services/technicianDistrictService.js";
import { assertTechnicianActivationPrerequisites } from "../Services/technicianApprovalService.js";

// ================= UPDATE TECHNICIAN LIVE LOCATION ================= //sk
export const updateTechnicianLocation = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;
    const { latitude, longitude, accuracy, isMocked } = req.body;

    if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
      return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    }
    const coords = normalizeCoordinates(latitude, longitude, { accuracy, isMocked });
    if (!coords.valid) {
      if (coords.reason === "MOCK_GPS_DETECTED") {
        await writeAuditLog({
          actor: req.user?.userId || technicianProfileId,
          actorRole: req.user?.role || "Technician",
          action: "MOCK_GPS_DETECTED",
          targetType: "TechnicianProfile",
          targetId: technicianProfileId,
          reason: "Mock GPS location rejected on REST /location",
          metadata: { latitude, longitude, accuracy: accuracy ?? null },
        }).catch(() => {});
      }
      return res.status(400).json({
        success: false,
        code: coords.reason || "INVALID_COORDINATES",
        message:
          coords.reason === "GPS_INACCURATE"
            ? "GPS accuracy is too low. Move to an open area and try again."
            : coords.reason === "MOCK_GPS_DETECTED"
              ? "Mock GPS locations are not permitted"
              : "Invalid coordinates",
        result: {
          accuracy: coords.accuracy ?? null,
          maxAccuracyMeters: coords.maxAccuracyMeters ?? null,
        },
      });
    }

    const result = await handleLocationUpdate(
      technicianProfileId,
      coords.latitude,
      coords.longitude,
      req.io,
      "http",
      { accuracy: coords.accuracy, isMocked, capturedAt: req.body?.capturedAt }
    );

    const message = result.matchCalculation
      ? result.success === false
        ? result.message || "Location updated but job matching failed"
        : "Location updated and jobs calculated"
      : "Location updated (matching rate limited)";

    return res.json({
      success: true,
      message,
      result
    });
  } catch (error) {
    console.error("updateTechnicianLocation Error:", error);
    return res.status(500).json({ success: false, message: error.message, result: { error: error.message } });
  }
};

const MAX_FCM_TOKENS = 5;

// ================= REGISTER / UNREGISTER FCM PUSH TOKEN =================
// Called by the app on login/foreground. `unregister: true` removes the token
// (logout / device removed). Keeps a small per-device cap; tokens are also
// pruned automatically when FCM reports device-not-registered on send.
export const registerTechnicianFcmToken = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;
    const { token, unregister } = req.body || {};

    if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
      return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    }
    if (!token || typeof token !== "string" || token.length < 10 || token.length > 4096) {
      return res.status(400).json({ success: false, message: "Invalid FCM token", result: {} });
    }

    if (unregister) {
      await TechnicianProfile.updateOne(
        { _id: technicianProfileId },
        { $pull: { fcmTokens: token } }
      );
      console.log(`📴 FCM token unregistered for tech ${technicianProfileId}`);
    } else {
      // Register with dedupe + cap: keep newest MAX_FCM_TOKENS tokens.
      const profile = await TechnicianProfile.findById(technicianProfileId)
        .select("fcmTokens")
        .lean();
      let tokens = (profile?.fcmTokens || []).filter((t) => t !== token);
      tokens.push(token);
      if (tokens.length > MAX_FCM_TOKENS) tokens = tokens.slice(-MAX_FCM_TOKENS);

      await TechnicianProfile.updateOne(
        { _id: technicianProfileId },
        { $set: { fcmTokens: tokens } }
      );
      console.log(`📱 FCM token registered for tech ${technicianProfileId} (${tokens.length}/${MAX_FCM_TOKENS})`);
    }

    return res.json({ success: true, message: "FCM token updated" });
  } catch (error) {
    console.error("registerTechnicianFcmToken Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message, result: {} });
  }
};

const isValidObjectId = mongoose.Types.ObjectId.isValid;
const TECHNICIAN_STATUSES = ["pending", "trained", "approved", "suspended", "deleted"];

const validateSkills = (skills) => {
  if (skills === undefined) return true;
  if (!Array.isArray(skills)) return false;
  return skills.every((item) => {
    if (!item) return false;
    const sid = item.serviceId?._id || item.serviceId || item;
    return sid && isValidObjectId(sid);
  });
};

const normalizeServiceIdsInput = (body) => {
  const raw = body?.serviceIds ?? body?.serviceId;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];

  const normalized = list
    .map((v) => (typeof v === "string" ? v.trim() : v))
    .filter(Boolean)
    .map(String);

  // de-dupe
  return Array.from(new Set(normalized));
};

/* ================= HELPER: ENRICH TECHNICIAN WITH ACTIVATION STATUS & BANK DETAILS ================= */
// C3: `includeFullBank` defaults to false — ordinary callers receive MASKED
// bank values. Pass `includeFullBank: true` only for the owning technician's
// self-service read. Never log decrypted values (only the technician id).
const enrichTechnicianWithActivationStatus = async (technicianDoc, opts = {}) => {
  const { includeFullBank = false, preloadedKyc, hasPreloadedKyc = false } = opts || {};
  try {
    if (!technicianDoc) return null;

    const techObj = technicianDoc.toObject ? technicianDoc.toObject() : { ...technicianDoc };

    // Reuse batch-fetched KYC record when available to eliminate N+1 queries.
    const kyc = hasPreloadedKyc
      ? preloadedKyc || null
      : await TechnicianKyc.findOne({ technicianId: technicianDoc._id });

    const isKycApproved = Boolean(kyc && kyc.verificationStatus === "approved");
    const isBankVerified = Boolean(
      kyc && (kyc.bankVerified === true || kyc.bankVerificationStatus === "approved")
    );
    const isTrainingCompleted = technicianDoc.trainingCompleted === true;

    // Decrypt & populate bank details on technician object if present on KYC
    if (kyc && kyc.bankDetails) {
      try {
        const dek = await getDekForKycDoc(kyc);
        const plainBank = decryptBankDetails(kyc.bankDetails, dek) || {};
        const fullBank = {
          accountHolderName: plainBank.accountHolderName || techObj.bankDetails?.accountName || techObj.bankDetails?.accountHolderName || null,
          accountNumber: plainBank.accountNumber || techObj.bankDetails?.accountNumber || null,
          bankName: plainBank.bankName || techObj.bankDetails?.bankName || null,
          branchName: plainBank.branchName || techObj.bankDetails?.branchName || null,
          ifscCode: plainBank.ifscCode || techObj.bankDetails?.ifscCode || null,
          upiId: plainBank.upiId || techObj.bankDetails?.upiId || null,
        };
        techObj.bankDetails = sanitizeBankDetails(fullBank, { full: includeFullBank });
        techObj.isBankVerified = isBankVerified;
        techObj.bankVerified = isBankVerified;
      } catch (decErr) {
        console.error("Error decrypting bank details for tech:", technicianDoc._id, decErr.message);
      }
    } else if (techObj.bankDetails) {
      // Legacy profile-level bank details — mask them the same way.
      techObj.bankDetails = sanitizeBankDetails(techObj.bankDetails, { full: includeFullBank });
    }

    // Active = KYC + Training + final workStatus approved (Bank verification is for payouts)
    techObj.isActiveTechnician =
      isKycApproved && isTrainingCompleted && techObj.workStatus === "approved";

    return techObj;
  } catch (error) {
    console.error("enrichTechnicianWithActivationStatus error:", error);
    return technicianDoc;
  }
};

/* ================= HELPER: ENFORCE ONLINE PREREQUISITE INTEGRITY ================= */
const enforceOnlinePrerequisites = async (technicianDoc, opts = {}) => {
  const { preloadedKyc, hasPreloadedKyc = false } = opts || {};
  try {
    if (!technicianDoc) return null;

    const techObj = technicianDoc.toObject ? technicianDoc.toObject() : technicianDoc;

    // Online status is only valid if ALL prerequisites are met
    const canBeOnline =
      techObj.trainingCompleted === true &&
      techObj.workStatus === "approved";

    // Also check KYC approval (skip DB query if caller already supplied preloadedKyc or isActiveTechnician proved approval)
    if (canBeOnline) {
      let isApproved = techObj.isActiveTechnician === true;
      if (!isApproved) {
        const kyc = hasPreloadedKyc
          ? preloadedKyc || null
          : await TechnicianKyc.findOne({
              technicianId: technicianDoc._id || technicianDoc.technicianId,
            })
              .select("verificationStatus")
              .lean();
        isApproved = Boolean(kyc && kyc.verificationStatus === "approved");
      }

      if (!isApproved) {
        techObj.availability = techObj.availability || {};
        techObj.availability.isOnline = false;
        console.warn(
          `⚠️ Enforced offline for technician ${technicianDoc._id}: KYC not approved`
        );
      }
    } else {
      // Force offline if prerequisites not met
      techObj.availability = techObj.availability || {};
      techObj.availability.isOnline = false;
    }

    return techObj;
  } catch (error) {
    console.error("enforceOnlinePrerequisites error:", error);
    return technicianDoc;
  }
};

const enrichAndEnforceTechniciansBatch = async (technicians = [], { includeFullBank = false } = {}) => {
  if (!Array.isArray(technicians) || technicians.length === 0) return [];

  const techIds = technicians.map((t) => t?._id).filter(Boolean);
  const kycDocs =
    techIds.length > 0
      ? await TechnicianKyc.find({ technicianId: { $in: techIds } })
      : [];
  const kycByTechId = new Map(
    kycDocs.map((doc) => [String(doc.technicianId), doc])
  );

  return Promise.all(
    technicians.map(async (tech) => {
      const kyc = kycByTechId.get(String(tech._id)) || null;
      const enriched = await enrichTechnicianWithActivationStatus(tech, {
        includeFullBank,
        preloadedKyc: kyc,
        hasPreloadedKyc: true,
      });
      const enforced = await enforceOnlinePrerequisites(enriched, {
        preloadedKyc: kyc,
        hasPreloadedKyc: true,
      });
      const coverage = getTechnicianCoverageState(enforced);
      return {
        ...enforced,
        coveragePending: coverage.coveragePending,
        coverageStatus: coverage.status,
        allowedDistrictCount: coverage.allowedDistrictCount,
        allowedZoneCount: coverage.allowedZoneCount,
      };
    })
  );
};

/* ================= ADD TECHNICIAN SKILLS (APPEND) ================= */
export const addTechnicianSkills = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const { experienceYears } = req.body;
    if (experienceYears !== undefined && experienceYears > 15) {
      return res.status(400).json({
        success: false,
        message: "Experience cannot exceed 15 years",
        result: {},
      });
    }

    const serviceIds = normalizeServiceIdsInput(req.body);
    if (serviceIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "serviceIds (or serviceId) is required",
        result: {},
      });
    }

    const invalidIds = serviceIds.filter((id) => !isValidObjectId(id));
    if (invalidIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid serviceIds",
        result: { invalidIds },
      });
    }

    const serviceObjectIds = serviceIds.map((id) => new mongoose.Types.ObjectId(id));

    // Optional safety: ensure services exist & active
    const activeServices = await Service.find({ _id: { $in: serviceObjectIds }, isActive: true })
      .select("_id")
      .lean();
    const activeSet = new Set(activeServices.map((s) => String(s._id)));
    const missingOrInactive = serviceIds.filter((id) => !activeSet.has(String(id)));
    if (missingOrInactive.length > 0) {
      return res.status(404).json({
        success: false,
        message: "Some services were not found or inactive",
        result: { missingOrInactive },
      });
    }

    const technician = await TechnicianProfile.findById(technicianProfileId).select("-password");
    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    try {
      assertNoUnreviewedSkillAdds(technician, [...(technician.skills || []), ...serviceIds]);
    } catch (gateErr) {
      return res.status(gateErr.statusCode || 403).json({ success: false, code: gateErr.code, message: gateErr.message, result: gateErr.details || {} });
    }

    // Filter out serviceIds that the technician already has
    const existingServiceIds = technician.skills.map((skill) => String(skill.serviceId));
    const alreadyHadIds = serviceIds.filter((sid) => existingServiceIds.includes(String(sid)));
    const newServiceObjectIds = serviceObjectIds.filter((sid) => !existingServiceIds.includes(String(sid)));

    if (newServiceObjectIds.length > 0) {
      const exp = experienceYears !== undefined ? Number(experienceYears) : (technician.experienceYears || 0);
      const newSkills = newServiceObjectIds.map((sid) => ({ serviceId: sid, experienceYears: exp }));
      technician.skills.push(...newSkills);
      await technician.save();
    }

    // Populate skills for the response
    await technician.populate("skills.serviceId", "serviceName category image price description");

    // Fetch catalog active services to separate: already have, newly added, and don't have
    const allCatalogServices = await Service.find({ isActive: true })
      .select("_id serviceName category image price description")
      .sort({ serviceName: 1 })
      .lean();

    const currentSkillSet = new Set(technician.skills.map((s) => String(s.serviceId?._id || s.serviceId)));

    const additionallyAddedSkills = allCatalogServices.filter((s) =>
      newServiceObjectIds.some((id) => String(id) === String(s._id))
    );

    const alreadyExistingSkills = allCatalogServices.filter((s) =>
      alreadyHadIds.some((id) => String(id) === String(s._id))
    );

    const allMySkills = allCatalogServices.filter((s) =>
      currentSkillSet.has(String(s._id))
    );

    const doesntHaveSkills = allCatalogServices.filter((s) =>
      !currentSkillSet.has(String(s._id))
    );

    const counts = {
      newlyAddedCount: additionallyAddedSkills.length,
      alreadyExistingCount: alreadyExistingSkills.length,
      totalMySkillsCount: allMySkills.length,
      doesntHaveCount: doesntHaveSkills.length,
    };

    // 📡 Emit real-time Socket.IO event to technician room
    const io = req.io || getIo();
    if (io) {
      const socketPayload = {
        technicianId: String(technicianProfileId),
        action: "skills_added",
        additionallyAddedSkills,
        alreadyExistingSkills,
        allMySkills,
        doesntHaveSkills,
        counts,
        updatedAt: new Date().toISOString(),
      };

      io.to(SOCKET_ROOMS.TECHNICIAN(technicianProfileId)).emit(
        SOCKET_EVENTS.TECH_SKILLS_UPDATED,
        socketPayload
      );
      if (req.user?.userId) {
        io.to(SOCKET_ROOMS.USER(req.user.userId)).emit(
          SOCKET_EVENTS.TECH_SKILLS_UPDATED,
          socketPayload
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: newServiceObjectIds.length > 0
        ? `Successfully added ${newServiceObjectIds.length} skill(s)`
        : "No new skills to add; services are already on your profile",
      result: {
        technician,
        additionallyAddedSkills,
        alreadyExistingSkills,
        allMySkills,
        doesntHaveSkills,
        counts,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= REMOVE TECHNICIAN SKILLS ================= */
export const removeTechnicianSkills = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const serviceIds = normalizeServiceIdsInput(req.body);
    if (serviceIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "serviceIds (or serviceId) is required",
        result: {},
      });
    }

    const invalidIds = serviceIds.filter((id) => !isValidObjectId(id));
    if (invalidIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid serviceIds",
        result: { invalidIds },
      });
    }

    const serviceObjectIds = serviceIds.map((id) => new mongoose.Types.ObjectId(id));

    const technician = await TechnicianProfile.findByIdAndUpdate(
      technicianProfileId,
      {
        $pull: {
          skills: { serviceId: { $in: serviceObjectIds } },
        },
      },
      { returnDocument: "after", runValidators: true }
    )
      .populate("skills.serviceId", "serviceName category image price description")
      .select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    const allCatalogServices = await Service.find({ isActive: true })
      .select("_id serviceName category image price description")
      .sort({ serviceName: 1 })
      .lean();

    const currentSkillSet = new Set(technician.skills.map((s) => String(s.serviceId?._id || s.serviceId)));

    const removedSkills = allCatalogServices.filter((s) =>
      serviceIds.includes(String(s._id))
    );

    const allMySkills = allCatalogServices.filter((s) =>
      currentSkillSet.has(String(s._id))
    );

    const doesntHaveSkills = allCatalogServices.filter((s) =>
      !currentSkillSet.has(String(s._id))
    );

    const counts = {
      removedCount: removedSkills.length,
      totalMySkillsCount: allMySkills.length,
      doesntHaveCount: doesntHaveSkills.length,
    };

    // 📡 Emit real-time Socket.IO event to technician room
    const io = req.io || getIo();
    if (io) {
      const socketPayload = {
        technicianId: String(technicianProfileId),
        action: "skills_removed",
        removedSkills,
        allMySkills,
        doesntHaveSkills,
        counts,
        updatedAt: new Date().toISOString(),
      };

      io.to(SOCKET_ROOMS.TECHNICIAN(technicianProfileId)).emit(
        SOCKET_EVENTS.TECH_SKILLS_UPDATED,
        socketPayload
      );
      if (req.user?.userId) {
        io.to(SOCKET_ROOMS.USER(req.user.userId)).emit(
          SOCKET_EVENTS.TECH_SKILLS_UPDATED,
          socketPayload
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: "Skills removed successfully",
      result: {
        technician,
        removedSkills,
        allMySkills,
        doesntHaveSkills,
        counts,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= GET TECHNICIAN SKILLS (I HAVE VS DOESN'T HAVE) ================= */
export const getTechnicianSkills = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(technicianProfileId)
      .select("skills experienceYears")
      .populate("skills.serviceId", "serviceName category image price description")
      .lean();

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    const currentSkillMap = new Map();
    for (const sk of technician.skills || []) {
      const srvId = String(sk.serviceId?._id || sk.serviceId);
      currentSkillMap.set(srvId, sk);
    }

    const allCatalogServices = await Service.find({ isActive: true })
      .select("_id serviceName category image price description")
      .sort({ serviceName: 1 })
      .lean();

    const skillsIHave = [];
    const skillsIDoNotHave = [];

    for (const srv of allCatalogServices) {
      const srvId = String(srv._id);
      if (currentSkillMap.has(srvId)) {
        const userSkill = currentSkillMap.get(srvId);
        skillsIHave.push({
          ...srv,
          hasSkill: true,
          experienceYears: userSkill.experienceYears ?? technician.experienceYears ?? 0,
        });
      } else {
        skillsIDoNotHave.push({
          ...srv,
          hasSkill: false,
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Technician skills retrieved successfully",
      result: {
        technicianId: technicianProfileId,
        overallExperienceYears: technician.experienceYears || 0,
        skillsIHave,
        skillsIDoNotHave,
        counts: {
          totalCatalogServices: allCatalogServices.length,
          skillsIHaveCount: skillsIHave.length,
          skillsIDoNotHaveCount: skillsIDoNotHave.length,
        },
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ==========================================================================
   🏙 STEP 1: GET DISTRICTS FOR TECHNICIAN REGISTRATION
   Returns ONLY active districts where technician registration is enabled.
   ========================================================================== */
export const getRegistrationDistricts = async (req, res) => {
  try {
    const districts = await OperationalCity.find({
      active: true,
      isRegistrationEnabled: true,
    })
      .select("_id name city state code polygon active isRegistrationEnabled isJobEnabled")
      .sort({ name: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: "Registration-enabled districts fetched successfully",
      result: districts,
    });
  } catch (error) {
    console.error("getRegistrationDistricts Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching registration districts",
      result: { error: error.message },
    });
  }
};

/* ==========================================================================
   🏘 STEP 2: GET CITY / ZONES FOR SELECTED DISTRICT
   Returns active micro-zones belonging to the selected active district.
   ========================================================================== */
export const getRegistrationZones = async (req, res) => {
  try {
    const districtId = req.query.districtId || req.query.operationalCityId || req.query.cityId;

    if (!districtId || !isValidObjectId(districtId)) {
      return res.status(400).json({
        success: false,
        message: "Valid districtId is required",
        result: {},
      });
    }

    // Verify district exists and is open for registration
    const district = await OperationalCity.findOne({
      _id: districtId,
      active: true,
      isRegistrationEnabled: true,
    }).lean();

    if (!district) {
      return res.status(404).json({
        success: false,
        message: "District not found or technician registration is disabled for this district",
        result: {},
      });
    }

    const zones = await CityZone.find({
      operationalCityId: districtId,
      active: true,
    })
      .select("_id name zoneCode description polygon active operationalCityId")
      .sort({ name: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: "Active zones fetched successfully",
      result: {
        district: {
          _id: district._id,
          name: district.name,
          code: district.code,
        },
        zones,
      },
    });
  } catch (error) {
    console.error("getRegistrationZones Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching registration zones",
      result: { error: error.message },
    });
  }
};

/* ==========================================================================
   📍 STEP 3 & 4: AUTHORITATIVE GPS & ZONE MISMATCH VALIDATION
   Authoritative check: validates GPS coordinates against selected District & Zone.
   Prevents registering in incorrect zone.
   ========================================================================== */
export const validateRegistrationLocation = async (req, res) => {
  try {
    const { latitude, longitude, selectedDistrictId, selectedZoneId } = req.body;

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_COORDINATES",
        message: "Valid latitude and longitude are required",
        result: {},
      });
    }

    // B-14: inactive-aware resolution — GPS inside a deactivated zone is
    // reported explicitly instead of collapsing to a generic mismatch.
    const { district: resolvedDistrict, zone: resolvedZone } =
      await resolveDistrictAndZoneFromCoordinates(lat, lng, { includeInactiveZone: true });

    if (!resolvedDistrict) {
      return res.status(400).json({
        success: false,
        code: "LOCATION_OUTSIDE_SERVICE_AREA",
        message: "Your current GPS location is outside our operational service areas.",
        result: {
          providedCoordinates: { latitude: lat, longitude: lng },
        },
      });
    }

    if (resolvedZone && resolvedZone.active === false) {
      return res.status(400).json({
        success: false,
        code: "LOCATION_ZONE_INACTIVE",
        message: `Your GPS location falls in ${resolvedZone.name || "a zone"} (${resolvedDistrict.name}), which is currently inactive. Registration requires an active micro-zone.`,
        result: {
          resolvedZone: { id: resolvedZone._id, name: resolvedZone.name },
          resolvedDistrict: { id: resolvedDistrict._id, name: resolvedDistrict.name },
        },
      });
    }

    if (!resolvedDistrict.isRegistrationEnabled) {
      return res.status(400).json({
        success: false,
        code: "REGISTRATION_DISABLED_IN_DISTRICT",
        message: `Technician registration is currently disabled in ${resolvedDistrict.name}.`,
        result: {
          resolvedDistrict: {
            id: resolvedDistrict._id,
            name: resolvedDistrict.name,
          },
        },
      });
    }

    // Check District Match if selectedDistrictId provided
    if (selectedDistrictId && isValidObjectId(selectedDistrictId)) {
      if (resolvedDistrict._id.toString() !== selectedDistrictId.toString()) {
        const selectedDistDoc = await OperationalCity.findById(selectedDistrictId).select("name").lean();
        const selectedName = selectedDistDoc?.name || "the selected district";
        return res.status(400).json({
          success: false,
          code: "LOCATION_DISTRICT_MISMATCH",
          message: `Your GPS location is in ${resolvedDistrict.name}, but you selected ${selectedName}. Please select the correct district.`,
          result: {
            resolvedDistrict: {
              id: resolvedDistrict._id,
              name: resolvedDistrict.name,
              code: resolvedDistrict.code,
            },
            selectedDistrictId,
          },
        });
      }
    }

    // Check Zone Match if selectedZoneId provided
    if (selectedZoneId && isValidObjectId(selectedZoneId)) {
      if (!resolvedZone) {
        return res.status(400).json({
          success: false,
          code: "LOCATION_ZONE_MISMATCH",
          message: "Your GPS location does not fall into any active micro-zone within this district. Please check your address.",
          result: {
            resolvedDistrict: {
              id: resolvedDistrict._id,
              name: resolvedDistrict.name,
            },
          },
        });
      }

      if (resolvedZone._id.toString() !== selectedZoneId.toString()) {
        const selectedZoneDoc = await CityZone.findById(selectedZoneId).select("name").lean();
        const selectedZoneName = selectedZoneDoc?.name || "the selected area";
        return res.status(400).json({
          success: false,
          code: "LOCATION_ZONE_MISMATCH",
          message: `Your address is located in ${resolvedZone.name}, but you selected ${selectedZoneName}. Please select the correct service area.`,
          result: {
            resolvedZone: {
              id: resolvedZone._id,
              name: resolvedZone.name,
              zoneCode: resolvedZone.zoneCode,
            },
            resolvedDistrict: {
              id: resolvedDistrict._id,
              name: resolvedDistrict.name,
            },
            selectedZoneId,
          },
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Location validation successful",
      result: {
        valid: true,
        resolvedDistrict: {
          _id: resolvedDistrict._id,
          name: resolvedDistrict.name,
          code: resolvedDistrict.code,
        },
        resolvedZone: resolvedZone ? {
          _id: resolvedZone._id,
          name: resolvedZone.name,
          zoneCode: resolvedZone.zoneCode,
        } : null,
      },
    });
  } catch (error) {
    console.error("validateRegistrationLocation Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error validating registration location",
      result: { error: error.message },
    });
  }
};

/* ==========================================================================
   🛠 STEP 5: GET SERVICES AVAILABLE IN ZONE (FROM ZoneServiceMapping)
   Returns active services configured for the zone, annotated with availability
   and technician's skill approval statuses.
   ========================================================================== */
export const getZoneServicesForTechnician = async (req, res) => {
  try {
    let zoneId = req.query.zoneId || req.query.cityZoneId;

    // If authenticated technician and zoneId not passed in query, use an
    // explicitly granted zone. Registered cityZoneId alone is not authorization.
    if (!zoneId && req.user?.technicianProfileId) {
      const tech = await TechnicianProfile.findById(req.user.technicianProfileId)
        .select("enabledCityZoneIds")
        .lean();
      zoneId = tech?.enabledCityZoneIds?.[0];
    }

    if (!zoneId || !isValidObjectId(zoneId)) {
      return res.status(400).json({
        success: false,
        message: "Valid zoneId is required",
        result: {},
      });
    }

    const zone = await CityZone.findById(zoneId)
      .populate("operationalCityId", "name code")
      .lean();

    if (!zone) {
      return res.status(404).json({
        success: false,
        message: "Zone not found",
        result: {},
      });
    }

    // Fetch active ZoneServiceMapping for this zone
    const mappings = await ZoneServiceMapping.find({
      zoneId,
      active: true,
    })
      .populate("serviceId", "serviceName image description category price isActive")
      .lean();

    const activeMappedServiceMap = new Map();
    for (const m of mappings) {
      if (m.serviceId && m.serviceId.isActive) {
        activeMappedServiceMap.set(String(m.serviceId._id), m);
      }
    }

    // Fetch all active services in system catalog to show unavailable/requestable services
    const allServices = await Service.find({ isActive: true })
      .select("serviceName image description category price")
      .sort({ serviceName: 1 })
      .lean();

    // Availability is the canonical resolver result for this exact zone,
    // not merely the existence of a mapping row.
    const districtId = zone.operationalCityId?._id || zone.operationalCityId;
    const availabilitySnapshot = await getAvailabilitySnapshot({
      serviceIds: allServices.map((s) => s._id),
      districtIds: districtId ? [districtId] : [],
      zoneIds: [zone._id],
    });

    // If technician is authenticated, fetch their current skills
    let techSkillSet = new Set();

    if (req.user?.technicianProfileId) {
      const techProfile = await TechnicianProfile.findById(req.user.technicianProfileId)
        .select("skills")
        .lean();
      if (techProfile?.skills) {
        techSkillSet = new Set(techProfile.skills.map((s) => String(s.serviceId)));
      }
    }

    const formattedServices = allServices.map((srv) => {
      const srvId = String(srv._id);
      const mappingData = activeMappedServiceMap.get(srvId) || null;
      const evaluation = availabilitySnapshot.evaluate(srv._id, districtId, zone._id);
      const hasSkill = techSkillSet.has(srvId);

      return {
        _id: srv._id,
        serviceName: srv.serviceName,
        image: srv.image,
        description: srv.description,
        category: srv.category,
        price: srv.price,
        isAvailableInZone: evaluation.available,
        pricingMultiplier: mappingData?.pricingMultiplier || 1.0,
        skillStatus: hasSkill ? "approved" : "not_added",
        hasSkill,
        canRequestSkill: !hasSkill,
      };
    });

    const availableServices = formattedServices.filter((s) => s.isAvailableInZone);
    const unavailableServices = formattedServices.filter((s) => !s.isAvailableInZone);
    const skillsIHave = formattedServices.filter((s) => s.hasSkill);
    const skillsIDoNotHave = formattedServices.filter((s) => !s.hasSkill);

    return res.status(200).json({
      success: true,
      message: "Zone services retrieved successfully",
      result: {
        zone: {
          _id: zone._id,
          name: zone.name,
          zoneCode: zone.zoneCode,
          district: zone.operationalCityId,
        },
        services: formattedServices,
        availableServices,
        unavailableServices,
        skillsIHave,
        skillsIDoNotHave,
        counts: {
          totalServicesCount: formattedServices.length,
          skillsIHaveCount: skillsIHave.length,
          skillsIDoNotHaveCount: skillsIDoNotHave.length,
          availableInZoneCount: availableServices.length,
          unavailableInZoneCount: unavailableServices.length,
        },
      },
    });
  } catch (error) {
    console.error("getZoneServicesForTechnician Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching zone services",
      result: { error: error.message },
    });
  }
};

/* ==========================================================================
   👤 CREATE / UPDATE TECHNICIAN PROFILE (ONBOARDING)
   Authoritative GPS & Zone validation, District auto-permissioning, and
   ZoneServiceMapping skill verification.
   ========================================================================== */
export const createTechnician = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;
    const {
      skills,
      fname,
      lname,
      gender,
      address,
      city,
      email,
      state,
      pincode,
      locality,
      experienceYears,
      specialization,
      profileComplete,
      districtId,
      primaryDistrictId,
      cityZoneId,
      zoneId,
      latitude,
      longitude,
      location,
    } = req.body;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    if (!validateSkills(skills)) {
      return res.status(400).json({
        success: false,
        message: "Invalid skills format",
        result: {},
      });
    }

    // Ensure only users with Technician role can update profile
    if (req.user?.role !== "Technician") {
      return res.status(403).json({
        success: false,
        message: "Only users with Technician role can update profile",
        result: {},
      });
    }

    const targetDistrictId = primaryDistrictId || districtId;
    const targetZoneId = cityZoneId || zoneId;

    let effectiveLat = latitude;
    let effectiveLng = longitude;
    if ((effectiveLat === undefined || effectiveLng === undefined) && location?.coordinates?.length === 2) {
      effectiveLng = location.coordinates[0];
      effectiveLat = location.coordinates[1];
    }

    const profileUpdate = {};

    // 📍 Authoritative GPS & Zone Validation if coordinates are provided
    if (effectiveLat !== undefined && effectiveLng !== undefined) {
      const lat = Number(effectiveLat);
      const lng = Number(effectiveLng);

      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_COORDINATES",
          message: "Invalid GPS coordinates provided",
          result: {},
        });
      }

      // B-14: inactive-aware resolution so GPS inside a deactivated zone
      // yields an explicit LOCATION_ZONE_INACTIVE (not a generic mismatch).
      const { district: resolvedDistrict, zone: resolvedZone } =
        await resolveDistrictAndZoneFromCoordinates(lat, lng, { includeInactiveZone: true });

      if (!resolvedDistrict) {
        return res.status(400).json({
          success: false,
          code: "LOCATION_OUTSIDE_SERVICE_AREA",
          message: "Your address GPS coordinates fall outside our operational service areas.",
          result: { latitude: lat, longitude: lng },
        });
      }

      if (resolvedZone && resolvedZone.active === false) {
        return res.status(400).json({
          success: false,
          code: "LOCATION_ZONE_INACTIVE",
          message: `The service area covering your address (${resolvedZone.name || "zone"}) is currently inactive. Please choose an address in an active zone.`,
          result: {
            resolvedZone: { id: resolvedZone._id, name: resolvedZone.name },
            resolvedDistrict: { id: resolvedDistrict._id, name: resolvedDistrict.name },
          },
        });
      }

      if (targetDistrictId && isValidObjectId(targetDistrictId)) {
        if (resolvedDistrict._id.toString() !== targetDistrictId.toString()) {
          const selectedDist = await OperationalCity.findById(targetDistrictId).select("name").lean();
          return res.status(400).json({
            success: false,
            code: "LOCATION_DISTRICT_MISMATCH",
            message: `Your address GPS is in ${resolvedDistrict.name}, but you selected ${selectedDist?.name || "another district"}. Please select the correct district.`,
            result: {
              resolvedDistrict: { id: resolvedDistrict._id, name: resolvedDistrict.name },
            },
          });
        }
      }

      if (targetZoneId && isValidObjectId(targetZoneId)) {
        if (!resolvedZone || resolvedZone._id.toString() !== targetZoneId.toString()) {
          const selectedZone = await CityZone.findById(targetZoneId).select("name").lean();
          return res.status(400).json({
            success: false,
            code: "LOCATION_ZONE_MISMATCH",
            message: `Your address is located in ${resolvedZone?.name || "an unmapped zone"}, but you selected ${selectedZone?.name || "a different zone"}. Please select the correct service area.`,
            result: {
              resolvedZone: resolvedZone ? { id: resolvedZone._id, name: resolvedZone.name } : null,
              resolvedDistrict: { id: resolvedDistrict._id, name: resolvedDistrict.name },
            },
          });
        }
      }

      // Assign verified geo location & districts (location context ONLY —
      // B-03: GPS must never create an authorized district grant. Operational
      // access requires the Admin/Owner grant workflow (addDistrictPermission),
      // which records enabledBy/enabledAt provenance. Registration leaves
      // primaryDistrictId/cityZoneId as unprivileged location metadata.
      profileUpdate.location = {
        type: "Point",
        coordinates: [lng, lat],
      };
      profileUpdate.primaryDistrictId = resolvedDistrict._id;
      profileUpdate.primaryCityId = resolvedDistrict._id;
      profileUpdate.cityZoneId = resolvedZone ? resolvedZone._id : (targetZoneId || null);
    } else {
      if (targetDistrictId && isValidObjectId(targetDistrictId)) {
        profileUpdate.primaryDistrictId = targetDistrictId;
        profileUpdate.primaryCityId = targetDistrictId;
      }
      if (targetZoneId && isValidObjectId(targetZoneId)) {
        profileUpdate.cityZoneId = targetZoneId;
      }
    }

    if (skills !== undefined && Array.isArray(skills)) {
      const gateTech = await TechnicianProfile.findById(technicianProfileId).select("skills workStatus").lean();
      try {
        assertNoUnreviewedSkillAdds(gateTech, skills);
      } catch (gateErr) {
        return res.status(gateErr.statusCode || 403).json({ success: false, code: gateErr.code, message: gateErr.message, result: gateErr.details || {} });
      }
      profileUpdate.skills = skills.map((s) => {
        const sid = s?.serviceId?._id || s?.serviceId || s;
        const exp = s?.experienceYears !== undefined ? Number(s.experienceYears) : (experienceYears !== undefined ? Number(experienceYears) : 0);
        return { serviceId: sid, experienceYears: exp };
      });
    } else if (skills !== undefined) {
      profileUpdate.skills = skills;
    }

    if (address !== undefined) profileUpdate.address = address;
    if (city !== undefined) profileUpdate.city = city;
    if (state !== undefined) profileUpdate.state = state;
    if (pincode !== undefined) profileUpdate.pincode = pincode;
    if (locality !== undefined) profileUpdate.locality = locality;
    if (experienceYears !== undefined) profileUpdate.experienceYears = experienceYears;
    if (specialization !== undefined) profileUpdate.specialization = specialization;

    const userUpdate = {};
    const u = req.body.user || {};

    const finalFname = fname !== undefined ? fname : u.fname;
    const finalLname = lname !== undefined ? lname : u.lname;
    const finalGender = gender !== undefined ? gender : u.gender;

    let existingUser = null;
    if (finalFname === undefined || finalLname === undefined) {
      existingUser = await mongoose
        .model("User")
        .findById(req.user?.userId)
        .select("fname lname")
        .lean();
    }

    const effectiveFname = finalFname !== undefined ? finalFname : existingUser?.fname;
    const effectiveLname = finalLname !== undefined ? finalLname : existingUser?.lname;
    const hasCompleteName =
      typeof effectiveFname === "string" &&
      effectiveFname.trim().length > 0 &&
      typeof effectiveLname === "string" &&
      effectiveLname.trim().length > 0;

    // 🔒 profileComplete is ALWAYS computed server-side
    const currentTech = await TechnicianProfile.findById(technicianProfileId).lean();
    const effectiveAddress = address !== undefined ? address : currentTech?.address;
    const effectiveCity = city !== undefined ? city : currentTech?.city;
    const effectiveSpecialization = specialization !== undefined ? specialization : currentTech?.specialization;
    const effectiveLocality = locality !== undefined ? locality : currentTech?.locality;
    const effectiveSkills = skills !== undefined ? skills : currentTech?.skills;

    const isComplete = Boolean(
      hasCompleteName &&
      (effectiveAddress || "").trim() &&
      (effectiveCity || "").trim() &&
      (effectiveSpecialization || "").trim() &&
      (effectiveLocality || "").trim() &&
      Array.isArray(effectiveSkills) &&
      effectiveSkills.length > 0
    );
    profileUpdate.profileComplete = isComplete;

    if (finalFname !== undefined) userUpdate.fname = finalFname;
    if (finalLname !== undefined) userUpdate.lname = finalLname;
    if (finalGender !== undefined) userUpdate.gender = finalGender;
    const finalEmail = email !== undefined ? email : u.email;
    if (finalEmail !== undefined && String(finalEmail).trim() !== "") {
      userUpdate.email = String(finalEmail).trim().toLowerCase();
    }

    if (Object.keys(userUpdate).length > 0) {
      await mongoose.model("User").findByIdAndUpdate(req.user?.userId, userUpdate, {
        returnDocument: "after",
        runValidators: true,
      });
    }

    const technician = await TechnicianProfile.findByIdAndUpdate(
      technicianProfileId,
      profileUpdate,
      { returnDocument: "after", runValidators: true }
    )
      .populate("skills.serviceId", "serviceName")
      .populate("primaryDistrictId", "name code")
      .populate("cityZoneId", "name zoneCode")
      .select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    return res.status(200).json({
      success: true,
      message: "Technician profile updated successfully",
      result: technician,
    });
  } catch (error) {
    console.error("createTechnician Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= GET ALL TECHNICIANS ================= */
// C3: Admin/Owner-only listing (route-gated), bounded pagination, masked bank
// details. `result` stays an array so existing response contracts hold; page
// metadata is additive via `meta`.
export const getAllTechnicians = async (req, res) => {
  try {
    const { workStatus, search, districtId, district, cityId, city, zoneId, cityZoneId } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const conditions = [];

    // 1. WorkStatus filter (default: exclude deleted)
    if (workStatus) {
      if (!TECHNICIAN_STATUSES.includes(workStatus)) {
        return res.status(400).json({
          success: false,
          message: "Invalid workStatus filter",
          result: {},
        });
      }
      conditions.push({ workStatus });
    } else {
      conditions.push({ workStatus: { $ne: "deleted" } });
    }

    // 2. District / Operational City filter (and Admin assignedDistricts enforcement)
    const targetDistrictId = districtId || cityId;
    const targetDistrictName = district || city;

    const scopedDistrictIds = resolveScopedDistrictIds(
      req,
      targetDistrictId && mongoose.Types.ObjectId.isValid(targetDistrictId) ? targetDistrictId : null
    );
    if (scopedDistrictIds) {
      const scopeCondition = await buildTechnicianDistrictFilter(scopedDistrictIds);
      if (scopeCondition) conditions.push(scopeCondition);
    }

    if (targetDistrictId && mongoose.Types.ObjectId.isValid(targetDistrictId) && !scopedDistrictIds) {
      const targetObjId = new mongoose.Types.ObjectId(targetDistrictId);

      const distPerms = await TechnicianDistrictPermission.find({
        districtId: targetObjId,
        isEnabled: true,
      }).select("technicianId").lean();

      const permTechIds = distPerms.map((p) => p.technicianId);

      conditions.push({
        $or: [
          { enabledDistrictIds: targetObjId },
          { allowedCityIds: targetObjId },
          { _id: { $in: permTechIds } },
        ],
      });
    } else if (targetDistrictName && targetDistrictName.trim().length >= 2) {
      const districtRegex = containsRegex(targetDistrictName);

      const matchedCities = await OperationalCity.find({
        $or: [{ name: districtRegex }, { city: districtRegex }],
      }).select("_id").lean();

      const cityIds = matchedCities.map((c) => c._id);

      const distPerms = await TechnicianDistrictPermission.find({
        districtId: { $in: cityIds },
        isEnabled: true,
      }).select("technicianId").lean();

      const permTechIds = distPerms.map((p) => p.technicianId);

      conditions.push({
        $or: [
          { enabledDistrictIds: { $in: cityIds } },
          { allowedCityIds: { $in: cityIds } },
          { _id: { $in: permTechIds } },
        ],
      });
    }

    // 3. City Zone filter — strict: only Admin-approved enabledCityZoneIds.
    // Registration zone (cityZoneId) alone does not qualify.
    const targetZoneId = zoneId || cityZoneId;
    if (targetZoneId && mongoose.Types.ObjectId.isValid(targetZoneId)) {
      const zoneObjId = new mongoose.Types.ObjectId(targetZoneId);
      conditions.push({ enabledCityZoneIds: zoneObjId });
    }

    // 4. Two-step search query (mobile/name lives on User, not TechnicianProfile)
    if (search && search.trim().length >= 2) {
      const searchRegex = containsRegex(search);

      const matchingUsers = await mongoose.model("User").find({
        $or: [
          { fname: searchRegex },
          { lname: searchRegex },
          { mobileNumber: searchRegex },
          { email: searchRegex },
        ],
      }).select("_id").lean();

      const matchingUserIds = matchingUsers.map((u) => u._id);

      conditions.push({
        $or: [
          { userId: { $in: matchingUserIds } },
          { locality: searchRegex },
          { specialization: searchRegex },
        ],
      });
    }

    const profileQuery = conditions.length > 1 ? { $and: conditions } : conditions[0] || {};

    const total = await TechnicianProfile.countDocuments(profileQuery);
    const technicians = await TechnicianProfile.find(profileQuery)
      .populate("skills.serviceId", "serviceName")
      .populate({
        path: "userId",
        select: "fname lname gender mobileNumber email lastLoginAt",
      })
      .populate("primaryDistrictId", "name code city state active isActive isJobEnabled")
      .populate("primaryCityId", "name code city state active isActive isJobEnabled")
      .populate("enabledDistrictIds", "name code city state active isActive isJobEnabled")
      .populate("allowedCityIds", "name code city state active isActive isJobEnabled")
      .populate("enabledCityZoneIds", "name zoneCode operationalCityId active")
      .select("-password")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // Batch-enrich each technician with activation status & enforce online prerequisites (1 KYC query per page).
    // C3: masked bank details on listing responses — never full values.
    const enrichedTechnicians = await enrichAndEnforceTechniciansBatch(technicians, {
      includeFullBank: false,
    });

    return res.status(200).json({
      success: true,
      message: "Technicians fetched successfully",
      result: enrichedTechnicians,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 0,
      },
    });
  } catch (error) {
    console.error("getAllTechnicians Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= GET TECHNICIAN BY ID ================= */
// C3: self-or-privileged read. A technician may read only their own profile
// via this endpoint; Admin/Owner may read any. Bank details are masked except
// for the owning technician's own read and the Owner's view.
export const getTechnicianById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    const viewerRole = req.user?.role;
    const isPrivileged = viewerRole === "Admin" || viewerRole === "Owner";
    const isSelf =
      req.user?.technicianProfileId && String(req.user.technicianProfileId) === String(id);
    if (!isPrivileged && !isSelf) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(id)
      .populate("skills.serviceId", "serviceName")
      .populate({
        path: "userId",
        select: "fname lname gender mobileNumber email lastLoginAt",
      })
      .populate("primaryDistrictId", "name code city state active isActive isJobEnabled")
      .populate("primaryCityId", "name code city state active isActive isJobEnabled")
      .populate("enabledDistrictIds", "name code city state active isActive isJobEnabled")
      .populate("allowedCityIds", "name code city state active isActive isJobEnabled")
      .populate("enabledCityZoneIds", "name zoneCode operationalCityId active")
      .select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician not found",
        result: {},
      });
    }
    if (!isSelf && isPrivileged && shouldEnforceDistrictScope(req)) {
      await assertTechnicianInAdminDistrict(req, technician);
    }

    // Enrich with activation status AND enforce online prerequisites
    // Full bank details are visible to the owning technician and to the Owner.
    const enrichedTechnician = await enrichTechnicianWithActivationStatus(technician, {
      includeFullBank: Boolean(isSelf) || viewerRole === "Owner",
    });
    const enforcedTechnician = await enforceOnlinePrerequisites(enrichedTechnician);
    const coverage = getTechnicianCoverageState(enforcedTechnician);

    return res.status(200).json({
      success: true,
      message: "Technician fetched successfully",
      result: {
        ...enforcedTechnician,
        coveragePending: coverage.coveragePending,
        coverageStatus: coverage.status,
        allowedDistrictCount: coverage.allowedDistrictCount,
        allowedZoneCount: coverage.allowedZoneCount,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= GET MY TECHNICIAN (FROM TOKEN) ================= */
export const getMyTechnician = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(technicianProfileId)
      .populate("skills.serviceId", "serviceName")
      .populate({
        path: "userId",
        select: "fname lname gender mobileNumber email role status profileComplete termsAndServices privacyPolicy termsAndServicesAt privacyPolicyAt createdAt updatedAt lastLoginAt",
      })
      .select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    // Enrich with activation status AND enforce online prerequisites
    // C3: self-service read — the owning technician keeps full bank access.
    const enrichedTechnician = await enrichTechnicianWithActivationStatus(technician, {
      includeFullBank: true,
    });
    const enforcedTechnician = await enforceOnlinePrerequisites(enrichedTechnician);
    const coverage = getTechnicianCoverageState(enforcedTechnician);

    return res.status(200).json({
      success: true,
      message: "Technician fetched successfully",
      result: {
        ...enforcedTechnician,
        coveragePending: coverage.coveragePending,
        coverageStatus: coverage.status,
        allowedDistrictCount: coverage.allowedDistrictCount,
        allowedZoneCount: coverage.allowedZoneCount,
        allowedDistrictIds: coverage.allowedDistrictIds,
        allowedZoneIds: coverage.allowedZoneIds,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= UPDATE TECHNICIAN ================= */
export const updateTechnician = async (req, res) => {
  const session = await mongoose.startSession();
  let availabilityAudit = null;
  try {
    const {
      user: userData,
      skills,
      availability,
      locality,
      address,
      city,
      state,
      pincode,
      experienceYears,
      specialization,
      profileComplete
    } = req.body;

    const technicianProfileId = req.user?.technicianProfileId;
    const userId = req.user?.userId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    }

    const locationInput = req.body?.location;
    const rawCoords = Array.isArray(locationInput?.coordinates) ? locationInput.coordinates : null;
    const latitudeInput = req.body?.latitude ?? locationInput?.latitude ?? (rawCoords?.length === 2 ? rawCoords[1] : undefined);
    const longitudeInput = req.body?.longitude ?? locationInput?.longitude ?? (rawCoords?.length === 2 ? rawCoords[0] : undefined);
    const accuracyInput = req.body?.accuracy ?? locationInput?.accuracy;
    const isMockedInput = req.body?.isMocked ?? locationInput?.isMocked;
    const hasGpsInput = latitudeInput !== undefined || longitudeInput !== undefined;
    const gpsCoords = hasGpsInput
      ? normalizeCoordinates(latitudeInput, longitudeInput, {
          accuracy: accuracyInput,
          isMocked: isMockedInput,
        })
      : null;
    if (hasGpsInput && !gpsCoords.valid) {
      if (gpsCoords.reason === "MOCK_GPS_DETECTED") {
        await writeAuditLog({
          actor: userId || technicianProfileId,
          actorRole: req.user?.role || "Technician",
          action: "MOCK_GPS_DETECTED",
          targetType: "TechnicianProfile",
          targetId: technicianProfileId,
          reason: "Mock GPS location rejected on updateTechnician",
          metadata: { latitude: latitudeInput, longitude: longitudeInput, accuracy: accuracyInput ?? null },
        }).catch(() => {});
      }
      return res.status(400).json({
        success: false,
        code: gpsCoords.reason || "INVALID_COORDINATES",
        message:
          gpsCoords.reason === "GPS_INACCURATE"
            ? "GPS accuracy is too low. Move to an open area and try again."
            : gpsCoords.reason === "MOCK_GPS_DETECTED"
              ? "Mock GPS locations are not permitted"
              : "Invalid coordinates",
        result: {
          accuracy: gpsCoords.accuracy ?? null,
          maxAccuracyMeters: gpsCoords.maxAccuracyMeters ?? null,
        },
      });
    }

    if (experienceYears !== undefined && experienceYears > 15) {
      return res.status(400).json({ success: false, message: "Experience cannot exceed 15 years", result: {} });
    }

    if (skills !== undefined) {
      if (!validateSkills(skills)) {
        return res.status(400).json({ success: false, message: "Invalid skills format", result: {} });
      }
    }

    let technician = await TechnicianProfile.findById(technicianProfileId);
    if (!technician) {
      return res.status(404).json({ success: false, message: "Technician not found", result: {} });
    }
    if (skills !== undefined && Array.isArray(skills)) {
      try {
        assertNoUnreviewedSkillAdds(technician, skills);
      } catch (gateErr) {
        return res.status(gateErr.statusCode || 403).json({ success: false, code: gateErr.code, message: gateErr.message, result: gateErr.details || {} });
      }
    }
    technician.availability = technician.availability || {};

    const beforeAvailability = {
      isOnline: technician.availability.isOnline === true,
      offlineReason: technician.availability.offlineReason || null,
      offlineAt: technician.availability.offlineAt || null,
    };
    const beforeLocation = {
      latitude: technician.location?.coordinates?.[1] ?? null,
      longitude: technician.location?.coordinates?.[0] ?? null,
      locationUpdatedAt: technician.locationUpdatedAt || null,
    };
    availabilityAudit = {
      beforeAvailability,
      beforeLocation,
      requestedOnline: availability?.isOnline === true,
    };

    await session.withTransaction(async () => {
      // 1. Update TechnicianProfile fields
      if (locality !== undefined) technician.locality = locality;
      if (address !== undefined) technician.address = address;
      if (city !== undefined) technician.city = city;
      if (state !== undefined) technician.state = state;
      if (pincode !== undefined) technician.pincode = pincode;
      if (experienceYears !== undefined) technician.experienceYears = experienceYears;
      if (specialization !== undefined) technician.specialization = specialization;
      if (skills !== undefined && Array.isArray(skills)) {
        technician.skills = skills.map((s) => {
          const sid = s?.serviceId?._id || s?.serviceId || s;
          const exp = s?.experienceYears !== undefined ? Number(s.experienceYears) : (technician.experienceYears || 0);
          return { serviceId: sid, experienceYears: exp };
        });
      }

      // GPS supplied with the availability toggle is persisted atomically so
      // the freshness gate below cannot race a separate /location request.
      if (gpsCoords?.valid) {
        technician.location = {
          type: "Point",
          coordinates: [gpsCoords.longitude, gpsCoords.latitude],
        };
        technician.locationUpdatedAt = new Date();
      }

      // 2. Handle Online Status & Verification Logic
      // Training/work approval is Admin/Owner-only; self-update payloads that
      // include these fields are ignored rather than applied.
      if (availability?.isOnline !== undefined) {
        if (availability.isOnline) {
          const pendingRequirements = [];

          if (!technician.trainingCompleted) {
            pendingRequirements.push("trainingCompleted = true");
          }

          if (technician.workStatus !== "approved") {
            pendingRequirements.push("workStatus = approved");
          }

          const kyc = await mongoose
            .model("TechnicianKyc")
            .findOne({ technicianId: technicianProfileId })
            .select("verificationStatus");

          if (!kyc || kyc.verificationStatus !== "approved") {
            pendingRequirements.push("KYC verificationStatus = approved");
          }

          if (pendingRequirements.length > 0) {
            const error = new Error(
              `Cannot set online true. First complete: ${pendingRequirements.join(", ")}`
            );
            error.code = "ONLINE_REQUIREMENTS_PENDING";
            error.details = { pendingRequirements };
            throw error;
          }

          if (technician.availability.isOnline !== true) {
            const redisPingMs = gpsCoords?.valid ? null : await getTechLastPing(technicianProfileId);
            const gps = getGpsState(technician, "BROADCAST", redisPingMs);
            if (!gps.valid || !gps.fresh) {
              const error = new Error("A fresh GPS location is required before going online");
              error.statusCode = 409;
              error.code = gps.valid ? "GPS_STALE" : "GPS_REQUIRED";
              error.details = {
                reason: gps.reason,
                ageSeconds: gps.ageSeconds,
                thresholdSeconds: gps.thresholdSeconds,
              };
              throw error;
            }
          }
        }
        technician.availability.isOnline = Boolean(availability.isOnline);
        if (availability.isOnline) {
          technician.availability.offlineReason = null;
          technician.availability.offlineAt = null;
        } else {
          technician.availability.offlineReason = "manual";
          technician.availability.offlineAt = new Date();
        }
      }

      // 3. Update User fields (Handle both flat and nested user object)
      const u = userData || {};
      const userUpdate = {};
      let userUpdated = false;

      const finalFname = u.fname !== undefined ? u.fname : req.body.fname;
      const finalLname = u.lname !== undefined ? u.lname : req.body.lname;
      const finalEmail = u.email !== undefined ? u.email : req.body.email;
      const finalGender = u.gender !== undefined ? u.gender : req.body.gender;

      if (finalFname !== undefined) { userUpdate.fname = finalFname; userUpdated = true; }
      if (finalLname !== undefined) { userUpdate.lname = finalLname; userUpdated = true; }
      if (finalEmail !== undefined) {
        // Email is optional. Empty means "no email": remove the field, since
        // the unique (sparse) index allows any number of users without one,
        // but not two with "".
        const email = String(finalEmail ?? "").trim().toLowerCase();
        if (!email) {
          userUpdate.$unset = { ...(userUpdate.$unset || {}), email: 1 };
        } else {
          const taken = await mongoose
            .model("User")
            .exists({ email, _id: { $ne: userId } })
            .session(session);
          if (taken) {
            const err = new Error(
              "This email is already used by another RightTouch account. Use a different email, or leave it empty."
            );
            err.statusCode = 409;
            err.code = "EMAIL_IN_USE";
            throw err;
          }
          userUpdate.email = email;
        }
        userUpdated = true;
      }
      if (finalGender !== undefined) { userUpdate.gender = finalGender; userUpdated = true; }

      // phone number updates are ignored as per requirement

      // 4. Calculate Profile Completion
      // 🔒 ALWAYS server-computed — client-supplied profileComplete is ignored
      // (a forged `true` previously bypassed the activation gate).
      const isComplete = Boolean(
        technician.address &&
        technician.city &&
        technician.specialization &&
        technician.locality &&
        technician.skills?.length > 0
      );
      technician.profileComplete = isComplete;
      userUpdate.profileComplete = isComplete;
      userUpdated = true;

      if (userUpdated) {
        await mongoose.model("User").findByIdAndUpdate(userId, userUpdate, { session, runValidators: true });
      }

      await technician.save({ session });
    });

    const availabilityChanged =
      availability?.isOnline !== undefined &&
      beforeAvailability.isOnline !== Boolean(availability.isOnline);
    const afterGps = getGpsState(technician, "BROADCAST");
    if (availabilityChanged) {
      await writeAuditLog({
        actor: userId,
        actorRole: req.user?.role || "Technician",
        action: availability.isOnline ? "TECHNICIAN_WENT_ONLINE" : "TECHNICIAN_WENT_OFFLINE",
        targetType: "TechnicianProfile",
        targetId: technicianProfileId,
        before: beforeAvailability,
        after: {
          isOnline: technician.availability.isOnline === true,
          offlineReason: technician.availability.offlineReason || null,
          offlineAt: technician.availability.offlineAt || null,
        },
        reason: typeof req.body?.reason === "string" ? req.body.reason : null,
        metadata: {
          source: req.body?.source || "technician_app",
          latitude: technician.location?.coordinates?.[1] ?? null,
          longitude: technician.location?.coordinates?.[0] ?? null,
          locationUpdatedAt: technician.locationUpdatedAt || null,
          gps: afterGps,
          coordinatesSupplied: Boolean(gpsCoords?.valid),
        },
      });
    }

    // 5. Proactive Broadcast if technician went online; remove from GEO if offline
    let broadcastResult = null;
    if (availability?.isOnline === true) {
      const coords = technician.location?.coordinates;
      if (Array.isArray(coords) && coords.length === 2) {
        geoAdd(technicianProfileId, coords[0], coords[1]).catch(() => {});
      }
      if (gpsCoords?.valid) {
        setTechLastPing(technicianProfileId, Date.now()).catch(() => {});
      }

      broadcastResult = await broadcastPendingJobsToTechnician(technicianProfileId, req.io).catch((err) => ({
        success: false,
        message: err.message,
      }));
    } else if (availability?.isOnline === false) {
      // Remove from Redis GEO set so matching doesn't find stale positions
      geoRemove(technicianProfileId).catch(() => {});
      
      // 🔄 Revalidate active broadcasts - technician went offline
      await revalidateActiveBroadcasts(technicianProfileId, 
        technician.location?.coordinates?.[1] || 0, 
        technician.location?.coordinates?.[0] || 0, 
        req.io
      ).catch(err => console.error("Offline revalidation error:", err));
    }

    // 🏘 ZONE RESOLUTION — assign technician to a city zone based on their location.
    // Runs after every profile update so zone is always fresh.
    try {
      const freshProfile = await TechnicianProfile.findById(technicianProfileId)
        .select("location cityZoneId")
        .lean();

      if (freshProfile?.location?.coordinates) {
        const [lng, lat] = freshProfile.location.coordinates;
        // B-14: inactive-aware resolution. Registration assignment is owned
        // by admin flows — it is only auto-adopted when live GPS sits in an
        // ACTIVE zone that differs. Inactive-zone or outside-coverage GPS
        // never nulls or rewrites the stored registration (deactivation must
        // not silently destroy it; dispatch eligibility live-resolves anyway).
        const { zone } = await resolveZoneFromCoordinates(lat, lng, { includeInactive: true });
        const currentZoneId = freshProfile.cityZoneId
          ? String(freshProfile.cityZoneId)
          : null;

        if (zone && zone.active !== false) {
          const newZoneIdStr = String(zone._id);
          if (currentZoneId !== newZoneIdStr) {
            await TechnicianProfile.updateOne(
              { _id: technicianProfileId },
              {
                $set: {
                  cityZoneId: zone._id,
                  zoneMismatch: false,
                  zoneMismatchSince: null,
                },
              }
            );
            console.log(`🏘 Tech ${technicianProfileId} assigned to zone ${zone._id}`);
          }
        } else if (!zone) {
          console.log(`🏘 Tech ${technicianProfileId} GPS outside all zones — registration kept (${currentZoneId || "none"})`);
        } else {
          console.log(`🏘 Tech ${technicianProfileId} GPS inside inactive zone ${zone._id} — registration kept (${currentZoneId || "none"})`);
        }
      }
    } catch (zoneErr) {
      // Zone resolution is best-effort
      console.error("Zone resolution error:", zoneErr.message);
    }

    const updatedProfile = await TechnicianProfile.findById(technicianProfileId)
      .populate({
        path: "userId",
        select: "fname lname gender mobileNumber email",
      })
      .populate("skills.serviceId", "serviceName")
      .select("-password");

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "profile_updated",
      technicianId: String(technicianProfileId),
      isOnline: Boolean(updatedProfile?.availability?.isOnline),
    });
    await emitTechnicianStateChanged({
      technicianId: technicianProfileId,
      userId,
      action: availabilityChanged
        ? (updatedProfile?.availability?.isOnline ? "went_online" : "went_offline")
        : "profile_updated",
      extra: {
        isOnline: updatedProfile?.availability?.isOnline === true,
        offlineReason: updatedProfile?.availability?.offlineReason || null,
      },
    }).catch(() => {});

    // TODO(api-contract): remove legacy broadcast/gps mirrors after clients migrate.
    return okLegacy(
      res,
      200,
      "Technician profile updated successfully",
      updatedProfile,
      { broadcast: broadcastResult, gps: afterGps }
    );

  } catch (error) {
    if (res.headersSent) return;
    console.error("Update technician error:", error);
    if (
      availabilityAudit?.requestedOnline &&
      ["GPS_REQUIRED", "GPS_STALE", "ONLINE_REQUIREMENTS_PENDING"].includes(error.code)
    ) {
      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || "Technician",
        action: "TECHNICIAN_ONLINE_BLOCKED",
        targetType: "TechnicianProfile",
        targetId: req.user?.technicianProfileId || null,
        before: availabilityAudit.beforeAvailability,
        after: availabilityAudit.beforeAvailability,
        reason: error.message,
        metadata: {
          code: error.code,
          source: req.body?.source || "technician_app",
          gps: error.details || null,
          location: availabilityAudit.beforeLocation,
        },
      });
    }
    // A unique-index clash (e.g. two saves racing) must never reach the app
    // as raw MongoDB text.
    if (error?.code === 11000 || /E11000/.test(String(error?.message))) {
      const field = Object.keys(error.keyPattern || error.keyValue || {})[0] ||
        (/email/i.test(String(error.message)) ? "email" : "");
      const message = field === "email"
        ? "This email is already used by another RightTouch account. Use a different email, or leave it empty."
        : "These details are already used by another account.";
      return res.status(409).json({
        success: false,
        code: field === "email" ? "EMAIL_IN_USE" : "DUPLICATE_VALUE",
        message,
        result: { field },
      });
    }
    return res.status(error.statusCode || 400).json({
      success: false,
      code: error.code,
      message: error.message,
      result: { error: error.message, ...(error.details || {}) }
    });
  } finally {
    session.endSession();
  }
};

/* ================= UPDATE TECHNICIAN STATUS (ADMIN) ================= */
export const updateTechnicianStatus = async (req, res) => {
  try {
    const { technicianId, workStatus } = req.body;

    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    if (!["Admin", "Owner"].includes(req.user?.role)) {
      return res.status(403).json({
        success: false,
        message: "Owner or Admin access required",
      });
    }

    const technician = await TechnicianProfile.findById(technicianId);
    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician not found",
        result: {},
      });
    }
    await assertTechnicianInAdminDistrict(req, technician);

    let coverage = null;
    const previousWorkStatus = technician.workStatus;

    if (workStatus !== undefined) {
      if (!TECHNICIAN_STATUSES.includes(workStatus)) {
        return res.status(400).json({
          success: false,
          message: "Invalid workStatus value. Must be: pending, trained, approved, or suspended",
          result: {},
        });
      }

      if (workStatus === "approved") {
        try {
          await assertTechnicianActivationPrerequisites(technician._id);
          coverage = await ensureApprovedDistrictZones({
            technicianId: technician._id,
            adminUserId: req.user?.userId,
            reason: "Technician workStatus approved",
          });
        } catch (approvalErr) {
          return res.status(approvalErr.statusCode || 400).json({
            success: false,
            message: approvalErr.message,
            code: approvalErr.code || "TECHNICIAN_APPROVAL_FAILED",
            gate: approvalErr.gate || null,
            result: {
              gate: approvalErr.gate || null,
            },
          });
        }

        technician.workStatus = "approved";
        technician.approvedAt = new Date();
      } else {
        technician.workStatus = workStatus;
        if (workStatus === "suspended") {
          technician.availability = technician.availability || {};
          technician.availability.isOnline = false;
          technician.availability.offlineReason = "suspended";
          technician.availability.offlineAt = new Date();
        }
      }
    }

    await technician.save();

    if (workStatus !== undefined && workStatus !== previousWorkStatus) {
      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || null,
        action: "TECHNICIAN_WORK_STATUS_CHANGED",
        targetType: "Technician",
        targetId: technician._id,
        before: { workStatus: previousWorkStatus },
        after: { workStatus: technician.workStatus },
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : null,
      }).catch((auditErr) => console.error("Work status audit failed:", auditErr.message));
    }

    if (
      workStatus === "suspended" ||
      workStatus === "deleted"
    ) {
      const { releaseFutureScheduledSlotsForTechnician } = await import("../Services/technicianSlotService.js");
      await releaseFutureScheduledSlotsForTechnician({
        technicianId,
        reason: `work_status:${workStatus}`,
        actor: req.user?.userId,
        io: req.io,
      }).catch((releaseErr) =>
        console.error("Scheduled slot release after status change failed:", releaseErr.message)
      );
    }


    // 🔄 Revalidate active broadcasts for this technician (work status changed)
    const { revalidateActiveBroadcasts } = await import("../Utils/technicianLocation.js");
    if (technician.location?.coordinates) {
      const [lng, lat] = technician.location.coordinates;
      await revalidateActiveBroadcasts(technicianId, lat, lng, req.io)
        .catch(err => console.error("Work status change revalidation error:", err));
    }

    const result = technician.toObject();
    delete result.password;
    if (coverage) result.coverage = coverage;

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "status_updated",
      technicianId: String(technicianId),
      workStatus: technician.workStatus,
    });
    await emitTechnicianStateChanged({
      technicianId,
      userId: technician.userId,
      action: "work_status_updated",
      extra: { workStatus: technician.workStatus },
    }).catch(() => {});
    if (workStatus === "suspended" || workStatus === "deleted") {
      await emitTechnicianForcedOffline({
        technicianId,
        userId: technician.userId,
        reason: `work_status:${workStatus}`,
        message: `Your account is ${workStatus}. You have been set offline.`,
      }).catch(() => {});
      // RT5: released jobs must disappear from the app, and a push reaches a
      // backgrounded/killed app that has no socket.
      emitJobsChanged(req.io || getIo(), technicianId, {
        action: `work_status_${workStatus}`,
        userId: technician.userId,
      });
      await sendPushNotification(
        technicianId,
        {
          title: workStatus === "suspended" ? "Account suspended" : "Account removed",
          body: `Your account is ${workStatus}. Your upcoming jobs were released. Contact support for details.`,
          data: { type: "ACCOUNT_STATUS", workStatus },
        },
        { recipientType: "technician" }
      ).catch(() => {});
      // 🔐 Session invalidation (B1.5) — only AFTER the notices above, otherwise
      // the forced disconnect drops them and the app never learns why.
      revokeSocketSession(req.io || getIo(), technicianId, `workStatus: ${workStatus}`);
    }
    broadcastAdminUnreadCounts(getIo());

    return res.status(200).json({
      success: true,
      message: "Technician status updated successfully",
      result,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= DELETE TECHNICIAN ================= */
export const deleteTechnician = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(id).session(session);
    if (!technician) {
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        message: "Technician not found",
        result: {},
      });
    }

    const technicianProfileId = req.user?.technicianProfileId;
    const isOwner = req.user?.role === "Owner";
    if (!isOwner && (!technicianProfileId || technician._id.toString() !== technicianProfileId.toString())) {
      await session.abortTransaction();
      return res.status(403).json({
        success: false,
        message: "Access denied",
        result: {},
      });
    }

    // 🛡️ FINANCIAL INTEGRITY GUARD:
    // Prevent deletion of technician profiles with active wallet balance, pending payouts, or outstanding dues.
    const availablePaise = Number(technician.availableBalancePaise) || (Number(technician.walletBalance) || 0) * 100 || 0;
    const reservedPaise = Number(technician.inTransitPaise) || 0;
    const reservePaise = Number(technician.reserveBalancePaise) || 0;
    const totalActiveBalancePaise = availablePaise + reservedPaise + reservePaise;

    if (totalActiveBalancePaise > 0) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        code: "WALLET_BALANCE_ACTIVE",
        message: `Cannot delete technician with active wallet balance of ₹${(totalActiveBalancePaise / 100).toFixed(2)}. All funds must be withdrawn or settled prior to deletion.`,
        result: {
          availableBalance: availablePaise / 100,
          reservedBalance: reservedPaise / 100,
          reserveBalance: reservePaise / 100,
        },
      });
    }

    if ((Number(technician.outstandingDuesPaise) || 0) > 0) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        code: "OUTSTANDING_DUES_EXIST",
        message: `Cannot delete technician with outstanding dues of ₹${(technician.outstandingDuesPaise / 100).toFixed(2)}. Unsettled dues must be recovered prior to deletion.`,
        result: { outstandingDues: technician.outstandingDuesPaise / 100 },
      });
    }

    const pendingWithdrawal = await WithdrawalRequest.findOne({
      technicianId: technician._id,
      status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
    });

    if (pendingWithdrawal) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        code: "PENDING_PAYOUTS_EXIST",
        message: "Cannot delete technician while payout requests are pending or in-flight.",
        result: { pendingWithdrawalId: pendingWithdrawal._id },
      });
    }

    // 1. Fetch technician user data for snapshot
    const techUser = await User.findById(technician.userId)
      .select("fname lname mobileNumber email")
      .session(session);

    // 2. Update all ServiceBookings with technician snapshot before deletion
    await ServiceBooking.updateMany(
      { technicianId: technician._id },
      {
        $set: {
          "technicianSnapshot.name": `${techUser?.fname || ""} ${techUser?.lname || ""}`.trim() || "Unknown",
          "technicianSnapshot.mobile": techUser?.mobileNumber || "",
          "technicianSnapshot.deleted": true,
        },
      },
      { session }
    );

    // 3. Delete TechnicianKyc
    await TechnicianKyc.deleteOne(
      { technicianId: technician._id }
    ).session(session);

    // 4. Soft Delete / Anonymize User (Critical for re-registration)
    const userId = technician.userId;
    const timestamp = Date.now();
    const anonymizedId = `deleted_${userId}_${timestamp}`;

    await User.findByIdAndUpdate(
      userId,
      {
        status: "Deleted",
        mobileNumber: anonymizedId,
        email: techUser?.email ? `${anonymizedId}@example.invalid` : undefined,
        password: null,
        lastLoginAt: null,
        profileComplete: false,
        fname: null,
        lname: null
      },
      { session }
    );

    // 5. Hard delete TechnicianProfile (Clean up)
    await technician.deleteOne({ session });

    await session.commitTransaction();

    const { releaseFutureScheduledSlotsForTechnician } = await import("../Services/technicianSlotService.js");
    await releaseFutureScheduledSlotsForTechnician({
      technicianId: id,
      reason: "technician_deleted",
      actor: req.user?.userId,
      io: req.io,
    }).catch((releaseErr) =>
      console.error("Scheduled slot release after delete failed:", releaseErr.message)
    );

    console.log(`🗑️ Deleted technician ${id} (Profile: Hard, User: Soft/Anonymized)`);

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "deleted",
      technicianId: String(id),
    });
    broadcastAdminUnreadCounts(getIo());

    return res.status(200).json({
      success: true,
      message: "Technician deleted successfully",
      result: {},
    });

  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    console.error("deleteTechnician Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  } finally {
    session.endSession();
  }
};

/* ================= UPDATE TECHNICIAN TRAINING STATUS (OWNER ONLY) ================= */
export const updateTechnicianTraining = async (req, res) => {
  try {
    const { technicianId } = req.params;
    const { trainingCompleted } = req.body;

    // 🛡️ Admin/Owner access only — technicians can never self-approve training.
    if (!["Admin", "Owner"].includes(req.user?.role)) {
      return res.status(403).json({
        success: false,
        message: "Admin or Owner access only",
        result: {},
      });
    }

    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    if (typeof trainingCompleted !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "trainingCompleted must be a boolean value",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findById(technicianId).select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician not found",
        result: {},
      });
    }
    await assertTechnicianInAdminDistrict(req, technician);

    // Update training status
    technician.trainingCompleted = trainingCompleted;

    // If training is being set to false, force offline
    if (!trainingCompleted && technician.availability?.isOnline) {
      technician.availability.isOnline = false;
      technician.availability.offlineReason = "training_incomplete";
      technician.availability.offlineAt = new Date();
      console.log(`⚠️ Technician ${technicianId} forced offline due to incomplete training`);
    }

    await technician.save();

    // 🔐 Session invalidation: training revocation must kill the live socket
    // so the tech stops receiving job alerts until re-approval.
    if (!trainingCompleted) {
      revokeSocketSession(req.io, technicianId, "trainingCompleted: false");
    }

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "training_updated",
      technicianId: String(technicianId),
      trainingCompleted: technician.trainingCompleted,
    });
    await emitTechnicianStateChanged({
      technicianId,
      userId: technician.userId,
      action: "training_updated",
      extra: { trainingCompleted: technician.trainingCompleted === true },
    }).catch(() => {});
    if (!trainingCompleted) {
      await emitTechnicianForcedOffline({
        technicianId,
        userId: technician.userId,
        reason: "training_incomplete",
        message: "Training is incomplete. You have been set offline.",
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: `Training status updated to ${trainingCompleted ? 'completed' : 'incomplete'}`,
      result: {
        technicianId: technician._id,
        trainingCompleted: technician.trainingCompleted,
        workStatus: technician.workStatus,
        isOnline: technician.availability?.isOnline || false,
      },
    });
  } catch (error) {
    console.error("Update training error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};
/* ================= UPLOAD TECHNICIAN PROFILE IMAGE ================= */
export const uploadProfileImage = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    if (req.user?.role !== "Technician") {
      return res.status(403).json({
        success: false,
        message: "Only technicians can upload profile image",
        result: {},
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No image file provided",
        result: {},
      });
    }

    const technician = await TechnicianProfile.findByIdAndUpdate(
      technicianProfileId,
      { profileImage: req.file.path },
      { returnDocument: "after", runValidators: true }
    ).select("-password");

    if (!technician) {
      return res.status(404).json({
        success: false,
        message: "Technician profile not found",
        result: {},
      });
    }

    return res.status(200).json({
      success: true,
      message: "Profile image uploaded successfully",
      result: {
        profileImage: technician.profileImage,
      },
    });
  } catch (error) {
    console.error("Upload profile image error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* =====================================================
   SERVICE BASE LOCATION (SCHEDULED TRAVEL ORIGIN)
   ===================================================== */

const normalizeBaseLocationInput = (body = {}) => {
  const rawLatitude = body.latitude ?? body.lat;
  const rawLongitude = body.longitude ?? body.lng ?? body.lon;
  const isBlank = (value) =>
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "");
  if (isBlank(rawLatitude) || isBlank(rawLongitude)) {
    return { error: "latitude and longitude are required" };
  }
  const latitude = Number(rawLatitude);
  const longitude = Number(rawLongitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { error: "latitude and longitude are required" };
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { error: "Coordinates out of range" };
  }
  return { latitude, longitude };
};

const describeBaseLocation = (technician) => ({
  serviceBaseLocation: technician.serviceBaseLocation || null,
  serviceBaseLocationSource: technician.serviceBaseLocationSource || null,
  serviceBaseLocationUpdatedAt: technician.serviceBaseLocationUpdatedAt || null,
  serviceBaseLocationVerified: technician.serviceBaseLocationVerified === true,
  fallbackLocation: technician.location || null,
});

export const getTechnicianServiceBaseLocation = async (req, res) => {
  try {
    const technicianId = req.params.technicianId || req.user?.technicianProfileId;
    if (!mongoose.Types.ObjectId.isValid(technicianId)) {
      return res.status(400).json({ success: false, message: "Invalid technician id", result: {} });
    }
    const technician = await TechnicianProfile.findById(technicianId)
      .select("serviceBaseLocation serviceBaseLocationSource serviceBaseLocationUpdatedAt serviceBaseLocationVerified location primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds enabledCityZoneIds")
      .lean();
    if (!technician) {
      return res.status(404).json({ success: false, message: "Technician not found", result: {} });
    }
    if (shouldEnforceDistrictScope(req)) {
      await assertTechnicianInAdminDistrict(req, technician);
    }
    return res.status(200).json({
      success: true,
      message: "Service base location",
      result: {
        ...describeBaseLocation(technician),
        allowedDistrictIds: getAllowedDistrictIds(technician),
        allowedZoneIds: getAllowedZoneIds(technician),
      },
    });
  } catch (error) {
    console.error("getTechnicianServiceBaseLocation Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message, result: {} });
  }
};

const applyServiceBaseLocation = async ({ technician, latitude, longitude, source, verified, actor, actorRole, reason, force }) => {
  const { district, zone, error } = await resolveDistrictAndZoneFromCoordinates(latitude, longitude);
  if (error || !district) {
    const err = new Error(error || "Unable to resolve district for these coordinates");
    err.statusCode = 400;
    throw err;
  }

  const allowedDistricts = getAllowedDistrictIds(technician);
  const districtAllowed = allowedDistricts.length === 0
    || allowedDistricts.includes(String(district._id));
  if (!districtAllowed && !force) {
    const err = new Error("Base location is outside the technician's approved service districts");
    err.statusCode = 400;
    throw err;
  }

  const allowedZones = getAllowedZoneIds(technician);
  const zoneAllowed = !zone || allowedZones.length === 0 || allowedZones.includes(String(zone._id));

  const before = describeBaseLocation(technician);
  const now = new Date();
  const updated = await TechnicianProfile.findByIdAndUpdate(
    technician._id,
    {
      $set: {
        serviceBaseLocation: {
          type: "Point",
          coordinates: [longitude, latitude],
        },
        serviceBaseLocationSource: source,
        serviceBaseLocationUpdatedAt: now,
        serviceBaseLocationVerified: verified === true,
      },
    },
    { returnDocument: "after", runValidators: true }
  ).select("serviceBaseLocation serviceBaseLocationSource serviceBaseLocationUpdatedAt serviceBaseLocationVerified location enabledDistrictIds allowedCityIds enabledCityZoneIds");

  await writeAuditLog({
    actor,
    actorRole,
    action: "SERVICE_BASE_LOCATION_UPDATED",
    targetType: "TechnicianProfile",
    targetId: technician._id,
    before,
    after: describeBaseLocation(updated),
    reason: reason || null,
    metadata: {
      districtId: String(district._id),
      zoneId: zone ? String(zone._id) : null,
      districtAllowed,
      zoneAllowed,
      forced: force === true,
    },
  });

  return { technician: updated, district, zone, districtAllowed, zoneAllowed };
};

export const updateTechnicianServiceBaseLocation = async (req, res) => {
  try {
    const { technicianId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(technicianId)) {
      return res.status(400).json({ success: false, message: "Invalid technician id", result: {} });
    }
    const input = normalizeBaseLocationInput(req.body);
    if (input.error) {
      return res.status(400).json({ success: false, message: input.error, result: {} });
    }
    const technician = await TechnicianProfile.findById(technicianId)
      .select("serviceBaseLocation serviceBaseLocationSource serviceBaseLocationUpdatedAt serviceBaseLocationVerified location primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds enabledCityZoneIds");
    if (!technician) {
      return res.status(404).json({ success: false, message: "Technician not found", result: {} });
    }
    await assertTechnicianInAdminDistrict(req, technician);

    const result = await applyServiceBaseLocation({
      technician,
      latitude: input.latitude,
      longitude: input.longitude,
      source: "admin",
      verified: req.body?.verified === true,
      actor: req.user?.userId || null,
      actorRole: req.user?.role || "Admin",
      reason: req.body?.reason || null,
      force: req.body?.force === true,
    });

    return res.status(200).json({
      success: true,
      message: "Service base location updated",
      result: {
        ...describeBaseLocation(result.technician),
        districtId: String(result.district._id),
        zoneId: result.zone ? String(result.zone._id) : null,
        districtAllowed: result.districtAllowed,
        zoneAllowed: result.zoneAllowed,
      },
    });
  } catch (error) {
    console.error("updateTechnicianServiceBaseLocation Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, result: {} });
  }
};

export const updateMyServiceBaseLocation = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;
    if (!mongoose.Types.ObjectId.isValid(technicianProfileId)) {
      return res.status(400).json({ success: false, message: "Invalid technician id", result: {} });
    }
    const input = normalizeBaseLocationInput(req.body);
    if (input.error) {
      return res.status(400).json({ success: false, message: input.error, result: {} });
    }
    const technician = await TechnicianProfile.findById(technicianProfileId)
      .select("serviceBaseLocation serviceBaseLocationSource serviceBaseLocationUpdatedAt serviceBaseLocationVerified location enabledDistrictIds allowedCityIds enabledCityZoneIds");
    if (!technician) {
      return res.status(404).json({ success: false, message: "Technician not found", result: {} });
    }

    const result = await applyServiceBaseLocation({
      technician,
      latitude: input.latitude,
      longitude: input.longitude,
      source: "self",
      verified: false,
      actor: req.user?.userId || null,
      actorRole: req.user?.role || "Technician",
      reason: req.body?.reason || null,
      force: false,
    });

    return res.status(200).json({
      success: true,
      message: "Service base location updated",
      result: {
        ...describeBaseLocation(result.technician),
        districtId: String(result.district._id),
        zoneId: result.zone ? String(result.zone._id) : null,
        districtAllowed: result.districtAllowed,
        zoneAllowed: result.zoneAllowed,
      },
    });
  } catch (error) {
    console.error("updateMyServiceBaseLocation Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, result: {} });
  }
};

export const listTechniciansMissingServiceBaseLocation = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const skip = (page - 1) * limit;
    const filter = {
      workStatus: "approved",
      $or: [
        { serviceBaseLocation: null },
        { serviceBaseLocation: { $exists: false } },
        { serviceBaseLocationVerified: { $ne: true } },
        { serviceBaseLocationSource: "last_known" },
      ],
    };
    if (req.query.districtId && !mongoose.Types.ObjectId.isValid(req.query.districtId)) {
      return res.status(400).json({ success: false, message: "Invalid districtId", result: {} });
    }
    const scopedDistrictIds = resolveScopedDistrictIds(req, req.query.districtId || null);
    if (scopedDistrictIds) {
      const scopeCond = await buildTechnicianDistrictFilter(scopedDistrictIds);
      if (scopeCond) filter.$and = [scopeCond];
    }

    const [technicians, total] = await Promise.all([
      TechnicianProfile.find(filter)
        .select("_id userId technicianName serviceBaseLocation serviceBaseLocationSource serviceBaseLocationUpdatedAt serviceBaseLocationVerified location enabledDistrictIds allowedCityIds")
        .populate("userId", "fname lname mobileNumber email")
        .populate("enabledDistrictIds", "name districtName")
        .sort({ serviceBaseLocationVerified: 1, _id: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      TechnicianProfile.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      message: "Technicians needing service base location review",
      result: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit) || 1,
        technicians: technicians.map((technician) => {
          const user = technician.userId || {};
          const name =
            `${user.fname || ""} ${user.lname || ""}`.trim() ||
            technician.technicianName ||
            "Technician";
          const districtDocs = Array.isArray(technician.enabledDistrictIds)
            ? technician.enabledDistrictIds
            : [];
          const districtName = districtDocs
            .map((d) => d?.name || d?.districtName)
            .filter(Boolean)
            .join(", ") || null;
          return {
            technicianId: technician._id,
            userId: user._id || technician.userId,
            name,
            phone: user.mobileNumber || null,
            mobileNumber: user.mobileNumber || null,
            email: user.email || null,
            districtName,
            ...describeBaseLocation(technician),
            allowedDistrictIds: getAllowedDistrictIds(technician),
          };
        }),
      },
    });
  } catch (error) {
    console.error("listTechniciansMissingServiceBaseLocation Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message, result: {} });
  }
};
