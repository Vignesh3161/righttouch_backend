import mongoose from "mongoose";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";

const fail = (code, message, statusCode = 400) => {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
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
    fail("TRAINING_REQUIRED", "Technician must complete training before approval");
  }

  const kyc = await TechnicianKyc.findOne({ technicianId })
    .select("verificationStatus kycVerified bankVerified bankVerificationStatus")
    .lean();
  if (!kyc || (kyc.verificationStatus !== "approved" && kyc.kycVerified !== true)) {
    fail("KYC_NOT_APPROVED", "KYC must be approved before technician approval");
  }

  if (kyc.bankVerified !== true && kyc.bankVerificationStatus !== "approved") {
    fail("BANK_NOT_APPROVED", "Bank payout details must be verified before technician approval");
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
  for (const districtId of districtIds) {
    const district = await OperationalCity.findById(districtId)
      .select("active isActive isJobEnabled")
      .lean();
    if (!district || district.active === false || district.isActive === false || district.isJobEnabled === false) {
      continue;
    }
    const activeZone = await CityZone.exists({
      operationalCityId: districtId,
      active: { $ne: false },
    });
    if (activeZone) {
      hasValidCoverage = true;
      break;
    }
  }

  if (!hasValidCoverage) {
    fail(
      "COVERAGE_REQUIRED",
      "At least one active operational district with an active zone must be assigned before technician approval"
    );
  }

  return { profile, kyc };
};
