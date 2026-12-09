import mongoose from "mongoose";

/**
 * Insert-as-lock for idempotent money operations.
 *
 * A caller claims `key` by inserting a row; the unique index makes exactly one
 * concurrent caller win. Losers wait for the winner's result instead of
 * repeating the side effect. Rows expire after 7 days; by then the operation's
 * own ledger rows carry the idempotency guarantee.
 */
const idempotencyLockSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    scope: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

idempotencyLockSchema.index({ key: 1 }, { unique: true, name: "uniq_idempotency_key" });
idempotencyLockSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600, name: "ttl_idempotency_lock" });

export default mongoose.models.IdempotencyLock ||
  mongoose.model("IdempotencyLock", idempotencyLockSchema);
