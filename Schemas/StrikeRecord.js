import mongoose from "mongoose";

const strikeRecordSchema = new mongoose.Schema(
  {
    partyType: {
      type: String,
      enum: ["customer", "technician"],
      required: true,
      index: true,
    },
    partyId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    reportId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Report",
      default: null,
      index: true,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    reason: { type: String, required: true, trim: true },
    weight: { type: Number, default: 1, min: 1 },
    expiresAt: { type: Date, required: true, index: true },
    active: { type: Boolean, default: true },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

strikeRecordSchema.index({ partyType: 1, partyId: 1, active: 1, expiresAt: 1 });
strikeRecordSchema.index({ reportId: 1, partyType: 1 }, { unique: true, sparse: true });

export default mongoose.models.StrikeRecord ||
  mongoose.model("StrikeRecord", strikeRecordSchema);
