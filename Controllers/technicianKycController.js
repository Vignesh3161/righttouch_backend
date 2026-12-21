import { SOCKET_ROOMS, SOCKET_EVENTS } from "../Utils/socketConstants.js";
import { emitAdminDashboardEvent } from "../Utils/adminRealtime.js";
import { emitTechnicianStateChanged, emitTechnicianForcedOffline } from "../Utils/technicianRealtime.js";
import { broadcastAdminUnreadCounts } from "./adminNotificationController.js";
import { getIo } from "../Utils/ioAccess.js";
import { sendPushNotification } from "../Utils/sendNotification.js";
import Notification from "../Schemas/Notification.js";
import mongoose from "mongoose";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { getTechnicianJobEligibility } from "../Utils/technicianEligibility.js";
import { getSignedKycUrl } from "../Utils/bunnyUpload.js";
import { maskAadhaar, maskPan, maskAccount, maskUpi, maskIfsc, hashAccountNumber, fingerprintBankDetails } from "../Utils/kycPrivacy.js";
import { writeAuditLog } from "../Utils/audit.js";
import { notify, notifyAdmins } from "../Services/notificationService.js";
import {
  getDekForKycDoc,
  getOrCreateDekForKycDoc,
  encryptIdentityFields,
  encryptBankDetails,
  decryptIdentityFields,
  decryptBankDetails,
} from "../Utils/kycFieldCrypto.js";
import {
  assertTechnicianInAdminDistrict,
  buildTechnicianDistrictFilter,
  getAssignedDistrictObjectIds,
  resolveScopedDistrictIds,
  shouldEnforceDistrictScope,
} from "../Utils/districtScope.js";

const assertTechIdInAdminDistrict = async (req, technicianId) => {
  if (!shouldEnforceDistrictScope(req)) return;
  const tech = await TechnicianProfile.findById(technicianId)
    .select("_id primaryCityId primaryDistrictId enabledDistrictIds allowedCityIds")
    .lean();
  await assertTechnicianInAdminDistrict(req, tech);
};

const isValidObjectId = mongoose.Types.ObjectId.isValid;

const isOwnerOrAdmin = (req) =>
  req.user?.role === "Owner" || req.user?.role === "Admin";

// Sensitive banking data is Owner-only. Admins get masked values.
const isOwnerActor = (req) => req.user?.role === "Owner";

/* ================= PII SAFETY HELPERS ================= */

// Documents are stored as Cloudinary public_ids (private/authenticated
// resources). Sign them at read time; legacy full URLs pass through.
const signKycDocuments = (docs) => {
  if (!docs) return docs;
  return {
    aadhaarUrl: (docs.aadhaarUrl || []).map(getSignedKycUrl),
    panUrl: (docs.panUrl || []).map(getSignedKycUrl),
    dlUrl: (docs.dlUrl || []).map(getSignedKycUrl),
  };
};

// Decrypt the sensitive fields of a KYC doc into a plaintext copy.
// Transparent for legacy (unencrypted) records.
const toPlaintextKycCopy = async (kycDoc) => {
  if (!kycDoc) return kycDoc;
  const dek = await getDekForKycDoc(kycDoc);
  const plain = {
    ...kycDoc,
    ...decryptIdentityFields(kycDoc, dek),
  };
  if (kycDoc.bankDetails && typeof kycDoc.bankDetails === "object") {
    plain.bankDetails = decryptBankDetails(kycDoc.bankDetails, dek);
  }
  return plain;
};

// Mask identity/bank PII on every non-owner read. Decrypts first (fields are
// encrypted at rest) then masks. Pass { fullBank: true } for Owner reads so
// banking identifiers are returned in full while identity stays masked.
const maskKycPii = async (kycDoc, { fullBank = false } = {}) => {
  if (!kycDoc) return kycDoc;
  const plain = await toPlaintextKycCopy(kycDoc);
  const masked = {
    ...plain,
    aadhaarNumber: maskAadhaar(plain.aadhaarNumber),
    panNumber: maskPan(plain.panNumber),
    drivingLicenseNumber: maskPan(plain.drivingLicenseNumber),
  };
  if (plain.bankDetails) {
    masked.bankDetails = fullBank
      ? { ...plain.bankDetails }
      : {
          ...plain.bankDetails,
          accountNumber: maskAccount(plain.bankDetails.accountNumber),
          ifscCode: maskIfsc(plain.bankDetails.ifscCode),
        };
    if (!fullBank && masked.bankDetails.upiId) {
      masked.bankDetails.upiId = maskUpi(masked.bankDetails.upiId);
    }
    delete masked.bankDetails.accountNumberHash;
  }
  // P17 #10: never return the encrypted change-request payload to admin views.
  if (masked.pendingBankChange) {
    masked.pendingBankChange = { ...masked.pendingBankChange, details: undefined };
    delete masked.pendingBankChange.details;
  }
  return masked;
};

// Mask only the banking fields (identity left as-is). Used by the audited
// full-PII endpoint so non-Owners still see identity but never full bank data.
const maskBankPii = (plainBank) => {
  if (!plainBank) return plainBank;
  const out = {
    ...plainBank,
    accountNumber: maskAccount(plainBank.accountNumber),
    ifscCode: maskIfsc(plainBank.ifscCode),
  };
  if (out.upiId) out.upiId = maskUpi(out.upiId);
  delete out.accountNumberHash;
  return out;
};

// Persist offline enforcement — mutating only the response copy is cosmetic
// (location pings / matching read the DB value).
const enforceOffline = async (technicianProfileId) => {
  await TechnicianProfile.updateOne(
    { _id: technicianProfileId, "availability.isOnline": true },
    {
      $set: {
        "availability.isOnline": false,
        "availability.offlineReason": "kyc_ineligible",
        "availability.offlineAt": new Date(),
      },
    }
  );
};

/* ================= VALIDATION HELPERS ================= */
const validateBankDetails = (bankDetails) => {
  if (!bankDetails) return { valid: true }; // Optional

  const errors = [];

  if (bankDetails.accountHolderName) {
    if (!/^[a-zA-Z\s]{3,}$/.test(bankDetails.accountHolderName)) {
      errors.push("Account holder name must be 3+ characters, alphabets and spaces only");
    }
  }

  if (bankDetails.bankName) {
    if (!/^[a-zA-Z\s]{3,}$/.test(bankDetails.bankName)) {
      errors.push("Bank name must be 3+ characters, alphabets and spaces only");
    }
  }

  if (bankDetails.accountNumber) {
    if (!/^\d{9,18}$/.test(bankDetails.accountNumber)) {
      errors.push("Account number must be 9-18 digits only");
    }
  }

  if (bankDetails.ifscCode) {
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(bankDetails.ifscCode.toUpperCase())) {
      errors.push("Invalid IFSC code format. Must be: 4 uppercase letters + 0 + 6 alphanumeric characters");
    }
  }

  if (bankDetails.branchName) {
    if (bankDetails.branchName.length < 3) {
      errors.push("Branch name must be at least 3 characters");
    }
  }

  if (bankDetails.upiId) {
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/.test(bankDetails.upiId)) {
      errors.push("Invalid UPI ID format. Example: username@bank");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
};

const titleCase = (str) => {
  if (!str) return str;
  return str
    .toLowerCase()
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
};


/* ================= GSTIN VALIDATION ================= */
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const normalizeGstin = (value) => String(value || "").trim().toUpperCase();

const validateGstin = (value) => {
  const gstin = normalizeGstin(value);
  if (!gstin) {
    return { valid: false, gstin, errors: ["GSTIN is required"] };
  }
  if (gstin.length !== 15 || !GSTIN_REGEX.test(gstin)) {
    return {
      valid: false,
      gstin,
      errors: ["GSTIN must be a valid 15-character GST number (e.g. 33ABCDE1234F1Z5)"],
    };
  }
  return { valid: true, gstin, errors: [] };
};

