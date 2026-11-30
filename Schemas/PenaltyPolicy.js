import mongoose from "mongoose";

const penaltyPolicySchema = new mongoose.Schema(
  {
    party: {
      type: String,
      enum: ["technician", "customer"],
      required: true,
      index: true,
    },
    event: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    stage: {
      type: String,
      enum: [
        "pre_assignment",
        "assigned",
        "en_route",
        "arrived",
        "in_progress",
        "completed",
        "post_completion",
        "any",
      ],
      default: "any",
    },
    offenceNo: { type: Number, default: 1, min: 1 },
    amountPaise: { type: Number, required: true, min: 0 },
    compensationPaise: { type: Number, default: 0, min: 0 },
    strikeWeight: { type: Number, default: 1, min: 0 },
    active: { type: Boolean, default: true, index: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

penaltyPolicySchema.index({ party: 1, event: 1, stage: 1, offenceNo: 1 }, { unique: true });

export default mongoose.models.PenaltyPolicy ||
  mongoose.model("PenaltyPolicy", penaltyPolicySchema);
