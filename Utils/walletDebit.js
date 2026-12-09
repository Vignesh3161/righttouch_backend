import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import IdempotencyLock from "../Schemas/IdempotencyLock.js";

const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 🔐 ATOMIC WALLET DEBIT
 * Single source of truth for subtracting money from a technician wallet.
 *
 * H11: the old implementation read balances once (`before`) and computed
 * every cascade step from that STALE snapshot — two concurrent debits both
 * observed full balances and both subtracted, double-spending the same funds
 * (and under-counting dues). This version claims each bucket with a
 * CONDITIONAL atomic update, so concurrent callers serialize on the document:
 *   - fast path: take the full need iff the bucket currently holds it;
 *   - slow path: re-read, then take min(actual, need) iff still present.
 * A lost race yields 0 for that bucket and the remainder cascades onward, so
 * the SUM taken across buckets is always exact and dues absorb only the true
 * shortfall. WalletTransaction rows are written solely for amounts actually
 * claimed (same idempotency keys as before).
 *
 * Guarantees:
 *  - balances NEVER go negative (conditional + clamped updates);
 *  - `walletVersion` bumped on every write;
 *  - cascade order: reserveBalancePaise → availableBalancePaise →
 *    outstandingDuesPaise.
 */
const clampedSubtract = (field, amount) => ({
  $set: {
    // H11: $ifNull guards legacy documents missing the bucket — without it a
    // missing field would collapse to 0 instead of being decremented.
    [field]: { $max: [{ $subtract: [{ $ifNull: [`$${field}`, 0] }, amount] }, 0] },
    walletVersion: { $add: [{ $ifNull: ["$walletVersion", 0] }, 1] },
  },
});

// Atomically claim up to `need` paise from one balance bucket. Returns the
// amount actually claimed (0 when the bucket is empty or a racer won it).
const claimBucket = async (technicianId, field, need, opts) => {
  const want = Math.max(Math.round(need || 0), 0);
  if (want <= 0) return 0;
  const fast = await TechnicianProfile.updateOne(
    { _id: technicianId, [field]: { $gte: want } },
    [clampedSubtract(field, want)],
    { ...opts, updatePipeline: true }
  );
  if (fast.modifiedCount > 0) return want;
  const current = await TechnicianProfile.findById(technicianId).select(field).lean();
  const actual = Math.max(Math.round(current?.[field]) || 0, 0);
  const take = Math.min(actual, want);
  if (take <= 0) return 0;
  const slow = await TechnicianProfile.updateOne(
    { _id: technicianId, [field]: { $gte: take } },
    [clampedSubtract(field, take)],
    { ...opts, updatePipeline: true }
  );
  return slow.modifiedCount > 0 ? take : 0;
};

const resolveDebitEntryType = (source, explicitEntryType) => {
  if (explicitEntryType) return explicitEntryType;
  if (source === "penalty") return "PENALTY";
  if (source === "refund") return "REFUND";
  if (source === "withdraw") return "PAYOUT_HOLD";
  return "ADMIN_ADJUSTMENT";
};