/* ================= SUBMIT / UPDATE TECHNICIAN KYC DETAILS ================= */
export const submitTechnicianKyc = async (req, res) => {
  try {
    const {
      aadhaarNumber,
      panNumber,
      drivingLicenseNumber,
    } = req.body;
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    // Load (or create) the doc so we can unwrap/attach the per-document DEK
    // and encrypt the identity numbers before persisting.
    let kyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId });
    if (!kyc) {
      kyc = new TechnicianKyc({ technicianId: technicianProfileId });
    }
    const dek = await getOrCreateDekForKycDoc(kyc);

    kyc.set({
      ...encryptIdentityFields(aadhaarNumber, panNumber, drivingLicenseNumber, dek),
      verificationStatus: "pending",
      rejectionReason: null,
      kycVerified: false,
    });

    await kyc.save();

    const kycObj = kyc.toObject();

    // Self data — return plaintext, not ciphertext.
    Object.assign(kycObj, decryptIdentityFields(kyc, dek));

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "kyc_submitted",
      technicianId: String(technicianProfileId),
    });
    broadcastAdminUnreadCounts(getIo());

    return res.status(200).json({
      success: true,
      message: "KYC details saved successfully",
      result: kycObj,
    });
  } catch (error) {
    console.error("submitTechnicianKyc error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= SUBMIT / UPDATE TECHNICIAN BANK DETAILS (PLAINTEXT) ================= */
export const submitTechnicianBankDetails = async (req, res) => {
  try {
    const bankDetails = req.body;
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    // Validate bank details
    const bankValidation = validateBankDetails(bankDetails);
    if (!bankValidation.valid) {
      return res.status(400).json({
        success: false,
        message: "Invalid bank details",
        result: { errors: bankValidation.errors },
      });
    }

    // 🔍 Check for duplicate account number — unified hash-based check.
    // Mirrors the hash used by the User profile write path (Utils/kycPrivacy.js),
    // plus a plaintext fallback for legacy records created before hashing existed.
    if (bankDetails.accountNumber) {
      const trimmedAccountNumber = String(bankDetails.accountNumber).trim();
      const accountNumberHash = hashAccountNumber(trimmedAccountNumber);

      const duplicateAccount = await TechnicianKyc.findOne({
        $or: [
          { "bankDetails.accountNumberHash": accountNumberHash },
          { "bankDetails.accountNumber": trimmedAccountNumber },
        ],
        technicianId: { $ne: technicianProfileId },
      });

      if (duplicateAccount) {
        return res.status(400).json({
          success: false,
          message: "Account number already registered with another technician",
          result: { field: "accountNumber" },
        });
      }
    }

    const processedBankDetails = {
      accountHolderName: bankDetails.accountHolderName
        ? titleCase(bankDetails.accountHolderName.trim())
        : bankDetails.accountHolderName,
      bankName: bankDetails.bankName ? bankDetails.bankName.trim() : bankDetails.bankName,
      accountNumber: bankDetails.accountNumber ? String(bankDetails.accountNumber).trim() : bankDetails.accountNumber,
      accountNumberHash: bankDetails.accountNumber ? hashAccountNumber(bankDetails.accountNumber) : null,
      ifscCode: bankDetails.ifscCode ? bankDetails.ifscCode.toUpperCase().trim() : bankDetails.ifscCode,
      branchName: bankDetails.branchName ? bankDetails.branchName.trim() : bankDetails.branchName,
      upiId: bankDetails.upiId ? bankDetails.upiId.toLowerCase().trim() : bankDetails.upiId,
    };

    // Load (or create) the doc for the per-document DEK and encrypt the
    // sensitive bank fields before persisting.
    let kyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId });
    if (!kyc) {
      kyc = new TechnicianKyc({ technicianId: technicianProfileId });
    }
    const dek = await getOrCreateDekForKycDoc(kyc);

    // P17 #10: verified details are never overwritten directly. The edit
    // becomes a change request; payouts keep using the verified account.
    if (kyc.bankVerified && kyc.bankVerificationStatus === "approved") {
      kyc.set("pendingBankChange", {
        details: encryptBankDetails(processedBankDetails, dek),
        status: "pending",
        requestedAt: new Date(),
        reviewedAt: null,
        reviewedBy: null,
        rejectionReason: null,
      });
      await kyc.save();
      await writeAuditLog({
        actor: req.user?.userId,
        actorRole: req.user?.role,
        action: "BANK_CHANGE_REQUESTED",
        targetType: "TechnicianKyc",
        targetId: kyc._id,
        metadata: { technicianId: String(technicianProfileId), accountLast4: maskAccount(processedBankDetails.accountNumber) },
      }).catch(() => {});
      emitAdminDashboardEvent("bank_change:new", { technicianId: String(technicianProfileId) });
      notifyAdmins({
        eventType: "BANK_CHANGE_REQUESTED",
        data: {
          technicianId: String(technicianProfileId),
          bankName: processedBankDetails.bankName || "",
          accountLast4: maskAccount(processedBankDetails.accountNumber),
        },
        source: { type: "TechnicianKyc", id: String(kyc._id) },
        correlationId: String(kyc._id),
        idempotencyKey: `bank-change-req:${kyc._id}:${kyc.pendingBankChange.requestedAt.getTime()}`,
      }).catch(() => {});
      return res.status(202).json({
        success: true,
        code: "BANK_CHANGE_PENDING",
        message: "Change request sent. Your current account stays active until admin approves the new details.",
        result: {
          pendingBankChange: {
            status: "pending",
            requestedAt: kyc.pendingBankChange.requestedAt,
            accountNumberMasked: maskAccount(processedBankDetails.accountNumber),
            ifscCode: processedBankDetails.ifscCode,
            bankName: processedBankDetails.bankName,
          },
        },
      });
    }

    const updateData = {
      bankDetails: encryptBankDetails(processedBankDetails, dek),
      bankVerificationStatus: "pending",
      bankRejectionReason: null,
      bankVerified: false,
      bankUpdateRequired: false,
      bankEditableUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days grace period
    };

    kyc.set(updateData);
    await kyc.save();

    // Bank details live ONLY in the encrypted KYC record above. Purge any
    // legacy plaintext copy so account number / IFSC / UPI are never stored
    // in clear on the technician profile.
    await TechnicianProfile.updateOne(
      { _id: technicianProfileId },
      {
        $unset: {
          "bankDetails.accountNumber": "",
          "bankDetails.ifscCode": "",
          "bankDetails.accountName": "",
          "bankDetails.upiId": "",
        },
      }
    ).catch((err) => console.error("TechnicianProfile bank plaintext purge error:", err));

    // NOTE: bank verification resets to pending on change; the manual
    // mark-paid flow re-verifies (verified flag + fingerprint) at payout time.

    const kycObj = kyc.toObject();
    // Self data — return plaintext, not ciphertext.
    if (kycObj.bankDetails) {
      kycObj.bankDetails = decryptBankDetails(kycObj.bankDetails, dek);
      delete kycObj.bankDetails.accountNumberHash;
    }

    return res.status(200).json({
      success: true,
      message: "Bank details saved successfully",
      result: kycObj,
    });
  } catch (error) {
    console.error("submitTechnicianBankDetails error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= UPLOAD TECHNICIAN KYC DOCUMENTS (IMAGES) ================= */
export const uploadTechnicianKycDocuments = async (req, res) => {
  try {
    const authUserId = req.user?.userId;

    if (!authUserId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    if (!req.files || Object.keys(req.files).length === 0) {
      return res.status(400).json({
        success: false,
        message: "KYC documents are required",
        result: {},
      });
    }

    // Enforce Technician role for KYC documents upload
    if (req.user?.role !== "Technician") {
      return res.status(403).json({
        success: false,
        message: "Technician access only",
        result: {},
      });
    }

    const technicianProfileId = req.user?.technicianProfileId;
    if (!technicianProfileId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId });
    if (!kyc) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found",
        result: {},
      });
    }

    // Store Cloudinary public_ids (files live in private/authenticated
    // storage); signed URLs are generated at read time.
    // Use f.filename (public_id) or f.public_id — NEVER f.path (full URL)
    // because getSignedKycUrl treats full URLs as legacy public URLs
    // and returns them unsigned, which fails for authenticated resources.
    const getPublicId = (file) => file.filename || file.public_id;

    if (req.files.aadhaarImage) {
      kyc.documents.aadhaarUrl = req.files.aadhaarImage.map(getPublicId);
    }

    if (req.files.panImage) {
      kyc.documents.panUrl = req.files.panImage.map(getPublicId);
    }

    if (req.files.dlImage) {
      kyc.documents.dlUrl = req.files.dlImage.map(getPublicId);
    }

    // Any document change invalidates the previous approval — force re-review.
    // No exceptions, including already-approved records.
    kyc.verificationStatus = "pending";
    kyc.kycVerified = false;
    kyc.verifiedBy = undefined;
    kyc.verifiedAt = null;
    kyc.rejectionReason = null;

    await kyc.save();

    const fullKyc = await TechnicianKyc.findById(kyc._id);
    const dek = await getDekForKycDoc(fullKyc);
    const kycObj = fullKyc.toObject();
    // Self data — return plaintext, not ciphertext.
    Object.assign(kycObj, decryptIdentityFields(fullKyc, dek));
    if (kycObj.bankDetails) {
      kycObj.bankDetails = decryptBankDetails(kycObj.bankDetails, dek);
      delete kycObj.bankDetails.accountNumberHash;
    }
    kycObj.documents = signKycDocuments(kycObj.documents);

    emitAdminDashboardEvent(SOCKET_EVENTS.TECHNICIAN_CHANGED, {
      action: "kyc_documents_uploaded",
      technicianId: String(technicianProfileId),
    });
    broadcastAdminUnreadCounts(getIo());

    return res.status(200).json({
      success: true,
      message: "KYC images uploaded successfully. Verification status reset to pending.",
      result: kycObj,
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

/* ================= GET ALL TECHNICIAN KYC (ADMIN ONLY) ================= */
export const getAllTechnicianKyc = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    const kycDocs = await TechnicianKyc.find().lean();

    const technicianIds = Array.from(
      new Set(
        kycDocs
          .map((k) => k.technicianId)
          .filter((id) => id && isValidObjectId(id))
          .map((id) => id.toString())
      )
    ).map((id) => new mongoose.Types.ObjectId(id));

    const scopedDistrictIds = resolveScopedDistrictIds(req);
    const techFilter = { _id: { $in: technicianIds } };
    if (scopedDistrictIds) {
      const distCond = await buildTechnicianDistrictFilter(scopedDistrictIds);
      if (distCond) Object.assign(techFilter, distCond);
    }

    const technicians = technicianIds.length
      ? await TechnicianProfile.find(techFilter)
        .select("-__v -bankDetails")
        .populate({
          path: "userId",
          select: "-password -__v",
          options: { lean: true },
        })
        .lean()
      : [];

    const techById = new Map(technicians.map((t) => [t._id.toString(), t]));

    // Persist offline enforcement (single batched write)
    const ineligibleTechnicianIds = [];

    const kyc = [];
    for (const k of kycDocs) {
      const technicianIdRaw = k.technicianId ? k.technicianId.toString() : null;
      const technician = technicianIdRaw ? techById.get(technicianIdRaw) : null;
      const user = technician?.userId || null;
      const technicianResult = technician
        ? {
          ...technician,
          _id: technician._id,
          userId: user?._id || null,
          fname: user?.fname || null,
          lname: user?.lname || null,
          gender: user?.gender || null,
          mobileNumber: user?.mobileNumber || null,
          email: user?.email || null,
        }
        : null;

      // ================= ENFORCE ONLINE PREREQUISITES INTEGRITY =================
      if (technicianResult) {
        const canBeOnline =
          technicianResult.trainingCompleted === true &&
          technicianResult.workStatus === "approved" &&
          k.verificationStatus === "approved";

        if (!canBeOnline) {
          technicianResult.availability = technicianResult.availability || {};
          technicianResult.availability.isOnline = false;
          ineligibleTechnicianIds.push(technicianResult._id.toString());
        }
      }

      kyc.push({
        ...(await maskKycPii(k, { fullBank: isOwnerActor(req) })),
        documents: signKycDocuments(k.documents),
        technicianId: technicianResult,
        technicianIdRaw,
        technicianIdMissing: technicianIdRaw === null,
        orphanedTechnician: technicianIdRaw !== null && !technician,
      });
    }

    const filteredKyc = kyc.filter((k) => !k.orphanedTechnician && k.technicianId !== null);

    if (ineligibleTechnicianIds.length > 0) {
      await TechnicianProfile.updateMany(
        {
          _id: { $in: ineligibleTechnicianIds },
          "availability.isOnline": true,
        },
        {
          $set: {
            "availability.isOnline": false,
            "availability.offlineReason": "kyc_ineligible",
            "availability.offlineAt": new Date(),
          },
        }
      );
    }

    return res.status(200).json({
      success: true,
      message: "KYC fetched successfully",
      result: filteredKyc,
      meta: {
        total: filteredKyc.length
      }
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

/* ================= GET TECHNICIAN KYC (ADMIN / SELF) ================= */
export const getTechnicianKyc = async (req, res) => {
  try {
    const { technicianId } = req.params;

    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    const isPrivileged = isOwnerOrAdmin(req);
    if (isPrivileged) {
      await assertTechIdInAdminDistrict(req, technicianId);
    }
    if (!isPrivileged) {
      const technicianProfileId = req.user?.technicianProfileId;
      if (!technicianProfileId || technicianProfileId.toString() !== technicianId) {
        return res.status(403).json({
          success: false,
          message: "Access denied",
          result: {},
        });
      }
    }

    const kycDoc = await TechnicianKyc.findOne({ technicianId }).lean();

    if (!kycDoc) {
      return res.status(200).json({
        success: true,
        message: "KYC record not found",
        result: null,
      });
    }

    const technician = await TechnicianProfile.findById(technicianId)
      .select("-__v -bankDetails")
      .populate({
        path: "userId",
        select: "-password -__v",
        options: { lean: true }
      })
      .lean();

    // ================= ENFORCE ONLINE PREREQUISITES INTEGRITY =================
    if (technician) {
      const canBeOnline =
        technician.trainingCompleted === true &&
        technician.workStatus === "approved" &&
        kycDoc.verificationStatus === "approved";

      if (!canBeOnline) {
        // Persist the enforcement — not just the response copy
        await enforceOffline(technicianId);
        technician.availability = technician.availability || {};
        technician.availability.isOnline = false;
      }
    }

    // Full bank data is Owner-only; Admins receive masked account/IFSC/UPI.
    const baseKyc = await maskKycPii(kycDoc, { fullBank: isOwnerActor(req) });

    const result = {
      ...baseKyc,
      documents: signKycDocuments(kycDoc.documents),
      technicianId: technician ? {
        ...technician,
        _id: technician._id,
        fname: technician?.userId?.fname || null,
        lname: technician?.userId?.lname || null,
        mobileNumber: technician?.userId?.mobileNumber || null,
        email: technician?.userId?.email || null,
        userId: technician?.userId?._id || null
      } : null,
      technicianIdRaw: technicianId,
      orphanedTechnician: !technician,
    };

    return res.status(200).json({
      success: true,
      message: "KYC fetched successfully",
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

/* ================= GET MY TECHNICIAN KYC (TOKEN AUTH) ================= */
export const getMyTechnicianKyc = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;

    if (!technicianProfileId || !isValidObjectId(technicianProfileId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId })
      .populate({
        path: "technicianId",
        select: "-__v -bankDetails",
        populate: {
          path: "userId",
          select: "-password -__v"
        }
      });

    const eligibility = await getTechnicianJobEligibility({ technicianProfileId });

    if (!kyc) {
      return res.status(200).json({
        success: true,
        message: "KYC record not initialized",
        result: {
          technicianId: technicianProfileId,
          kycVerified: false,
          verificationStatus: "pending",
          bankVerified: false,
          bankVerificationStatus: "pending",
          bankDetails: null,
          documents: { aadhaarUrl: [], panUrl: [], dlUrl: [] },
          eligibility: {
            ...eligibility,
            canWork: false,
          },
        },
      });
    }

    const dek = await getDekForKycDoc(kyc);
    const kycObj = kyc.toObject();

    // Self data — return plaintext, not ciphertext.
    Object.assign(kycObj, decryptIdentityFields(kyc, dek));

    // ================= ENFORCE ONLINE PREREQUISITES INTEGRITY =================
    if (kycObj.technicianId) {
      const tech = kycObj.technicianId;
      const canBeOnline =
        tech.trainingCompleted === true &&
        tech.workStatus === "approved" &&
        kycObj.verificationStatus === "approved";

      if (!canBeOnline) {
        // Persist the enforcement — not just the response copy
        await enforceOffline(technicianProfileId);
        tech.availability = tech.availability || {};
        tech.availability.isOnline = false;
      }
    }

    const workStatus = kycObj?.technicianId?.workStatus || null;
    const bankApproved = kycObj.bankVerificationStatus === "approved" || kycObj.bankVerified === true;

    const normalizedBankVerificationStatus = bankApproved ? "approved" : (kycObj.bankVerificationStatus || "pending");
    const normalizedBankVerified = bankApproved;

    const normalizedEligibility = {
      ...eligibility,
      canWork: workStatus === "approved" ? eligibility.eligible : false,
      status: {
        ...eligibility.status,
        workStatus,
      },
    };

    if (kycObj.bankDetails) {
      kycObj.bankDetails = decryptBankDetails(kycObj.bankDetails, dek);
      delete kycObj.bankDetails.accountNumberHash;
    }
    // P17 #10: expose the change-request state, masked, never the ciphertext.
    if (kycObj.pendingBankChange) {
      const pendingPlain = kycObj.pendingBankChange.details
        ? decryptBankDetails(kycObj.pendingBankChange.details, dek) || {}
        : null;
      kycObj.pendingBankChange = {
        status: kycObj.pendingBankChange.status || "none",
        requestedAt: kycObj.pendingBankChange.requestedAt || null,
        reviewedAt: kycObj.pendingBankChange.reviewedAt || null,
        rejectionReason: kycObj.pendingBankChange.rejectionReason || null,
        accountNumberMasked: pendingPlain ? maskAccount(pendingPlain.accountNumber) : null,
        ifscCode: pendingPlain?.ifscCode || null,
        bankName: pendingPlain?.bankName || null,
      };
    }
    kycObj.documents = signKycDocuments(kycObj.documents);

    return res.status(200).json({
      success: true,
      message: "KYC fetched successfully",
      result: {
        ...kycObj,
        bankVerified: normalizedBankVerified,
        bankVerificationStatus: normalizedBankVerificationStatus,
        eligibility: normalizedEligibility,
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

/* ================= GET FULL KYC PII (AUDITED, OWNER/ADMIN ONLY) ================= */
// Unlike the regular reads (which mask PII), this returns the full identity
// and, for Owners only, full bank details. Admins receive masked banking
// fields. Every access is written to the audit log. Use only for fraud cases /
// document verification where the masked view is insufficient.
export const getTechnicianKycFull = async (req, res) => {
  try {
    const { technicianId } = req.params;

    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Technician ID",
        result: {},
      });
    }

    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const kycDoc = await TechnicianKyc.findOne({ technicianId }).lean();

    if (!kycDoc) {
      return res.status(200).json({
        success: true,
        message: "KYC record not found",
        result: null,
      });
    }

    // 🔏 Audit the access — who saw full PII, when, for whom
    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "KYC_FULL_PII_VIEW",
      targetType: "TechnicianKyc",
      targetId: kycDoc._id,
      metadata: { technicianId },
    });

    const dek = await getDekForKycDoc(kycDoc);
    Object.assign(kycDoc, decryptIdentityFields(kycDoc, dek));
    if (kycDoc.bankDetails) {
      const plainBank = decryptBankDetails(kycDoc.bankDetails, dek);
      // Full banking data is Owner-only; Admins get masked account/UPI.
      kycDoc.bankDetails = isOwnerActor(req) ? plainBank : maskBankPii(plainBank);
      delete kycDoc.bankDetails.accountNumberHash;
    }
    kycDoc.documents = signKycDocuments(kycDoc.documents);

    return res.status(200).json({
      success: true,
      message: "Full KYC details fetched (audited)",
      result: kycDoc,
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

/* ================= ADMIN VERIFY / REJECT TECHNICIAN KYC ================= */
export const verifyTechnicianKyc = async (req, res) => {
  try {
    const { technicianId, status, rejectionReason } = req.body;

    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    if (!technicianId || !isValidObjectId(technicianId) || !status) {
      return res.status(400).json({
        success: false,
        message: "Technician ID and status are required",
        result: {},
      });
    }

    if (!["approved", "rejected"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid verification status",
        result: {},
      });
    }

    if (status === "rejected" && !rejectionReason) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId }).select("+bankDetails.accountNumber");
    if (!kyc) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found",
        result: {},
      });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    // Decrypt the sensitive fields in memory for verification decisions and
    // the fingerprint. Persisted data stays encrypted.
    const dek = await getDekForKycDoc(kyc);
    const plainIdentity = decryptIdentityFields(kyc, dek);
    const plainBank = decryptBankDetails(kyc.bankDetails, dek);

    // CHECK BEFORE APPROVAL - Validate all required identity documents
    if (status === "approved") {
      const missingFields = [];

      // Check KYC Documents
      if (!plainIdentity.aadhaarNumber) missingFields.push("Aadhaar Number");
      if (!kyc.documents?.aadhaarUrl || kyc.documents.aadhaarUrl.length === 0) missingFields.push("Aadhaar Images");

      if (!plainIdentity.panNumber) missingFields.push("PAN Number");
      if (!kyc.documents?.panUrl || kyc.documents.panUrl.length === 0) missingFields.push("PAN Image");

      if (!plainIdentity.drivingLicenseNumber) missingFields.push("Driving License Number");
      if (!kyc.documents?.dlUrl || kyc.documents.dlUrl.length === 0) missingFields.push("Driving License Images");

      // If any required identity field is missing, reject the approval
      if (missingFields.length > 0) {
        return res.status(400).json({
          success: false,
          code: "KYC_FIELDS_MISSING",
          message: `Cannot approve KYC. Missing required fields: ${missingFields.join(", ")}`,
          missingFields,
          result: {
            missingFields,
            details: "Please ensure all documents (Aadhaar, PAN, Driving License with images) are complete before approval."
          },
        });
      }
    }

    const previousStatus = kyc.verificationStatus;
    kyc.verificationStatus = status;
    kyc.kycVerified = status === "approved";
    kyc.rejectionReason = status === "rejected" ? rejectionReason : null;
    kyc.verifiedAt = new Date();
    kyc.verifiedBy = req.user.userId;

    await kyc.save();

    // 🔏 Audit the approval/rejection decision
    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: status === "approved" ? "KYC_APPROVED" : "KYC_REJECTED",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      before: { verificationStatus: previousStatus },
      after: { verificationStatus: status },
      reason: status === "rejected" ? rejectionReason : null,
      metadata: { technicianId },
    });

    let technicianProfile = await TechnicianProfile.findById(technicianId)
      .select("trainingCompleted workStatus")
      .lean();

    if (status === "approved") {
      if (technicianProfile?.trainingCompleted && technicianProfile.workStatus === "pending") {
        await TechnicianProfile.updateOne(
          { _id: technicianId, workStatus: "pending" },
          { $set: { workStatus: "trained" } }
        );
        technicianProfile = { ...technicianProfile, workStatus: "trained" };
      }
    } else {
      const suspension = await TechnicianProfile.updateOne(
        { _id: technicianId, workStatus: "approved" },
        {
          $set: {
            workStatus: "suspended",
            "availability.isOnline": false,
            "availability.offlineReason": status === "rejected" ? "kyc_rejected" : "kyc_ineligible",
            "availability.offlineAt": new Date(),
          },
        }
      );
      if (suspension.modifiedCount > 0 && technicianProfile) {
        technicianProfile = { ...technicianProfile, workStatus: "suspended" };
      }
      if (status === "rejected") {
        const { releaseFutureScheduledSlotsForTechnician } = await import("../Services/technicianSlotService.js");
        await releaseFutureScheduledSlotsForTechnician({
          technicianId,
          reason: "kyc_rejected",
          actor: req.user?.userId,
          io: req.io,
        }).catch((releaseErr) =>
          console.error("Scheduled slot release after KYC rejection failed:", releaseErr.message)
        );
      }
    }

    const kycObj = await maskKycPii(kyc.toObject());
    kycObj.documents = signKycDocuments(kycObj.documents);

    // 📡 Notify the technician immediately (approval / rejection).
    await emitTechnicianStateChanged({
      technicianId,
      action: status === "approved" ? "kyc_approved" : "kyc_rejected",
      extra: { rejectionReason: status === "approved" ? null : rejectionReason || null },
    }).catch(() => {});
    // Persistent notification + push, so a technician with the app closed
    // still learns the KYC outcome (the socket events above need the app open).
    await notify({
      eventType: "KYC_STATUS_UPDATED",
      recipientId: technicianId,
      recipientType: "technician",
      data: { status, rejectionReason: status === "rejected" ? rejectionReason || null : null },
      source: { type: "technician_kyc", id: String(kyc._id) },
      correlationId: String(kyc._id),
      idempotencyKey: `kyc:${kyc._id}:${status}:${Date.now()}`,
    }).catch((notifyErr) => console.error("KYC notification failed:", notifyErr.message));
    if (status !== "approved") {
      await emitTechnicianForcedOffline({
        technicianId,
        reason: status === "rejected" ? "kyc_rejected" : "kyc_ineligible",
        message:
          status === "rejected"
            ? `Your KYC was rejected${rejectionReason ? `: ${rejectionReason}` : "."}`
            : "Your KYC is no longer eligible. You have been set offline.",
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: `KYC ${status} successfully`,
      result: {
        ...kycObj,
        workStatus: technicianProfile?.workStatus || null,
        nextStep: status === "approved"
          ? (technicianProfile?.trainingCompleted ? "district_assignment" : "training")
          : null,
      },
    });
  } catch (error) {
    console.error("verifyTechnicianKyc error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= ADMIN VERIFY / REJECT BANK DETAILS ================= */
/* P17 #10: admin list of pending bank change requests (masked). */
export const listBankChangeRequests = async (req, res) => {
  try {
    const status = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : "pending";
    const filter = { "pendingBankChange.status": status };
    const scoped = getAssignedDistrictObjectIds(req);
    if (Array.isArray(scoped)) {
      const techFilter = await buildTechnicianDistrictFilter(scoped);
      if (!techFilter) return res.json({ success: true, message: "Bank change requests", result: [] });
      const techIds = await TechnicianProfile.find(techFilter).distinct("_id");
      filter.technicianId = { $in: techIds };
    }
    const rows = await TechnicianKyc.find(filter)
      .populate("pendingBankChange.reviewedBy", "fname lname email role")
      .sort({ "pendingBankChange.requestedAt": -1 })
      .limit(200);
    const result = [];
    for (const kyc of rows) {
      const dek = await getDekForKycDoc(kyc);
      const currentRaw =
        kyc.pendingBankChange?.status === "approved" && kyc.pendingBankChange?.previousDetails
          ? kyc.pendingBankChange.previousDetails
          : kyc.bankDetails;
      const current = decryptBankDetails(currentRaw, dek) || {};
      const next = decryptBankDetails(kyc.pendingBankChange?.details, dek) || {};
      const tech = await TechnicianProfile.findById(kyc.technicianId)
        .select("userId workStatus")
        .populate({ path: "userId", select: "fname lname mobileNumber email" })
        .lean();
      const reviewer = kyc.pendingBankChange?.reviewedBy && typeof kyc.pendingBankChange.reviewedBy === "object"
        ? kyc.pendingBankChange.reviewedBy
        : null;
      const view = (b) => ({
        accountHolderName: b.accountHolderName || null,
        bankName: b.bankName || null,
        accountNumberMasked: maskAccount(b.accountNumber),
        ifscCode: b.ifscCode || null,
        branchName: b.branchName || null,
        upiId: b.upiId ? maskUpi(b.upiId) : null,
      });
      result.push({
        technicianId: String(kyc.technicianId),
        technicianName: [tech?.userId?.fname, tech?.userId?.lname].filter(Boolean).join(" ") || null,
        technicianMobile: tech?.userId?.mobileNumber || null,
        technicianEmail: tech?.userId?.email || null,
        technicianWorkStatus: tech?.workStatus || null,
        status: kyc.pendingBankChange?.status,
        requestedAt: kyc.pendingBankChange?.requestedAt,
        reviewedAt: kyc.pendingBankChange?.reviewedAt,
        reviewedBy: reviewer?._id ? String(reviewer._id) : null,
        reviewedByName: reviewer ? [reviewer.fname, reviewer.lname].filter(Boolean).join(" ") || reviewer.email || "Admin" : null,
        reviewedByEmail: reviewer?.email || null,
        rejectionReason: kyc.pendingBankChange?.rejectionReason || null,
        current: view(current),
        requested: view(next),
      });
    }
    return res.json({ success: true, message: "Bank change requests", result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message, result: {} });
  }
};

/* P17 #10: approve or reject a bank change request (Owner only, like verify). */
export const reviewBankChangeRequest = async (req, res) => {
  try {
    if (!isOwnerActor(req)) {
      return res.status(403).json({ success: false, message: "Owner access only", result: {} });
    }
    const { technicianId } = req.params;
    const approve = req.body?.approve === true;
    const reason = String(req.body?.reason || "").trim();
    if (!isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Invalid technician id", result: {} });
    }
    if (!approve && reason.length < 3) {
      return res.status(400).json({ success: false, code: "REASON_REQUIRED", message: "A reason is required to reject", result: {} });
    }
    await assertTechIdInAdminDistrict(req, technicianId);
    const kyc = await TechnicianKyc.findOne({ technicianId, "pendingBankChange.status": "pending" });
    if (!kyc) {
      return res.status(409).json({ success: false, code: "NO_PENDING_CHANGE", message: "No pending bank change for this technician", result: {} });
    }
    const dek = await getDekForKycDoc(kyc);
    const now = new Date();
    const previousSnapshot = kyc.bankDetails || null;
    if (approve) {
      const next = decryptBankDetails(kyc.pendingBankChange.details, dek);
      const check = validateBankDetails(next);
      if (!check.valid) {
        return res.status(400).json({ success: false, message: "Invalid bank details", result: { errors: check.errors } });
      }
      kyc.bankDetails = kyc.pendingBankChange.details;
      kyc.bankVerified = true;
      kyc.bankVerificationStatus = "approved";
      kyc.bankRejectionReason = null;
      kyc.bankVerifiedAt = now;
      kyc.bankVerifiedBy = req.user.userId;
      kyc.bankUpdateRequired = false;
      kyc.bankDetailsFingerprint = fingerprintBankDetails(next);
    }
    kyc.set("pendingBankChange.status", approve ? "approved" : "rejected");
    kyc.set("pendingBankChange.previousDetails", previousSnapshot);
    kyc.set("pendingBankChange.reviewedAt", now);
    kyc.set("pendingBankChange.reviewedBy", req.user.userId);
    kyc.set("pendingBankChange.rejectionReason", approve ? null : reason);
    await kyc.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: approve ? "BANK_CHANGE_APPROVED" : "BANK_CHANGE_REJECTED",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      reason: approve ? null : reason,
      metadata: { technicianId },
    }).catch(() => {});
    await notify({
      eventType: approve ? "BANK_CHANGE_APPROVED" : "BANK_CHANGE_REJECTED",
      recipientId: technicianId,
      recipientType: "technician",
      data: {
        technicianId: String(technicianId),
        rejectionReason: approve ? "" : reason || "",
      },
      source: { type: "TechnicianKyc", id: String(kyc._id) },
      correlationId: String(kyc._id),
      idempotencyKey: `bank-change-review:${kyc._id}:${approve ? "approved" : "rejected"}:${now.getTime()}`,
    }).catch(() => {});
    getIo()?.to(SOCKET_ROOMS.TECHNICIAN(String(technicianId))).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      type: approve ? "BANK_CHANGE_APPROVED" : "BANK_CHANGE_REJECTED",
      title: approve ? "Bank details updated" : "Bank change rejected",
      body: approve ? "Your new bank account is approved for payouts." : `Your bank change was rejected: ${reason}`,
      createdAt: now.toISOString(),
    });
    await emitTechnicianStateChanged({
      technicianId,
      action: approve ? "bank_change_approved" : "bank_change_rejected",
    }).catch(() => {});

    return res.json({
      success: true,
      message: approve ? "Bank change approved" : "Bank change rejected",
      result: { technicianId, status: approve ? "approved" : "rejected" },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message, result: {} });
  }
};

export const verifyBankDetails = async (req, res) => {
  try {
    const { technicianId, verified, bankRejectionReason } = req.body;

    if (!isOwnerActor(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner access only",
        result: {},
      });
    }

    if (!technicianId || !isValidObjectId(technicianId) || typeof verified !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "Technician ID and 'verified' boolean are required",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId });
    if (!kyc) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found",
        result: {},
      });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const dek = await getDekForKycDoc(kyc);
    const plainBank = decryptBankDetails(kyc.bankDetails, dek);

    if (verified) {
      // Re-use existing format validation
      const bankValidation = validateBankDetails(plainBank);
      if (!bankValidation.valid) {
        return res.status(400).json({
          success: false,
          message: "Invalid bank details",
          result: { errors: bankValidation.errors },
        });
      }

      const hasUpi = Boolean(plainBank?.upiId);
      const hasBankAccount =
        Boolean(plainBank?.accountNumber) &&
        Boolean(plainBank?.ifscCode);

      if (!hasUpi && !hasBankAccount) {
        return res.status(400).json({
          success: false,
          message: "Technician must provide either a valid UPI ID or Bank Account with IFSC code before verification",
        });
      }
    }

    const previousBankStatus = kyc.bankVerificationStatus;
    kyc.bankVerified = verified;
    kyc.bankVerificationStatus = verified ? "approved" : "rejected";
    kyc.bankRejectionReason = verified ? null : bankRejectionReason;
    kyc.bankVerifiedAt = new Date();
    kyc.bankVerifiedBy = req.user.userId;
    kyc.bankUpdateRequired = !verified;
    kyc.bankEditableUntil = verified ? null : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    // Capture the exact details that were verified
    kyc.bankDetailsFingerprint = verified ? fingerprintBankDetails(plainBank) : null;

    await kyc.save();

    if (!verified) {
      const { releaseFutureScheduledSlotsForTechnician } = await import("../Services/technicianSlotService.js");
      await releaseFutureScheduledSlotsForTechnician({
        technicianId,
        reason: "bank_rejected",
        actor: req.user?.userId,
        io: req.io,
      }).catch((releaseErr) =>
        console.error("Scheduled slot release after bank rejection failed:", releaseErr.message)
      );
    }

    // 🔏 Audit the bank verification decision
    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: verified ? "BANK_VERIFIED" : "BANK_REJECTED",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      before: { bankVerificationStatus: previousBankStatus },
      after: { bankVerificationStatus: verified ? "approved" : "rejected" },
      reason: verified ? null : bankRejectionReason,
      metadata: { technicianId },
    });

    const kycObj = await maskKycPii(kyc.toObject());
    kycObj.documents = signKycDocuments(kycObj.documents);

    await notify({
      eventType: verified ? "BANK_VERIFIED" : "BANK_REJECTED",
      recipientId: technicianId,
      recipientType: "technician",
      data: {
        technicianId: String(technicianId),
        rejectionReason: verified ? "" : bankRejectionReason || "",
      },
      source: { type: "TechnicianKyc", id: String(kyc._id) },
      correlationId: String(kyc._id),
      idempotencyKey: `bank-verify:${kyc._id}:${verified ? "approved" : "rejected"}:${kyc.bankVerifiedAt.getTime()}`,
    }).catch(() => {});
    getIo()?.to(SOCKET_ROOMS.TECHNICIAN(String(technicianId))).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      type: verified ? "BANK_VERIFIED" : "BANK_REJECTED",
      title: verified ? "Bank Account Verified" : "Bank Verification Failed",
      body: verified
        ? "Your bank details have been verified for payouts."
        : `Your bank details require updates${bankRejectionReason ? `: ${bankRejectionReason}` : "."}`,
      createdAt: new Date().toISOString(),
    });

    await emitTechnicianStateChanged({
      technicianId,
      action: verified ? "bank_verified" : "bank_rejected",
      extra: { bankRejectionReason: verified ? null : bankRejectionReason || null },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: `Bank details ${verified ? "verified" : "rejected"} successfully`,
      result: kycObj,
    });
  } catch (error) {
    console.error("verifyBankDetails error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : "Server error",
      result: { error: error.message },
    });
  }
};

