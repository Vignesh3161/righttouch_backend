import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";

const fail = (code, message, statusCode = 400, gate = null) => {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  if (gate) err.gate = gate;
  throw err;
};

export const assertTechnicianActivationPrerequisites = async (
  technicianId,
  { trainingCompleted } = {}
) => {
  if (!technicianId || !mongoose.Types.ObjectId.isValid(technicianId)) {
    fail("INVALID_TECHNICIAN_ID", "Invalid Technician ID");
  }

  const profile = await TechnicianProfile.findById(technicianId)
    .select("trainingCompleted workStatus")
    .lean();
  if (!profile) fail("TECHNICIAN_NOT_FOUND", "Technician not found", 404);

  const effectiveTraining =
    trainingCompleted === undefined
      ? profile.trainingCompleted === true
      : Boolean(trainingCompleted);
  if (!effectiveTraining) {
    fail("TRAINING_REQUIRED", "Technician must complete training before approval", 400, "training");
  }

  const kyc = await TechnicianKyc.findOne({ technicianId })
    .select("verificationStatus kycVerified bankVerified bankVerificationStatus")
    .lean();
  if (!kyc || (kyc.verificationStatus !== "approved" && kyc.kycVerified !== true)) {
    fail("KYC_NOT_APPROVED", "KYC must be approved before technician approval", 400, "kyc");
  }

  if (kyc.bankVerified !== true && kyc.bankVerificationStatus !== "approved") {
    fail("BANK_NOT_APPROVED", "Bank payout details must be verified before technician approval", 400, "bank");
  }

  const permissions = await TechnicianDistrictPermission.find({
    technicianId,
    isEnabled: true,
  })
    .select("districtId")
    .lean();
  const districtIds = [
    ...new Set(
      permissions
        .map((p) => String(p.districtId || ""))
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ),
  ];

  let hasValidCoverage = false;
  if (districtIds.length > 0) {
    const activeCities = await OperationalCity.find({
      _id: { $in: districtIds },
      active: { $ne: false },
      isActive: { $ne: false },
      isJobEnabled: { $ne: false },
    })
      .select("_id")
      .lean();

    if (activeCities.length > 0) {
      const activeZone = await CityZone.exists({
        operationalCityId: { $in: activeCities.map((c) => c._id) },
        active: { $ne: false },
      });
      hasValidCoverage = Boolean(activeZone);
    }
  }

  if (!hasValidCoverage) {
    fail(
      "COVERAGE_REQUIRED",
      "At least one active operational district with an active zone must be assigned before technician approval",
      400,
      "district"
    );
  }

  return { profile, kyc };
};
