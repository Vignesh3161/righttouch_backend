import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import { getGstConfig, GST_MODEL_EXCLUSIVE_V4 } from "./gstConfig.js";

export const getTechnicianJobEligibility = async ({ technicianProfileId, session } = {}) => {
  if (!technicianProfileId || !mongoose.Types.ObjectId.isValid(technicianProfileId)) {
    return {
      eligible: false,
      reasons: ["invalid_profileId"],
      status: {
        profileComplete: false,
        workStatus: null,
        isOnline: false,
        kycStatus: "not_submitted",
      },
    };
  }

  let techQuery = TechnicianProfile.findById(technicianProfileId).select(
    "profileComplete workStatus trainingCompleted availability"
  );
  if (session) techQuery = techQuery.session(session);
  const tech = await techQuery;

  if (!tech) {
    return {
      eligible: false,
      reasons: ["technician_not_found"],
      status: {
        profileComplete: false,
        workStatus: null,
        isOnline: false,
        kycStatus: "not_submitted",
      },
    };
  }

  let kycQuery = TechnicianKyc.findOne({ technicianId: technicianProfileId }).select(
    "verificationStatus gstin gstinVerified gstinVerificationStatus"
  );
  if (session) kycQuery = kycQuery.session(session);
  const kyc = await kycQuery;

  const status = {
    profileComplete: Boolean(tech.profileComplete),
    workStatus: tech.workStatus || null,
    isOnline: Boolean(tech.availability?.isOnline),
    kycStatus: kyc?.verificationStatus || "not_submitted",
    gstinStatus: kyc?.gstinVerificationStatus || "not_submitted",
    gstinVerified: Boolean(kyc?.gstinVerified),
  };

  const reasons = [];
  if (!status.profileComplete) reasons.push("profile_incomplete");
  if (status.kycStatus !== "approved") reasons.push("kyc_not_approved");
  if (status.workStatus !== "approved") reasons.push("workStatus_not_approved");
  if (!status.isOnline) reasons.push("offline");
  const gstConfig = getGstConfig();
  if (gstConfig.gstModel === GST_MODEL_EXCLUSIVE_V4 && !status.gstinVerified) {
    reasons.push("gstin_not_verified");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    status,
  };
};