/* ================= DELETE TECHNICIAN KYC ================= */
export const deleteTechnicianKyc = async (req, res) => {
  try {
    const { technicianId } = req.params;

    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    const result = await TechnicianKyc.findOneAndDelete({ technicianId });

    if (!result) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found",
        result: {},
      });
    }

    return res.status(200).json({
      success: true,
      message: "KYC record deleted successfully",
      result: { technicianId },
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

/* ================= GET ORPHANED KYC (NO MATCHING TECHNICIAN) ================= */
export const getOrphanedKyc = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    const kycDocs = await TechnicianKyc.find().lean();

    // Manual check for orphans since we want to list exactly what is broken
    const orphans = [];
    for (const k of kycDocs) {
      if (!k.technicianId || !isValidObjectId(k.technicianId)) {
        orphans.push({ ...k, reason: "id_missing_or_invalid" });
        continue;
      }
      const tech = await TechnicianProfile.findById(k.technicianId).select("_id");
      if (!tech) {
        orphans.push({ ...k, reason: "technician_not_found" });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Orphaned KYC fetched successfully",
      result: orphans,
      meta: { count: orphans.length }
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

/* ================= DELETE SPECIFIC ORPHANED KYC ================= */
export const deleteOrphanedKyc = async (req, res) => {
  try {
    const { kycId } = req.params;

    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    const result = await TechnicianKyc.findByIdAndDelete(kycId);
    if (!result) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found",
        result: {},
      });
    }

    return res.status(200).json({
      success: true,
      message: "Orphaned KYC deleted successfully",
      result: { kycId },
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

/* ================= DELETE ALL ORPHANED KYC ================= */
export const deleteAllOrphanedKyc = async (req, res) => {
  try {
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: "Owner/Admin access only",
        result: {},
      });
    }

    const kycDocs = await TechnicianKyc.find().lean();
    let deletedCount = 0;

    for (const k of kycDocs) {
      let isOrphan = false;
      if (!k.technicianId || !isValidObjectId(k.technicianId)) {
        isOrphan = true;
      } else {
        const tech = await TechnicianProfile.findById(k.technicianId).select("_id");
        if (!tech) isOrphan = true;
      }

      if (isOrphan) {
        await TechnicianKyc.findByIdAndDelete(k._id);
        deletedCount++;
      }
    }

    return res.status(200).json({
      success: true,
      message: "All orphaned KYC records cleaned up",
      result: { deletedCount },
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

/* ================= ADMIN UPDATE TECHNICIAN KYC DETAILS ================= */


/* ================= TECHNICIAN SELF: SUBMIT GSTIN ================= */
export const submitTechnicianGstin = async (req, res) => {
  try {
    const technicianProfileId = req.user?.technicianProfileId;
    if (!technicianProfileId) {
      return res.status(401).json({ success: false, message: "Unauthorized", result: {} });
    }

    const validation = validateGstin(req.body?.gstin);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: "Invalid GSTIN",
        result: { errors: validation.errors },
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId: technicianProfileId });
    if (!kyc) {
      return res.status(404).json({
        success: false,
        message: "KYC record not found. Complete KYC first.",
        result: {},
      });
    }

    const previousGstin = kyc.gstin || null;
    const sameGstin = previousGstin === validation.gstin;
    kyc.gstin = validation.gstin;
    if (req.body?.gstinLegalName !== undefined || req.body?.legalName !== undefined) {
      kyc.gstinLegalName = String(req.body.gstinLegalName ?? req.body.legalName ?? "").trim() || null;
    }
    if (req.body?.gstinAddress !== undefined || req.body?.address !== undefined) {
      kyc.gstinAddress = String(req.body.gstinAddress ?? req.body.address ?? "").trim() || null;
    }
    if (!sameGstin) {
      kyc.gstinVerified = false;
      kyc.gstinVerificationStatus = "pending";
      kyc.gstinRejectionReason = null;
      kyc.gstinVerifiedBy = null;
      kyc.gstinVerifiedAt = null;
    } else if (!kyc.gstinVerificationStatus || kyc.gstinVerificationStatus === "not_submitted") {
      kyc.gstinVerificationStatus = kyc.gstinVerified ? "approved" : "pending";
    }
    await kyc.save();

    await writeAuditLog({
      actor: req.user?.userId || null,
      actorRole: req.user?.role || null,
      action: "TECHNICIAN_GSTIN_SUBMITTED",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      before: { gstin: previousGstin },
      after: { gstin: kyc.gstin, gstinVerificationStatus: kyc.gstinVerificationStatus },
      metadata: { technicianId: technicianProfileId },
    });

    return res.status(200).json({
      success: true,
      message: "GSTIN saved and queued for admin verification",
      result: {
        gstin: kyc.gstin,
        gstinVerified: kyc.gstinVerified,
        gstinVerificationStatus: kyc.gstinVerificationStatus,
      },
    });
  } catch (error) {
    console.error("submitTechnicianGstin error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Server error", result: {} });
  }
};

/* ================= ADMIN: UPDATE GSTIN ================= */
export const adminUpdateTechnicianGstin = async (req, res) => {
  try {
    const { technicianId } = req.params;
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only", result: {} });
    }
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required", result: {} });
    }

    const validation = validateGstin(req.body?.gstin);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: "Invalid GSTIN",
        result: { errors: validation.errors },
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId });
    if (!kyc) {
      return res.status(404).json({ success: false, message: "KYC record not found", result: {} });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const previousGstin = kyc.gstin || null;
    const sameGstin = previousGstin === validation.gstin;
    kyc.gstin = validation.gstin;
    if (req.body?.gstinLegalName !== undefined || req.body?.legalName !== undefined) {
      kyc.gstinLegalName = String(req.body.gstinLegalName ?? req.body.legalName ?? "").trim() || null;
    }
    if (req.body?.gstinAddress !== undefined || req.body?.address !== undefined) {
      kyc.gstinAddress = String(req.body.gstinAddress ?? req.body.address ?? "").trim() || null;
    }
    if (!sameGstin) {
      kyc.gstinVerified = false;
      kyc.gstinVerificationStatus = "pending";
      kyc.gstinRejectionReason = null;
      kyc.gstinVerifiedBy = null;
      kyc.gstinVerifiedAt = null;
    }
    await kyc.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "ADMIN_UPDATED_TECHNICIAN_GSTIN",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      before: { gstin: previousGstin },
      after: { gstin: kyc.gstin, gstinVerificationStatus: kyc.gstinVerificationStatus },
      metadata: { technicianId },
    });

    return res.status(200).json({
      success: true,
      message: "GSTIN updated. Verification is pending.",
      result: {
        gstin: kyc.gstin,
        gstinVerified: kyc.gstinVerified,
        gstinVerificationStatus: kyc.gstinVerificationStatus,
      },
    });
  } catch (error) {
    console.error("adminUpdateTechnicianGstin error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Server error", result: {} });
  }
};