export const atomicWalletDebit = async ({
  technicianId,
  amountPaise,
  reason = "debit",
  idempotencyKey,
  source = "refund",
  bookingId = null,
  session = null,
  allowDues = true,
  entryType = null,
  grossAmountPaise = null,
  gstAmountPaise = 0,
  referenceId = null,
  penaltyDeductionId = null,
  reasonNote = null,
  createdBy = null,
}) => {
  const total = Math.max(Math.round(amountPaise || 0), 0);
  if (total === 0) return { reserve: 0, available: 0, dues: 0, transactionIds: [] };
  const opts = session ? { session } : {};

  // Idempotency MUST be checked before any balance mutation. The old flow
  // debited the wallet first and only then discovered an existing ledger row
  // from a retried request — permanently double-debiting the technician.
  // Return the already-applied split (and original transaction ids) instead.
  const idempotencyKeys = idempotencyKey
    ? ["reserve", "available", "dues"].map((step) => `${idempotencyKey}:${step}`)
    : [];

  const findApplied = async () => {
    const existing = await WalletTransaction.find({
      technicianId,
      idempotencyKey: { $in: idempotencyKeys },
    })
      .select("_id amountPaise idempotencyKey")
      .session(session || null)
      .lean();
    if (existing.length === 0) return null;
    const byStep = new Map(existing.map((row) => [row.idempotencyKey, row]));
    const sum = (step) => Math.max(0, Math.round(byStep.get(`${idempotencyKey}:${step}`)?.amountPaise || 0));
    const current = await TechnicianProfile.findById(technicianId)
      .select("availableBalancePaise outstandingDuesPaise")
      .session(session || null)
      .lean();
    return {
      reserve: sum("reserve"),
      available: sum("available"),
      dues: sum("dues"),
      netBalancePaise:
        (Math.round(current?.availableBalancePaise) || 0) -
        (Math.round(current?.outstandingDuesPaise) || 0),
      transactionIds: existing.map((row) => row._id),
      alreadyApplied: true,
    };
  };

  let lockKey = null;
  if (idempotencyKeys.length > 0) {
    const applied = await findApplied();
    if (applied) return applied;

    // W1: checking the ledger and then debiting is a race: N concurrent
    // retries all see "no rows" and all debit. Claim the key first with a
    // unique insert; only the winner mutates balances. Losers wait for the
    // winner's ledger rows and return them as already applied.
    lockKey = `wallet-debit:${technicianId}:${idempotencyKey}`;
    try {
      await IdempotencyLock.create([{ key: lockKey, scope: "wallet-debit" }], opts);
    } catch (e) {
      if (e?.code !== 11000) throw e;
      const deadline = Date.now() + LOCK_WAIT_MS;
      while (Date.now() < deadline) {
        const done = await findApplied();
        if (done) return done;
        await sleep(LOCK_POLL_MS);
      }
      const err = new Error("Wallet debit with this idempotency key is already in progress");
      err.statusCode = 409;
      err.code = "IDEMPOTENCY_IN_PROGRESS";
      throw err;
    }
  }

  try {
    return await applyDebit();
  } catch (e) {
    // Release the claim so a genuine retry can run. Inside a caller's
    // transaction the abort already discards it.
    if (lockKey && !session) await IdempotencyLock.deleteOne({ key: lockKey }).catch(() => {});
    throw e;
  }

  async function applyDebit() {
  const profileExists = await TechnicianProfile.findById(technicianId)
    .select("_id")
    .session(session || null)
    .lean();
  if (!profileExists) return { reserve: 0, available: 0, dues: 0, transactionIds: [] };

  let remaining = total;
  const reserveTaken = await claimBucket(technicianId, "reserveBalancePaise", remaining, opts);
  remaining -= reserveTaken;

  let availableTaken = 0;
  if (remaining > 0) {
    availableTaken = await claimBucket(technicianId, "availableBalancePaise", remaining, opts);
    remaining -= availableTaken;
  }

  let duesTaken = 0;
  if (remaining > 0 && allowDues) {
    duesTaken = remaining;
    await TechnicianProfile.updateOne(
      { _id: technicianId },
      { $inc: { outstandingDuesPaise: duesTaken, walletVersion: 1 } },
      opts
    );
    remaining = 0;
  }

  const postTech = await TechnicianProfile.findById(technicianId)
    .select("availableBalancePaise outstandingDuesPaise")
    .session(session || null)
    .lean();
  const finalNetBalancePaise =
    (Math.round(postTech?.availableBalancePaise) || 0) -
    (Math.round(postTech?.outstandingDuesPaise) || 0);

  const resolvedEntryType = resolveDebitEntryType(source, entryType);
  const resolvedNote = reasonNote || reason;
  const resolvedActor = createdBy || { actorType: "SYSTEM", actorId: null, label: "SYSTEM" };
  const resolvedRef = referenceId || (bookingId ? String(bookingId) : null);

  const baseLedgerFields = {
    direction: "DEBIT",
    entryType: resolvedEntryType,
    grossAmountPaise: grossAmountPaise != null ? Math.max(Math.round(grossAmountPaise), 0) : total,
    commissionAmountPaise: 0,
    gstAmountPaise: Math.max(Math.round(gstAmountPaise || 0), 0),
    referenceId: resolvedRef,
    penaltyDeductionId: penaltyDeductionId || null,
    reasonNote: resolvedNote,
    createdBy: resolvedActor,
  };

  const rows = [];
  if (reserveTaken > 0) {
    rows.push({
      ...baseLedgerFields,
      technicianId,
      bookingId,
      amountPaise: reserveTaken,
      netAmountPaise: -reserveTaken,
      balanceAfterPaise: finalNetBalancePaise + availableTaken + duesTaken,
      type: "debit",
      source,
      idempotencyKey: `${idempotencyKey}:reserve`,
      note: `${reason} (reserve)`,
    });
  }
  if (availableTaken > 0) {
    rows.push({
      ...baseLedgerFields,
      technicianId,
      bookingId,
      amountPaise: availableTaken,
      netAmountPaise: -availableTaken,
      balanceAfterPaise: finalNetBalancePaise + duesTaken,
      type: "debit",
      source,
      idempotencyKey: `${idempotencyKey}:available`,
      note: `${reason} (available)`,
    });
  }
  if (duesTaken > 0) {
    rows.push({
      ...baseLedgerFields,
      technicianId,
      bookingId,
      amountPaise: duesTaken,
      netAmountPaise: -duesTaken,
      balanceAfterPaise: finalNetBalancePaise,
      type: "debit",
      source,
      idempotencyKey: `${idempotencyKey}:dues`,
      note: `${reason} (dues)`,
    });
  }

  const transactionIds = [];
  for (const r of rows) {
    try {
      const created = await WalletTransaction.create([{ ...r, amount: null }], opts);
      const doc = Array.isArray(created) ? created[0] : created;
      if (doc?._id) transactionIds.push(doc._id);
    } catch (e) {
      if (e?.code !== 11000) throw e; // idempotent — duplicate key => already recorded
    }
  }

  return {
    reserve: reserveTaken,
    available: availableTaken,
    dues: duesTaken,
    netBalancePaise: finalNetBalancePaise,
    transactionIds,
  };
  }
};

/**
 * Clamp-only decrement of availableBalancePaise (used by payout reserve-debit
 * so the available balance can never drop below 0 even if a concurrent credit
 * is in flight). H11: returns the amount ACTUALLY debited (conditional claim),
 * never a stale-read estimate.
 */
export const safeDebitAvailable = async ({ technicianId, amountPaise, session = null }) => {
  const amt = Math.max(Math.round(amountPaise || 0), 0);
  if (amt === 0) return 0;
  const opts = session ? { session } : {};
  return claimBucket(technicianId, "availableBalancePaise", amt, opts);
};
