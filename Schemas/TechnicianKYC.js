import mongoose from "mongoose";

const technicianKycSchema = new mongoose.Schema(
  {
    technicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      required: true,
      unique: true,
      index: true,
    },

    /* ==========================
       📋 KYC DOCUMENTS (ENCRYPTED AT REST)
       Sensitive identity fields are AES-256-GCM encrypted at rest
       (envelope encryption via Utils/kycFieldCrypto.js). They hold either
       legacy plaintext strings (pre-encryption records) or ciphertext
       objects { ciphertext, iv, authTag }. All code MUST go through
       decryptIdentityFields/decryptBankDetails to read them.
    ========================== */
    aadhaarNumber: {
      type: mongoose.Schema.Types.Mixed,
      sparse: true,
      index: true,
    },

    panNumber: {
      type: mongoose.Schema.Types.Mixed,
      sparse: true,
      index: true,
    },

    drivingLicenseNumber: {
      type: mongoose.Schema.Types.Mixed,
      sparse: true,
      index: true,
    },

    documents: {
      aadhaarUrl: [String],
      panUrl: [String],
      dlUrl: [String],
    },

    kycVerified: {
      type: Boolean,
      default: false,
    },

    verificationStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      index: true,
    },

    rejectionReason: {
      type: String,
      trim: true,
    },

    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User", // admin
    },

    verifiedAt: {
      type: Date,
    },

 
    /* ==========================
       🧾 GST REGISTRATION
       Required for the v4 exclusive-GST payout model. GSTIN is a public
       business identifier (not encrypted). Verification is a separate
       admin decision so payouts can be gated on a valid GSTIN.
    ========================== */
    gstin: {
      type: String,
      trim: true,
      uppercase: true,
      sparse: true,
      index: true,
    },

    gstinLegalName: {
      type: String,
      trim: true,
      default: null,
    },

    gstinAddress: {
      type: String,
      trim: true,
      default: null,
    },

    gstinVerified: {
      type: Boolean,
      default: false,
    },

    gstinVerificationStatus: {
      type: String,
      enum: ["not_submitted", "pending", "approved", "rejected"],
      default: "not_submitted",
      index: true,
    },

    gstinRejectionReason: {
      type: String,
      trim: true,
      default: null,
    },

    gstinVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    gstinVerifiedAt: {
      type: Date,
      default: null,
    },
    /* ==========================
       💳 BANK & SALARY PAYOUT DETAILS
       accountHolderName / accountNumber / ifscCode / upiId are encrypted
       at rest (same scheme as identity fields). bankName and branchName
       are NOT sensitive — kept as plaintext strings.
    ========================== */
    bankDetails: {
      accountHolderName: {
        type: mongoose.Schema.Types.Mixed,
      },

      bankName: {
        type: String,
        trim: true,
      },

      accountNumber: {
        type: mongoose.Schema.Types.Mixed,
        sparse: true,
      },

      // SHA-256 of accountNumber — deterministic, used for dedup lookups
      // ONLY. Never decryptable, never returned in responses.
      accountNumberHash: {
        type: String,
        trim: true,
        sparse: true,
        index: true,
      },

      ifscCode: {
        type: mongoose.Schema.Types.Mixed,
      },

      branchName: {
        type: String,
        trim: true,
      },

      upiId: {
        type: mongoose.Schema.Types.Mixed,
      },
    },

    bankVerified: {
      type: Boolean,
      default: false,
    },

    // Fingerprint (SHA-256) of the exact bank details that were verified.
    // Recomputed before every payout — if the current details no longer
    // match, verification is invalid and the payout is blocked.
    bankDetailsFingerprint: {
      type: String,
      trim: true,
      default: null,
    },

    bankUpdateRequired: {
      type: Boolean,
      default: false,
    },

    bankVerificationStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },

    bankRejectionReason: {
      type: String,
      trim: true,
    },

    bankVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User", // admin
    },

    bankVerifiedAt: {
      type: Date,
    },

    bankEditableUntil: {
      type: Date, // After verification, this is set to null
    },

    // P17 #10: change request for already-verified bank details. The current
    // verified account keeps receiving payouts until an admin approves this.
    // Sensitive fields are encrypted with the same per-document DEK.
    pendingBankChange: {
      details: { type: mongoose.Schema.Types.Mixed, default: null },
      previousDetails: { type: mongoose.Schema.Types.Mixed, default: null },
      status: { type: String, enum: ["none", "pending", "approved", "rejected"], default: "none", index: true },
      requestedAt: { type: Date, default: null },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      rejectionReason: { type: String, trim: true, default: null },
    },

    /* ==========================
       🔐 ENVELOPE ENCRYPTION
       Per-document Data Encryption Key, itself encrypted by the KMS master
       key (Utils/kmsClient.js). Presence of this field marks the document
       as encrypted; records without it are legacy plaintext and are read
       transparently.
    ========================== */
    encryptedDek: {
      type: String,
      trim: true,
      default: null,
    },
  },
  { timestamps: true }
);

export default mongoose.models.TechnicianKyc || mongoose.model("TechnicianKyc", technicianKycSchema);