/* ================= ADMIN: VERIFY / REJECT GSTIN ================= */
export const verifyTechnicianGstin = async (req, res) => {
  try {
    const technicianId = req.body?.technicianId || req.params?.technicianId;
    const { verified, gstinRejectionReason } = req.body || {};
    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only", result: {} });
    }
    if (!technicianId || !isValidObjectId(technicianId) || typeof verified !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "Technician ID and 'verified' boolean are required",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId });
    if (!kyc) {
      return res.status(404).json({ success: false, message: "KYC record not found", result: {} });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const validation = validateGstin(kyc.gstin);
    if (verified && !validation.valid) {
      return res.status(400).json({
        success: false,
        message: "Cannot verify: technician has no valid GSTIN on file",
        result: { errors: validation.errors },
      });
    }

    const previousStatus = kyc.gstinVerificationStatus;
    kyc.gstinVerified = verified;
    kyc.gstinVerificationStatus = verified ? "approved" : "rejected";
    kyc.gstinRejectionReason = verified ? null : String(gstinRejectionReason || "").trim() || null;
    kyc.gstinVerifiedBy = req.user.userId;
    kyc.gstinVerifiedAt = new Date();
    await kyc.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: verified ? "TECHNICIAN_GSTIN_VERIFIED" : "TECHNICIAN_GSTIN_REJECTED",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      before: { gstinVerificationStatus: previousStatus },
      after: {
        gstinVerificationStatus: kyc.gstinVerificationStatus,
        gstin: kyc.gstin || null,
      },
      reason: verified ? null : kyc.gstinRejectionReason,
      metadata: { technicianId },
    });

    return res.status(200).json({
      success: true,
      message: `GSTIN ${verified ? "verified" : "rejected"} successfully`,
      result: {
        gstin: kyc.gstin,
        gstinVerified: kyc.gstinVerified,
        gstinVerificationStatus: kyc.gstinVerificationStatus,
      },
    });
  } catch (error) {
    console.error("verifyTechnicianGstin error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Server error", result: {} });
  }
};

