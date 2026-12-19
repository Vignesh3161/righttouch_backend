import mongoose from "mongoose";

const productSchema = new mongoose.Schema({
  categoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Category",
    // required: true,
  },

  productName: {
    type: String,
    required: true,
    trim: true,
  },

  productType: {
    type: String,
    required: true,
    trim: true,
  },


  description: {
    type: String,
    required: true,
  },

  pricingModel: {
    type: String,
    enum: ["fixed", "starting_from", "after_inspection"],
    default: "after_inspection",
  },

  estimatedPriceFrom: Number,
  estimatedPriceTo: Number,

  // GST percentage applied on top of the product price (default 0)
  productGst: {
    type: Number,
    default: 0,
    min: 0,
    max: 100,
  },

  // Quotation support — products can be bought directly or require a project quote.
  quoteRequired: {
    type: Boolean,
    default: false,
  },

  // E-Commerce direct shopping vs separate Project Quote flow (Item 11)
  purchaseMode: {
    type: String,
    enum: ["direct_buy", "project_quote"],
    default: "project_quote",
  },
  mrpPaise: { type: Number, min: 0, default: 0 },
  sellingPricePaise: { type: Number, min: 0, default: 0 },
  stockCount: { type: Number, min: 0, default: 0 },
  deliveryDays: { type: Number, min: 1, max: 30, default: 5 },
  codAvailable: { type: Boolean, default: true },
  advancePercent: { type: Number, min: 1, max: 100, default: 10 },

  // Prefer paise for new estimate fields (kept separate from legacy rupee
  // estimatedPriceFrom/To to avoid float drift; convert at the boundary).
  estimatedPriceFromPaise: { type: Number, min: 0 },
  estimatedPriceToPaise: { type: Number, min: 0 },

  siteInspectionRequired: {
    type: Boolean,
    default: true,
  },

  installationDuration: String,

  usageType: {
    type: String,
    enum: ["Residential", "Commercial", "Industrial"],
  },

  whatIncluded: {
    type: [String],
    default: [],
  },

  whatNotIncluded: {
    type: [String],
    default: [],
  },

  productImages: {
    type: [String],
    default: [], // ✅ important for create-first workflow
  },

  brochurePdf: String,

  technicalSpecifications: {
    type: Map,
    of: String,
  },

  warrantyPeriod: String,


  amcAvailable: {
    type: Boolean,
    default: false,
  },

  amcPricePerYear: Number,

  complianceCertificates: {
    type: [String],
    default: [],
  },

  faqs: [
    {
      question: {
        type: String,
        trim: true,
      },
      answer: {
        type: String,
        trim: true,
      },
    },
  ],

  isActive: {
    type: Boolean,
    default: true,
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

  createdAt: {
    type: Date,
    default: Date.now,
  },
});

// ── Indexes (architecture §21) ──
productSchema.index({ categoryId: 1, isActive: 1 });
productSchema.index({ isActive: 1 });
productSchema.index({ productName: 1 });
// Text index powers DB-level search across name/description/features (§4/§21).
productSchema.index({
  productName: "text",
  description: "text",
  whatIncluded: "text",
  complianceCertificates: "text",
});

export default mongoose.models.Product || mongoose.model("Product", productSchema);
