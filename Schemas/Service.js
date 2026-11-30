import mongoose from "mongoose";

const serviceSchema = new mongoose.Schema(
  {
    // ================= BASIC =================
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },

    serviceName: {
      type: String,
      required: true,
      trim: true,
    },

    description: {
      type: String,
      required: true,
    },

    
    // ================= SERVICE TYPE =================
    serviceType: {
      type: String,
      enum: ["Repair", "Installation", "Maintenance", "Inspection"],
      required: true,
    },

    pricingType: {
      type: String,
      enum: ["fixed", "after_inspection", "per_unit"],
      default: "fixed",
    },

    // ================= PRICING =================
    serviceCost: {
      type: Number,
      required: true,
    },

    minimumVisitCharge: {
      type: Number,
      default: 0,
    },

    serviceDiscountPercentage: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    discountAmount: {
      type: Number,
      default: 0,
    },

    discountedPrice: {
      type: Number,
      default: 0,
    },

    // Authoritative customer selling price in integer paise after catalog discount.
    // Recomputed on every save / update hook so callers never rely on float/stale discountedPrice.
    sellingPricePaise: {
      type: Number,
      min: 0,
      default: null,
    },

    // ================= TAX =================
    // @deprecated Legacy per-service field superseded by Owner global inclusive
    // setting `pricing.gstPercentage` in Utils/gstConfig.js. Kept for schema compat.
    gstPercentage: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    // ================= COMMISSION =================
    commissionPercentage: {
      type: Number,
      default: 0,
      max: 50,
    },

    commissionAmount: {
      type: Number,
      default: 0,
    },

    technicianAmount: {
      type: Number,
      default: 0,
    },

    // ================= CONTENT FOR FRONTEND =================
    whatIncluded: {
      type: [String],
      default: [],
    },

    whatNotIncluded: {
      type: [String],
      default: [],
    },

    serviceImages: {
      type: [String],
      default: [],
    },

    serviceHighlights: {
      type: [String], // "30-day warranty", "Verified technician"
      default: [],
    },

    serviceWarranty: {
      type: String, // "30 days"
    },

    frequentlyAskedQuestions: {
      type: [String], // Array of Q&A strings or logic if needed, simple strings for now
      default: [],
    },

    supportedBrands: {
      type: [String],
      default: [],
    },

    // ================= TECHNICAL & OPERATIONAL DETAILS =================
    rectifyMethod: {
      type: [String],
      default: [],
    },

    faultReasons: {
      type: [String],
      default: [],
    },

    toolsEquipments: {
      type: [String],
      default: [],
    },

    serviceChecklist: {
      type: [String],
      default: [],
    },

    requiresSpareParts: {
      type: Boolean,
      default: false,
    },

    // ================= TIME & VISIT =================
    duration: {
      type: String, // "60–90 mins"
    },

    // Numeric duration used by scheduling, slot availability, and travel
    // feasibility checks. `duration` remains the customer-facing label.
    durationMinutes: {
      type: Number,
      default: 60,
      min: 15,
      max: 480,
    },

    siteVisitRequired: {
      type: Boolean,
      default: false,
    },

    // ================= RATING SUMMARY =================
    ratingSummary: {
      averageRating: {
        type: Number,
        default: 0,
      },
      totalRatings: {
        type: Number,
        default: 0,
      },
    },

    // ================= FLAGS =================
    isPopular: {
      type: Boolean,
      default: false,
    },

    isRecommended: {
      type: Boolean,
      default: false,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    // Soft-delete marker. Customer listings filter on isActive; keeping the
    // document preserves historical bookings and audit references.
    deletedAt: {
      type: Date,
      default: null,
      index: true,
    },

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    /**
     * 🎯 ZONE RESTRICTED — when true, the service is ONLY visible and bookable
     * in zones where an active ZoneServiceMapping exists for it (per city zone).
     * When false, the service is available everywhere (no restriction).
     * Admin toggles this per service.
     */
    zoneRestricted: {
      type: Boolean,
      default: false,
    },

    /**
     * 🎯 SERVICE COVERAGE POLYGON (GeoJSON Polygon/MultiPolygon).
     * When set by the admin, this service can ONLY be booked from locations
     * inside the polygon, and ONLY technicians inside the polygon are matched
     * for its jobs. Absent/null → service available everywhere (backward
     * compatible until polygons are seeded).
     */
    coveragePolygon: {
      type: {
        type: String,
        enum: ["Polygon", "MultiPolygon"],
      },
      // Mixed so MultiPolygon coverage survives (see CityZone fix).
      coordinates: {
        type: mongoose.Schema.Types.Mixed,
      },
    },
  },
  {
    timestamps: true,
  }
);

