import mongoose from "mongoose";

const cartSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    itemType: {
      type: String,
      enum: ["product", "service"],
      required: true,
    },
    itemId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },

    quantity: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    // ⏰ Scheduling (Optional - for service items)
    scheduledAt: {
      type: Date,
      default: null,
    },
    // Local display fields captured at schedule-selection time (business timezone)
    scheduledDate: {
      type: String,
      default: null,
    },
    scheduledTime: {
      type: String,
      default: null,
    },
    timezone: {
      type: String,
      default: null,
    },
    // 📝 Problem Description (Optional)
    faultProblem: {
      type: String,
      trim: true,
      default: null,
    },
    // 💝 Optional per-line tip in integer paise. 100% goes to the technician
    // and is excluded from the commission base. Default 0.
    tipAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
      max: 10_000_000, // ₹1,00,000 per line
      validate: {
        validator: (value) => Number.isInteger(value),
        message: "tipAmountPaise must be an integer number of paise",
      },
    },
  },
  { timestamps: true }
);

// Ensure unique cart item per user per item
cartSchema.index({ customerId: 1, itemType: 1, itemId: 1 }, { unique: true });

export default mongoose.models.Cart || mongoose.model("Cart", cartSchema);