import mongoose from "mongoose";

const paymentEventSchema = new mongoose.Schema(
  {
    provider: String,
    eventId: { type: String, unique: true },
    bookingId: mongoose.Schema.Types.ObjectId,
    paymentId: mongoose.Schema.Types.ObjectId,
    eventType: String,
    payload: Object,
    // Set only after the event's state change committed. A row without it
    // is a failed/in-flight attempt and must be re-processed on retry.
    appliedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true }
);

export default mongoose.models.PaymentEvent || mongoose.model("PaymentEvent", paymentEventSchema);