serviceSchema.index({ coveragePolygon: "2dsphere" });

const computeServiceDerivedPricing = ({
  serviceCost = 0,
  serviceDiscountPercentage = 0,
  commissionPercentage = 0,
}) => {
  const costPaise = Math.max(0, Math.round((Number(serviceCost) || 0) * 100));
  const rawDisc = Number(serviceDiscountPercentage);
  const clampedDiscPct = Number.isFinite(rawDisc) ? Math.min(100, Math.max(0, rawDisc)) : 0;
  const sellingPricePaise = Math.max(0, Math.round(costPaise * (1 - clampedDiscPct / 100)));
  const discountAmountPaise = Math.max(0, costPaise - sellingPricePaise);

  const rawComm = Number(commissionPercentage);
  const clampedCommPct = Number.isFinite(rawComm) ? Math.min(100, Math.max(0, rawComm)) : 0;
  const commissionAmountPaise = Math.round((sellingPricePaise * clampedCommPct) / 100);
  const technicianAmountPaise = Math.max(0, sellingPricePaise - commissionAmountPaise);

  return {
    serviceDiscountPercentage: clampedDiscPct,
    sellingPricePaise,
    discountAmount: discountAmountPaise / 100,
    discountedPrice: sellingPricePaise / 100,
    commissionAmount: commissionAmountPaise / 100,
    technicianAmount: technicianAmountPaise / 100,
  };
};

// ================= AUTO CALCULATIONS =================
serviceSchema.pre("save", function (next) {
  const derived = computeServiceDerivedPricing({
    serviceCost: this.serviceCost,
    serviceDiscountPercentage: this.serviceDiscountPercentage,
    commissionPercentage: this.commissionPercentage,
  });

  this.serviceDiscountPercentage = derived.serviceDiscountPercentage;
  this.sellingPricePaise = derived.sellingPricePaise;
  this.discountAmount = derived.discountAmount;
  this.discountedPrice = derived.discountedPrice;
  this.commissionAmount = derived.commissionAmount;
  this.technicianAmount = derived.technicianAmount;

  next();
});

async function recomputePricingOnQueryUpdate(next) {
  const update = this.getUpdate() || {};
  const setObj = update.$set || {};
  const touchesPricing =
    update.serviceCost !== undefined ||
    update.serviceDiscountPercentage !== undefined ||
    update.commissionPercentage !== undefined ||
    setObj.serviceCost !== undefined ||
    setObj.serviceDiscountPercentage !== undefined ||
    setObj.commissionPercentage !== undefined;

  if (!touchesPricing) return next();

  const incomingCost = setObj.serviceCost !== undefined ? setObj.serviceCost : update.serviceCost;
  const incomingDisc =
    setObj.serviceDiscountPercentage !== undefined
      ? setObj.serviceDiscountPercentage
      : update.serviceDiscountPercentage;
  const incomingComm =
    setObj.commissionPercentage !== undefined
      ? setObj.commissionPercentage
      : update.commissionPercentage;

  let existing = null;
  if (incomingCost === undefined || incomingDisc === undefined || incomingComm === undefined) {
    existing = await this.model
      .findOne(this.getQuery())
      .select("serviceCost serviceDiscountPercentage commissionPercentage")
      .lean();
  }

  const derived = computeServiceDerivedPricing({
    serviceCost: incomingCost !== undefined ? incomingCost : existing?.serviceCost,
    serviceDiscountPercentage:
      incomingDisc !== undefined ? incomingDisc : existing?.serviceDiscountPercentage,
    commissionPercentage:
      incomingComm !== undefined ? incomingComm : existing?.commissionPercentage,
  });

  if (!update.$set) update.$set = {};
  for (const field of [
    "serviceDiscountPercentage",
    "sellingPricePaise",
    "discountAmount",
    "discountedPrice",
    "commissionAmount",
    "technicianAmount",
  ]) {
    if (update[field] !== undefined) delete update[field];
    update.$set[field] = derived[field];
  }

  this.setUpdate(update);
  next();
}

serviceSchema.pre("findOneAndUpdate", recomputePricingOnQueryUpdate);
serviceSchema.pre("updateOne", recomputePricingOnQueryUpdate);

export default mongoose.models.Service || mongoose.model("Service", serviceSchema);
