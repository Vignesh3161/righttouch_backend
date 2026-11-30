import mongoose from "mongoose";

const geoPointSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ["Point"],
      default: "Point",
      required: true,
    },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: function (v) {
          return (
            Array.isArray(v) &&
            v.length === 2 &&
            typeof v[0] === "number" &&
            Number.isFinite(v[0]) &&
            typeof v[1] === "number" &&
            Number.isFinite(v[1])
          );
        },

        message: "location.coordinates must be [longitude, latitude]",
      },
    },
  },
  { _id: false }
);

const technicianProfileSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },

    // Profile image (optional, not in User)
    profileImage: {
      type: String,
      trim: true,
    },

    // Geo location for technician matching
    location: {
      type: geoPointSchema,
      default: null,
    },

    // Stable home/base location used as the travel origin for scheduled
    // feasibility checks. Unlike `location` (live GPS), this does not go
    // stale when the technician is offline. `location` remains the runtime
    // fallback when this is absent.
    serviceBaseLocation: {
      type: geoPointSchema,
      default: null,
    },
    serviceBaseLocationSource: {
      type: String,
      enum: ["registration", "admin", "self", "last_known", "backfill", null],
      default: null,
    },
    serviceBaseLocationUpdatedAt: {
      type: Date,
      default: null,
    },
    serviceBaseLocationVerified: {
      type: Boolean,
      default: false,
    },

    /* ==========================
       🛠 WORK DETAILS
    ========================== */
    locality: {
      type: String,
      trim: true, // service area / working locality
    },

    address: {
      type: String,
      trim: true,
    },

    city: {
      type: String,
      trim: true,
    },

    state: {
      type: String,
      trim: true,
    },

    pincode: {
      type: String,
      trim: true,
    },

    experienceYears: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Dynamic technician service radius in kilometers (Admin configurable, default 10 KM)
    serviceRadiusKm: {
      type: Number,
      default: 10,
      min: 1,
      max: 100,
    },

    specialization: {
      type: String,
      trim: true,
    },

    certifications: [
      {
        name: { type: String, trim: true },
        issuer: { type: String, trim: true },
        expiryDate: Date,
      },
    ],

    /* ==========================
       🔧 TECHNICIAN OPERATIONAL DATA
    ========================== */

    skills: [
      {
        serviceId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Service",
          required: true,
        },
        experienceYears: { type: Number, default: 0 },
      },
    ],

    trainingCompleted: {
      type: Boolean,
      default: false,
    },

    workStatus: {
      type: String,
      enum: ["pending", "trained", "approved", "suspended", "deleted"],
      default: "pending",
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    availability: {
      isOnline: {
        type: Boolean,
        default: false,
      },
      offlineReason: {
        type: String,
        default: null,
      },
      offlineAt: {
        type: Date,
        default: null,
      },
    },

    // Scheduled-offer delivery preferences. Instant dispatch continues to
    // require online presence; scheduled offers may be pushed while offline.
    notificationPreferences: {
      scheduledOffersEnabled: { type: Boolean, default: true },
      quietHoursStart: { type: Number, default: 22, min: 0, max: 23 },
      quietHoursEnd: { type: Number, default: 8, min: 0, max: 23 },
      maxActiveScheduledOffers: { type: Number, default: 5, min: 1, max: 50 },
      maxScheduledJobsPerDay: { type: Number, default: 3, min: 1, max: 50 },
    },

    // 📱 FCM push tokens (multi-device). Registered on app login/foreground;
    // invalid tokens are pruned on FCM error responses (device-not-registered).
    fcmTokens: {
      type: [String],
      default: [],
      index: false,
    },

    rating: {
      avg: { type: Number, default: 0 },
      count: { type: Number, default: 0 },
    },

    walletBalance: {
      type: Number,
      default: 0,
      min: 0,
    },

    /* ──────────────────────────────────────────────────────────────
       💰 WALLET MODEL (integer paise) — four explicit balances.
       `walletBalance` above is the legacy rupee mirror of
       availableBalancePaise (maintained by new code + migration).
    ────────────────────────────────────────────────────────────── */
    availableBalancePaise: { type: Number, default: 0, min: 0 },
    // Funds currently reserved/in-transit for active withdrawal requests
    inTransitPaise: { type: Number, default: 0, min: 0 },
    // Retention reserve (held back from instant payout per the payout arch).
    reserveBalancePaise: { type: Number, default: 0, min: 0 },
    // Exposure lien held against open/active complaints (Withdrawable = available - lien).
    lienPaise: { type: Number, default: 0, min: 0 },
    // Outstanding dues recovered from future settlements (penalty / clawback).
    outstandingDuesPaise: { type: Number, default: 0, min: 0 },
    lifetimeEarnedPaise: { type: Number, default: 0, min: 0 },
    lifetimeWithdrawnPaise: { type: Number, default: 0, min: 0 },
    // Rolling-window strike tracking
    strikeCount: { type: Number, default: 0, min: 0 },
    suspensionRecommended: { type: Boolean, default: false },
    // Optimistic-concurrency guard for all wallet debits.
    walletVersion: { type: Number, default: 0, min: 0 },

    // NOTE: RazorpayX contact/fund-account caching was removed with the
    // automated payout integration. Manual payouts use KYC bank details
    // directly (verified + fingerprinted at mark-paid time).

    /* ──────────────────────────────────────────────────────────────
       💸 PAYOUT SETTINGS (legacy per-technician overrides)
       The global payout policy (GlobalSetting / env) is authoritative for
       withdrawal limits and the maintenance floor. minimumMaintenancePaise
       is retained for stored compatibility only; it no longer overrides the
       global floor.
    ────────────────────────────────────────────────────────────── */
    payoutSettings: {
      autoPayoutEnabled: { type: Boolean, default: true },
      autoPayoutThresholdPaise: { type: Number, default: 500000, min: 10000 },
      minimumMaintenancePaise: { type: Number, default: 10000, min: 0 },
      preferredPayoutMode: {
        type: String,
        enum: ["UPI", "IMPS", "NEFT"],
        default: "UPI",
      },
    },

    // 🔒 Payout Freeze Control (Admin/Legal/Fraud hold)
    payoutBlocked: {
      type: Boolean,
      default: false,
      index: true,
    },
    payoutBlockedReason: {
      type: String,
      default: null,
      trim: true,
    },

    // Bank / UPI details required for Razorpay X payout
    bankDetails: {
      accountNumber: { type: String, trim: true, default: null },
      ifscCode: { type: String, trim: true, default: null },
      accountName: { type: String, trim: true, default: null },
      upiId: { type: String, trim: true, default: null }, // alternative to bank
    },

    totalJobsCompleted: {
      type: Number,
      default: 0,
    },

    profileComplete: {
      type: Boolean,
      default: false,
    },

    jobRejectCount: {
      type: Number,
      default: 0,
    },

    // Reliability counters used by dropout/no-show policy.
    dropoutStrikeCount: { type: Number, default: 0, min: 0 },
    lastDropoutAt: { type: Date, default: null },
    customerNoShowReportCount: { type: Number, default: 0, min: 0 },
    customerNoShowConfirmedCount: { type: Number, default: 0, min: 0 },
    reliabilityReviewRequired: { type: Boolean, default: false, index: true },

    // Last time matching calculations were performed (for rate limiting)
    lastMatchingAt: {
      type: Date,
      default: null,
    },

    // 📍 Feed cursor: bumped whenever this technician's job feed changes
    // (broadcast created/revived, job taken, broadcast expired). Lets the
    // socket get_jobs poll answer "nothing changed" with a cheap single-field
    // read instead of the full 3-query + populate fetch.
    lastJobsChangeAt: {
      type: Date,
      default: null,
    },

    // ⏱ Last location ping timestamp (staleness gate — a stale ping means
    // the app is backgrounded/killed, not that the tech is standing still).
    // Set on every ping in handleLocationUpdate, no distance gate.
    locationUpdatedAt: {
      type: Date,
      default: null,
      index: true,
    },

    // 🏙 OPERATIONAL DISTRICT/CITY ASSIGNMENT
    // Registered primary city/district where the technician is allowed to work by default.
    primaryCityId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "OperationalCity",
      default: null,
      index: true,
    },
    primaryDistrictId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "OperationalCity",
      default: null,
      index: true,
    },

    // Additional cities/districts explicitly enabled for this technician by Admin.
    allowedCityIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "OperationalCity",
      },
    ],
    enabledDistrictIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "OperationalCity",
      },
    ],

    // 🏘 CITY ZONES — specific zones Admin allows the technician to work in
    enabledCityZoneIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "CityZone",
      },
    ],

    // 📍 CURRENT PHYSICAL LOCATION RESOLUTION (GPS)
    currentDistrictId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "OperationalCity",
      default: null,
      index: true,
    },
    currentCityZoneId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CityZone",
      default: null,
      index: true,
    },

    // 🏘 CITY ZONE — registered working zone
    cityZoneId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CityZone",
      default: null,
      index: true,
    },

    // ⚠️ Zone mismatch — set to true when a location ping lands outside the
    // technician's registered cityZone polygon. Cleared when back inside.
    zoneMismatch: {
      type: Boolean,
      default: false,
    },

    // Timestamp of when zone mismatch first started (for admin reporting)
    zoneMismatchSince: {
      type: Date,
      default: null,
    },

    // 🔒 Per-technician dispatch mutex (self-expiring, no Redis needed).
    // Set atomically by findOneAndUpdate before schedule-accept conflict
    // checks; expires after a few seconds so a crashed handler can never
    // deadlock the technician.
    dispatchLockUntil: {
      type: Date,
      default: null,
      index: true,
    },

    isRead: { type: Boolean, default: false, index: true },
    readAt: { type: Date, default: null },
    readBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// 2dsphere index for geo queries (nearby technicians)
