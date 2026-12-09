import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ["Customer", "Technician", "Owner", "Admin", "Finance_Approver", "finance_approver"],
      required: true,
      index: true,
    },

    // Optional email (unique if present)
    email: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
      // Allow standard email OR anonymized 'deleted_' email
      validate: {
        validator: function (v) {
          return /^\S+@\S+\.\S+$/.test(v) || v.startsWith("deleted_");
        },
        message: "Invalid email",
      },
    },

    fname: {
      type: String,
      trim: true,
    },

    lname: {
      type: String,
      trim: true,
    },

    gender: {
      type: String,
      enum: ["Male", "Female", "Other"],
    },

    mobileNumber: {
      type: String,
      unique: true,
      required: true,
      // Allow 10 digits OR anonymized 'deleted_' number
      validate: {
        validator: function (v) {
          return /^[0-9]{10}$/.test(v) || v.startsWith("deleted_");
        },
        message: "Invalid mobile number",
      },
    },

    password: {
      type: String,
      required: false, // OTP-only flow
      select: false,
    },

    status: {
      type: String,
      enum: ["Active", "Inactive", "Blocked", "Deleted"],
      default: "Active",
    },

    profileComplete: {
      type: Boolean,
      default: false,
    },

    lastLoginAt: Date,
    // PW2: Owner/Admin password lockout state.
    failedPasswordAttempts: { type: Number, default: 0, select: false },
    passwordLockedUntil: { type: Date, default: null, select: false },

    // H4: token-generation counter. Every issued JWT embeds this value; Auth
    // and socketAuth reject tokens whose version no longer matches. Bumped on
    // password change, role change, and explicit revocation. Missing on legacy
    // documents ⇒ treated as 0 (compatible: tokens issued before this field
    // existed also carry no version ⇒ 0).
    tokenVersion: {
      type: Number,
      default: 0,
    },

    // 📱 FCM push tokens (multi-device). Registered on app login/foreground;
    // invalid tokens are pruned on FCM error responses (device-not-registered).
    fcmTokens: {
      type: [String],
      default: [],
    },

    // Terms and Conditions
    termsAndServices: {
      type: Boolean,
      default: false,
    },
    privacyPolicy: {
      type: Boolean,
      default: false,
    },

    termsAndServicesAt: {
      type: Date,
      default: null,
    },
    customerDuesPaise: { type: Number, default: 0, min: 0 },
    strikeCount: { type: Number, default: 0, min: 0 },
    bookingBlocked: { type: Boolean, default: false },
    bookingBlockedReason: { type: String, default: null },

    privacyPolicyAt: {
      type: Date,
      default: null,
    },

    // Owner-assigned operational districts & screen/action permissions for Admin accounts.
    // Owner accounts ignore these fields and retain unrestricted global access.
    assignedDistricts: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "OperationalCity",
      },
    ],

    adminPermissions: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

userSchema.index({ role: 1, assignedDistricts: 1 });

export default mongoose.models.User ||
  mongoose.model("User", userSchema);