// Admin/Owner can correct a technician's identity KYC fields (Aadhaar/PAN/DL).
// Any change resets the KYC verification to pending so it is re-approved.
export const adminUpdateTechnicianKycDetails = async (req, res) => {
  try {
    const { technicianId } = req.params;
    const { aadhaarNumber, panNumber, drivingLicenseNumber } = req.body;

    if (!isOwnerOrAdmin(req)) {
      return res.status(403).json({ success: false, message: "Owner/Admin access only", result: {} });
    }
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required", result: {} });
    }
    if (
      aadhaarNumber === undefined &&
      panNumber === undefined &&
      drivingLicenseNumber === undefined
    ) {
      return res.status(400).json({
        success: false,
        message: "Provide at least one of aadhaarNumber, panNumber, drivingLicenseNumber",
        result: {},
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId });
    if (!kyc) {
      return res.status(404).json({ success: false, message: "KYC record not found", result: {} });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const dek = await getOrCreateDekForKycDoc(kyc);
    const existing = decryptIdentityFields(kyc, dek);
    const merged = {
      aadhaarNumber: aadhaarNumber !== undefined ? aadhaarNumber : existing.aadhaarNumber,
      panNumber: panNumber !== undefined ? panNumber : existing.panNumber,
      drivingLicenseNumber:
        drivingLicenseNumber !== undefined ? drivingLicenseNumber : existing.drivingLicenseNumber,
    };

    kyc.set(encryptIdentityFields(merged.aadhaarNumber, merged.panNumber, merged.drivingLicenseNumber, dek));
    // Identity changed → reset verification (must be re-approved by admin).
    kyc.verificationStatus = "pending";
    kyc.kycVerified = false;
    kyc.rejectionReason = null;
    await kyc.save();

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "KYC_DETAILS_UPDATED_BY_ADMIN",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      after: { technicianId, fields: Object.keys(req.body) },
      metadata: { technicianId },
    });

    const kycObj = await maskKycPii(kyc.toObject());
    kycObj.documents = signKycDocuments(kycObj.documents);

    await emitTechnicianStateChanged({
      technicianId,
      action: "kyc_details_updated",
      extra: { verificationStatus: "pending" },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: "KYC details updated successfully",
      result: kycObj,
    });
  } catch (error) {
    console.error("adminUpdateTechnicianKycDetails error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Server error", result: {} });
  }
};

