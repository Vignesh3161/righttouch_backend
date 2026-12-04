import mongoose from "mongoose";

/**
 * 💸 CANCELLATION POLICY — owner-governed fee rules per booking type.
 *
 * Drafts are editable. Publishing creates an immutable version snapshot that
 * new bookings reference; bookings keep their own policy snapshot so a later
 * policy change never reprices a cancellation retrospectively.
 */
const cancellationRulesSchema = new mongoose.Schema(
  {
    // Free cancellation if the assigned technician is running late.
    technicianLateFreeMinutes: { type: Number, default: 20, min: 0, max: 1440 },
    // Instant: accepted but not travelling (policy default is ₹0).
    acceptedFeePaise: { type: Number, default: 0, min: 0 },
    // Customer cancels while the technician is on the way.
    travellingFeePaise: { type: Number, default: 5000, min: 0 },
    // Customer cancels after the technician has arrived.
    arrivedFeePaise: { type: Number, default: 12000, min: 0 },
    // Scheduled: free until this many minutes before the slot.
    freeBeforeMinutes: { type: Number, default: 180, min: 0, max: 10080 },
    // Scheduled: reduced-fee window starts this many minutes before the slot.
    midWindowFromMinutes: { type: Number, default: 120, min: 0, max: 10080 },
    midWindowFeePaise: { type: Number, default: 5000, min: 0 },
    lateWindowFeePaise: { type: Number, default: 10000, min: 0 },
  },
  { _id: false }
);

const cancellationPolicySchema = new mongoose.Schema(
  {
    bookingType: {
      type: String,
      enum: ["instant", "schedule"],
      required: true,
    },
    version: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      enum: ["draft", "published", "archived"],
      default: "draft",
      index: true,
    },
    rules: { type: cancellationRulesSchema, required: true },
    // One active draft + one published version per booking type. Archived
    // versions keep a null lock key so history is unlimited.
    lockKey: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    archivedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

cancellationPolicySchema.index({ bookingType: 1, version: 1 }, { unique: true });
cancellationPolicySchema.index(
  { lockKey: 1 },
  { unique: true, partialFilterExpression: { lockKey: { $type: "string" } } }
);

export default mongoose.models.CancellationPolicy ||
  mongoose.model("CancellationPolicy", cancellationPolicySchema);
