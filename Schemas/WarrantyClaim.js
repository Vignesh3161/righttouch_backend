import mongoose from "mongoose";

const { Schema } = mongoose;

// Dedicated Warranty Claim collection — decoupled from Complaints & the 72h refund/freeze window.
const warrantyClaimSchema = new Schema(
  {
    claimCode: { type: String, required: true, unique: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    districtId: { type: Schema.Types.ObjectId, ref: "OperationalCity", default: null, index: true },
    sourceType: {
      type: String,
      enum: ["service_booking", "product_booking"],
      required: true,
    },
    sourceId: { type: Schema.Types.ObjectId, required: true, index: true },
    serviceId: { type: Schema.Types.ObjectId, ref: "Service", default: null },
    productId: { type: Schema.Types.ObjectId, ref: "Product", default: null },
    itemTitle: { type: String, required: true },
    warrantyPeriodLabel: { type: String, required: true },
    warrantyStartAt: { type: Date, required: true },
    warrantyExpiresAt: { type: Date, required: true, index: true },
    issueTitle: { type: String, required: true, trim: true, maxlength: 140 },
    issueDescription: { type: String, required: true, trim: true, maxlength: 2000 },
    evidenceImages: { type: [String], default: [] },
    status: {
      type: String,
      enum: ["submitted", "under_review", "approved", "visit_scheduled", "resolved", "rejected"],
      default: "submitted",
      index: true,
    },
    assignedTechnicianId: { type: Schema.Types.ObjectId, ref: "TechnicianProfile", default: null },
    visitScheduledAt: { type: Date, default: null },
    adminNotes: { type: String, default: "", maxlength: 2000 },
    resolutionNotes: { type: String, default: "", maxlength: 2000 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.models.WarrantyClaim || mongoose.model("WarrantyClaim", warrantyClaimSchema);