/* ================= ADMIN UPDATE TECHNICIAN BANK DETAILS ================= */
// Admin/Owner can correct a technician's bank/UPI details. Re-encrypts,
// recomputes the verification fingerprint, and resets bank verification to
// pending (re-verified at manual mark-paid time).
export const adminUpdateTechnicianBankDetails = async (req, res) => {
  try {
    const { technicianId } = req.params;
    const bankDetails = req.body || {};

    if (!isOwnerActor(req)) {
      return res.status(403).json({ success: false, message: "Owner access only", result: {} });
    }
    if (!technicianId || !isValidObjectId(technicianId)) {
      return res.status(400).json({ success: false, message: "Valid technicianId is required", result: {} });
    }

    const validation = validateBankDetails(bankDetails);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: "Invalid bank details",
        result: { errors: validation.errors },
      });
    }

    const kyc = await TechnicianKyc.findOne({ technicianId });
    if (!kyc) {
      return res.status(404).json({ success: false, message: "KYC record not found", result: {} });
    }
    await assertTechIdInAdminDistrict(req, technicianId);

    const dek = await getDekForKycDoc(kyc);
    const existingBank = decryptBankDetails(kyc.bankDetails, dek) || {};

    // Merge provided fields over the existing ones (partial updates allowed).
    const merged = {
      accountHolderName: bankDetails.accountHolderName ?? existingBank.accountHolderName,
      bankName: bankDetails.bankName ?? existingBank.bankName,
      accountNumber: bankDetails.accountNumber ?? existingBank.accountNumber,
      ifscCode: bankDetails.ifscCode ?? existingBank.ifscCode,
      branchName: bankDetails.branchName ?? existingBank.branchName,
      upiId: bankDetails.upiId ?? existingBank.upiId,
    };

    const trimmedAccountNumber = merged.accountNumber ? String(merged.accountNumber).trim() : null;
    const accountNumberHash = trimmedAccountNumber ? hashAccountNumber(trimmedAccountNumber) : null;

    // Duplicate account guard (exclude the technician being updated).
    if (trimmedAccountNumber) {
      const duplicate = await TechnicianKyc.findOne({
        $or: [
          { "bankDetails.accountNumberHash": accountNumberHash },
          { "bankDetails.accountNumber": trimmedAccountNumber },
        ],
        technicianId: { $ne: technicianId },
      });
      if (duplicate) {
        return res.status(400).json({
          success: false,
          message: "Account number already registered with another technician",
          result: { field: "accountNumber" },
        });
      }
    }

    const processedBankDetails = {
      accountHolderName: merged.accountHolderName
        ? titleCase(String(merged.accountHolderName).trim())
        : merged.accountHolderName,
      bankName: merged.bankName ? String(merged.bankName).trim() : merged.bankName,
      accountNumber: trimmedAccountNumber,
      accountNumberHash,
      ifscCode: merged.ifscCode ? String(merged.ifscCode).toUpperCase().trim() : merged.ifscCode,
      branchName: merged.branchName ? String(merged.branchName).trim() : merged.branchName,
      upiId: merged.upiId ? String(merged.upiId).toLowerCase().trim() : merged.upiId,
    };

    kyc.set({
      bankDetails: encryptBankDetails(processedBankDetails, dek),
      bankVerificationStatus: "pending",
      bankRejectionReason: null,
      bankVerified: false,
      bankUpdateRequired: false,
      bankEditableUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      bankDetailsFingerprint: null,
    });
    await kyc.save();

    // Bank details live ONLY in the encrypted KYC record. Remove any legacy
    // plaintext copy from the technician profile (never store bank data in clear).
    await TechnicianProfile.updateOne(
      { _id: technicianId },
      {
        $unset: {
          "bankDetails.accountNumber": "",
          "bankDetails.ifscCode": "",
          "bankDetails.accountName": "",
          "bankDetails.upiId": "",
        },
      }
    ).catch((err) => console.error("TechnicianProfile bank plaintext purge error:", err));

    // NOTE: bank verification resets to pending on change; the manual
    // mark-paid flow re-verifies (verified flag + fingerprint) at payout time.

    await writeAuditLog({
      actor: req.user.userId,
      actorRole: req.user.role,
      action: "BANK_DETAILS_UPDATED_BY_ADMIN",
      targetType: "TechnicianKyc",
      targetId: kyc._id,
      after: { technicianId, fields: Object.keys(req.body) },
      metadata: { technicianId },
    });

    const kycObj = await maskKycPii(kyc.toObject(), { fullBank: true });
    kycObj.documents = signKycDocuments(kycObj.documents);

    await emitTechnicianStateChanged({
      technicianId,
      action: "bank_details_updated",
      extra: { bankVerificationStatus: "pending", bankUpdateRequired: false },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: "Bank details updated successfully",
      result: kycObj,
    });
  } catch (error) {
    console.error("adminUpdateTechnicianBankDetails error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Server error", result: {} });
  }
};