technicianProfileSchema.index({ location: "2dsphere" });

// Dispatch hot paths: staleness filter + mutex acquisition
technicianProfileSchema.index({ locationUpdatedAt: -1 });

// Auto-payout cron hot path: scan high-balance techs for threshold checks
technicianProfileSchema.index({ availableBalancePaise: 1 });
technicianProfileSchema.index({ isRead: 1, workStatus: 1 });
technicianProfileSchema.index({ allowedCityIds: 1 });
technicianProfileSchema.index({ "availability.isOnline": 1, workStatus: 1, primaryDistrictId: 1 });

// Matching prefilter: skill + online/approved + fresh GPS. Complements the
// 2dsphere index (Mongo picks the more selective predicate per booking).
technicianProfileSchema.index({
  "skills.serviceId": 1,
  workStatus: 1,
  "availability.isOnline": 1,
  locationUpdatedAt: -1,
});

// Financial integrity: keep legacy rupee walletBalance and authoritative availableBalancePaise in sync
technicianProfileSchema.pre("validate", function (next) {
  if (this.availableBalancePaise !== undefined && this.availableBalancePaise !== null) {
    this.availableBalancePaise = Math.max(0, Math.round(Number(this.availableBalancePaise) || 0));
    this.walletBalance = Math.round(this.availableBalancePaise) / 100;
  } else if (this.walletBalance !== undefined && this.walletBalance !== null) {
    this.walletBalance = Math.max(0, Number(this.walletBalance) || 0);
    this.availableBalancePaise = Math.round(this.walletBalance * 100);
  }
  if (this.inTransitPaise !== undefined && this.inTransitPaise !== null) {
    this.inTransitPaise = Math.max(0, Math.round(Number(this.inTransitPaise) || 0));
  }
  if (this.reserveBalancePaise !== undefined && this.reserveBalancePaise !== null) {
    this.reserveBalancePaise = Math.max(0, Math.round(Number(this.reserveBalancePaise) || 0));
  }
  if (this.lienPaise !== undefined && this.lienPaise !== null) {
    this.lienPaise = Math.max(0, Math.round(Number(this.lienPaise) || 0));
  }
  if (this.outstandingDuesPaise !== undefined && this.outstandingDuesPaise !== null) {
    this.outstandingDuesPaise = Math.max(0, Math.round(Number(this.outstandingDuesPaise) || 0));
  }
  next();
});

export default mongoose.models.TechnicianProfile ||
  mongoose.model("TechnicianProfile", technicianProfileSchema);
