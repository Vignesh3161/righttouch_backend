import mongoose from "mongoose";
import { normalizeBookingStatus } from "../Utils/bookingStatus.js";

const geoPointSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ["Point"],
      required: true,
    },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: function (v) {
          return (
            Array.isArray(v) &&
            v.length === 2 &&
            typeof v[0] === "number" &&
            Number.isFinite(v[0]) &&
            typeof v[1] === "number" &&
            Number.isFinite(v[1])
          );
        },

        message: "location.coordinates must be [longitude, latitude]",
      },
    },
  },
  { _id: false }
);

const serviceBookingSchema = new mongoose.Schema(
  {

    // 👤 CUSTOMER PROFILE
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    // 🛠 SERVICE
    serviceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Service",
      required: true,
      index: true,
    },

    // 👨‍🔧 TECHNICIAN (assigned after accept)
    technicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      default: null,
    },

    // 👨‍🔧 TECHNICIAN SNAPSHOT (preserved after deletion)
    technicianSnapshot: {
      name: {
        type: String,
        default: null,
      },
      mobile: {
        type: String,
        default: null,
      },
      deleted: {
        type: Boolean,
        default: false,
      },
    },

    // 💰 PRICE SNAPSHOT
    quantity: {
      type: Number,
      default: 1,
      min: 1,
    },

    baseAmount: {
      type: Number,
      required: true,
      min: 0,
    },

    // 🧾 TAX SNAPSHOT — GST is INCLUDED in baseAmount (the customer-facing
    // total) and is a separate liability (remitted to government), never part
    // of technician earnings. Kept for legacy display; new bookings use the
    // financialSnapshot fields below.
    gstPercentage: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    gstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // 💝 TIP SNAPSHOT — customer tip. 100% goes to the technician on
    // settlement (added to technicianAmount), collected first by the platform.
    tipAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // 📍 ADDRESS SNAPSHOT
    locationType: {
      type: String,
      enum: ["saved", "gps"],
      required: true,
    },

    addressSnapshot: {
      label: { type: String, default: null },
      addressLine: String,
      city: String,
      state: String,
      pincode: String,
      name: String,
      phone: String,
      latitude: Number,
      longitude: Number,
    },

    // 📍 ADDRESS (Legacy / Display String)
    address: {
      type: String,
      required: true,
      trim: true,
    },

    // 📍 ADDRESS REFERENCE (for customer details)
    addressId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Address",
      default: null,
      index: true,
    },

    // ⏰ SCHEDULE
    scheduledAt: {
      type: Date,
      index: true,
    },

    // 🧱 FOUR-SLOT SCHEDULE MODEL
    // Slot fields are derived from scheduledAt by the shared slot engine.
    // Legacy 30-minute bookings map to the containing 3-hour slot.
    slotKey: { type: String, default: null, index: true },
    slotValue: { type: String, default: null },
    slotLabel: { type: String, default: null },
    slotStartAt: { type: Date, default: null, index: true },
    slotEndAt: { type: Date, default: null },
    cartGroupId: { type: String, default: null, index: true },

    // Set when the customer must be shown "Awaiting technician" instead of
    // any confirmation language while a scheduled booking is unassigned.
    customerStatusLabel: { type: String, default: null },

    // Numeric estimate copied from Service.durationMinutes at booking time.
    estimatedDurationMinutes: {
      type: Number,
      default: 60,
      min: 15,
      max: 480,
    },

    // Earliest instant at which scheduled dispatch should begin. Four-slot
    // bookings dispatch immediately; the field remains for legacy rows and
    // for the outbox worker's eligibility check.
    dispatchEligibleAt: {
      type: Date,
      default: null,
      index: true,
    },

    // Opt-in scheduled job pool. Per-booking enabled is immutable after
    // creation; the global setting only affects new bookings. Pooled jobs have
    // no auto-cancel deadline and are claimable until scheduledAt.
    scheduledPool: {
      enabled: { type: Boolean, default: false, index: true },
      enteredAt: { type: Date, default: null },
      escalationAt: { type: Date, default: null, index: true },
      escalatedAt: { type: Date, default: null },
      poolNotifiedAt: { type: Date, default: null },
      adminReviewStatus: {
        type: String,
        enum: ["none", "open", "reviewed", "closed"],
        default: "none",
        index: true,
      },
      claimedAt: { type: Date, default: null },
      claimedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "TechnicianProfile",
        default: null,
      },
      claimedVia: {
        type: String,
        enum: ["technician", "admin", "system", null],
        default: null,
      },
      assignedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      overdueAt: { type: Date, default: null, index: true },
      overdueAdminPushSentAt: { type: Date, default: null },
      overdueCustomerNotifiedAt: { type: Date, default: null },
      reviewedAt: { type: Date, default: null },
      reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      reviewNote: { type: String, trim: true, default: null },
      adminEscalationReason: { type: String, trim: true, default: null },
    },

    // Reschedule state (customer-initiated, unassigned scheduled bookings).
    rescheduleStatus: {
      type: String,
      enum: ["none", "requested", "accepted", "declined", "expired"],
      default: "none",
    },
    rescheduleRequestedAt: {
      type: Date,
      default: null,
    },
    rescheduleRequestedBy: {
      type: String,
      enum: ["customer", "technician", "admin", null],
      default: null,
    },
    rescheduleReason: {
      type: String,
      trim: true,
      default: null,
    },
    rescheduleRespondBy: {
      type: Date,
      default: null,
    },
    rescheduleCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    originalScheduledAt: {
      type: Date,
      default: null,
    },

    // 💳 PAYMENT
    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "refunded"],
      default: "pending",
      index: true,
    },

    // ──────────────────────────────────────────────────────────────
    // 💰 IMMUTABLE FINANCIAL SNAPSHOT (paise) — written ONCE at booking
    // creation (or by an authorized admin override on an unpaid booking).
    // NEVER recomputed at payment/settlement/withdrawal time. Never edited
    // by clients. Historical bookings are never retroactively modified.
    // ──────────────────────────────────────────────────────────────
    financialSnapshot: {
      mrpAmountPaise: { type: Number, default: 0, min: 0 },
      serviceTotalPaise: { type: Number, default: 0, min: 0 },
      serviceSellingPricePaise: { type: Number, default: 0, min: 0 },
      baseAmountPaise: { type: Number, default: 0, min: 0 },
      discountAmountPaise: { type: Number, default: 0, min: 0 },
      totalAmountPaise: { type: Number, default: 0, min: 0 },
      commissionPercentage: { type: Number, default: 0, min: 0, max: 100 },
      commissionAmountPaise: { type: Number, default: 0, min: 0 },
      technicianAmountPaise: { type: Number, default: 0, min: 0 },
      commissionRuleSource: { type: String, default: null },
      commissionRuleId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ServiceCommissionRule",
        default: null,
      },
      calculationVersion: { type: Number, default: 1 },
      commissionOverridden: { type: Boolean, default: false },
      financialSnapshotAt: { type: Date, default: null },
      // TAX — GST snapshot (service flow; product flow snapshots its own lines)
      // v3: inclusive customer price = baseAmountPaise + gstAmountPaise.
      // v4: customer total = baseAmountPaise + gstAmountPaise (+ tip), where
      // baseAmountPaise is the owner-entered ex-GST price.
      gstPercentage: { type: Number, default: 0, min: 0, max: 100 },
      gstAmountPaise: { type: Number, default: 0, min: 0 },
      gstIncluded: { type: Boolean, default: false },
      gstMode: {
        type: String,
        enum: ["inclusive_v3", "exclusive_v4"],
        default: "inclusive_v3",
      },
      commissionGstPercentage: { type: Number, default: 0, min: 0, max: 100 },
      commissionGstAmountPaise: { type: Number, default: 0, min: 0 },
      tcsPercentage: { type: Number, default: 0, min: 0, max: 100 },
      tcsEnabled: { type: Boolean, default: false },
      tcsAmountPaise: { type: Number, default: 0, min: 0 },
      technicianGstLiabilityPaise: { type: Number, default: 0, min: 0 },
      technicianNetPocketPaise: { type: Number, default: 0, min: 0 },
      platformNetRevenuePaise: { type: Number, default: 0, min: 0 },
      tipAmountPaise: { type: Number, default: 0, min: 0 },
    },

    // Paid amount snapshot (paise) — set once when payment succeeds
    paidAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    paymentProvider: {
      type: String,
      enum: ["razorpay", "free"],
      default: "razorpay",
    },

    paymentOrderId: {
      type: String,
      default: null,
      index: true,
    },

    paymentProviderPaymentId: {
      type: String,
      default: null,
      index: true,
    },

    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    commissionPercentage: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    commissionAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // True only when an Admin/Owner explicitly overrode commission for this booking
    // (set via the admin commission-override endpoint). Distinguishes an admin
    // override from the booking-time estimate snapshot.
    commissionOverridden: {
      type: Boolean,
      default: false,
    },

    technicianAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
    },

    // Reconciliation bookkeeping
    reconciliationAttempts: {
      type: Number,
      default: 0,
    },

    lastReconciliationAt: {
      type: Date,
      default: null,
    },

    // ✅ Settlement to technician wallet (idempotent)
    settlementStatus: {
      type: String,
      enum: ["pending", "eligible", "settled"],
      default: "pending",
      index: true,
    },

    settledAt: {
      type: Date,
      default: null,
    },

    // 🪙 Reward award lifecycle (bounded recovery cursor). `awarded` and
    // `skipped` are terminal; any other value (including missing on legacy
    // bookings) remains eligible for the missed-award sweeper.
    rewardAwardStatus: {
      type: String,
      enum: ["pending", "awarded", "skipped"],
      default: "pending",
      index: true,
    },
    rewardAwardReason: { type: String, default: null },
    rewardAwardedAt: { type: Date, default: null },

    // 🕒 BOOKING TYPE
    bookingType: {
      type: String,
      enum: ["instant", "schedule"],
      default: "instant",
      index: true,
    },

    // 📌 STATUS FLOW
    status: {
      type: String,
      enum: [
        "pending",
        "broadcasted",
        "accepted",
        "on_the_way",
        "reached",
        "in_progress",
        "completed",
        "cancelled",
        "expired",
        // Legacy values retained ONLY for the migration window — normalized
        // to canonical values by the pre-save hook. Never used in logic.
        "SEARCHING",
        "ACCEPTED",
        "requested",
      ],
      default: "pending",
      index: true,
    },

    // 👥 ASSIGNMENT STATUS — separate from execution status. Tracks the
    // technician-assignment lifecycle independently of job execution.
    assignmentStatus: {
      type: String,
      enum: ["unassigned", "broadcasted", "assigned", "released"],
      default: "unassigned",
      index: true,
    },

    // ↩️ CANCELLATION STATUS — who cancelled and why (for audit/reports).
    cancellationStatus: {
      type: String,
      enum: [
        "active",
        "customer_cancelled",
        "technician_cancelled",
        "system_cancelled",
        "admin_cancelled",
      ],
      default: "active",
      index: true,
    },

    // 💳 CANCELLATION FEE COLLECTION STATE — a recorded fee is NOT collected
    // revenue until a real collection mechanism (wallet hold / payment) exists.
    cancellationFeeStatus: {
      type: String,
      enum: ["not_collected", "collected", "waived", "disputed"],
      default: "not_collected",
      index: true,
    },

    // 📅 SCHEDULE TIMEZONE SAFETY — scheduledAt is UTC; local display fields
    // are derived from the configured business timezone and stored for display.
    timezone: {
      type: String,
      default: null,
    },
    scheduledDateLocal: {
      type: String,
      default: null,
    },
    scheduledTimeLocal: {
      type: String,
      default: null,
    },

    // 🕒 INSTANT ETA — estimate only, NOT a guaranteed SLA promise.
    estimatedArrivalAt: {
      type: Date,
      default: null,
    },
    etaGeneratedAt: {
      type: Date,
      default: null,
    },

    // ✅ COMPLETION
    completedAt: {
      type: Date,
      default: null,
      index: true,
    },

    // 📡 BROADCAST VERSION — incremented on every re-broadcast; used for the
    // atomic acceptance claim (status + technicianId + activeBroadcastVersion).
    activeBroadcastVersion: {
      type: Number,
      default: 0,
      min: 0,
    },

    // 🧾 ASSIGNMENT ATTEMPT HISTORY — one entry per technician assignment.
    // Preserved across scheduled re-dispatch (never overwritten).
    assignmentAttempts: [
      {
        technicianId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "TechnicianProfile",
        },
        attemptNumber: { type: Number, min: 1 },
        status: {
          type: String,
          enum: ["assigned", "released", "cancelled", "expired"],
        },
        acceptedAt: { type: Date, default: null },
        releasedAt: { type: Date, default: null },
        releaseReason: { type: String, default: null },
        reason: { type: String, trim: true, default: null },
        // P17 #13: which penalty rule applied on a technician cancel.
        penaltyRule: { type: String, default: null },
        penaltyReasonCode: { type: String, default: null },
        assignedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        assignedByRole: { type: String, default: null },
        penaltyTransactionId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "WalletTransaction",
          default: null,
        },
        feasibilitySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
      },
    ],

    // 🔒 CRON/WORKER LEASE — multi-instance safety for worker jobs.
    leaseUntil: {
      type: Date,
      default: null,
      index: true,
    },
    leaseOwner: {
      type: String,
      default: null,
    },

    // 🔒 MATCHING LEASE — mutual exclusion for the dispatch matching engine
    // (matchAndBroadcastBooking + broadcastPendingJobsToTechnician).
    // H15: these fields were written via updateOne for months but MISSING
    // from the schema, so Mongoose strict mode silently stripped every
    // write — the "lease" never persisted and every worker believed it held
    // the lease. Declared here (no new indexes: per-_id access is already
    // indexed; legacy docs without the fields remain claimable via the
    // null-match in the claim filter, which also backfills them).
    matchingLeaseUntil: {
      type: Date,
      default: null,
    },
    matchingLeaseOwner: {
      type: String,
      default: null,
    },
    // Set when a full booking-side matching run (matchAndBroadcastBooking)
    // finishes. The booking_created outbox uses it to know the full broadcast
    // really ran (a single technician-scan offer is not a full broadcast).
    initialMatchAt: {
      type: Date,
      default: null,
    },

    // 📡 REBROADCAST DIRTY-TRACKING — same H15 class: written via updateOne
    // but previously undeclared (writes stripped). No indexes added.
    lastRebroadcastAt: {
      type: Date,
      default: null,
    },
    jobChangedAt: {
      type: Date,
      default: null,
    },

    // 🔢 OPTIMISTIC VERSION — bumped on every write; used by idempotent
    // commands and admin overrides.
    version: {
      type: Number,
      default: 0,
    },

    cancelReason: {
      type: String,
      enum: [
        "customer_cancel",
        "technician_cancel",
        "technician_no_action",
        "no_technician_accept",
        "change_of_plans",
        "booked_by_mistake",
        "technician_late",
        "found_better_price",
        "work_already_done",
        "traffic_heavy",
        "vehicle_breakdown",
        "personal_emergency",
        "wrong_service_selected",
        "parts_unavailable",
        "admin_cancel",
        "other"
      ],
      default: null,
    },

    cancelledBy: {
      type: String,
      enum: ["customer", "technician", "system", "admin"],
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    isArchived: {
      type: Boolean,
      default: false,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    archiveReason: {
      type: String,
      trim: true,
      default: null,
    },

    reacceptEligible: {
      type: Boolean,
      default: undefined,
    },

    idempotencyKey: {
      type: String,
      default: null,
    },

    cancellationFee: {
      type: Number,
      default: 0,
    },

    // Integer-paise mirrors (rupee fields above are legacy/display)
    cancellationFeePaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    // 📜 Policy snapshot captured at booking creation. Cancellation fees are
    // computed from this snapshot so later policy edits never reprice an
    // existing booking retroactively.
    cancellationPolicySnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    cancellationFeeRule: {
      type: String,
      default: null,
    },

    cancellationFeeComputedAt: {
      type: Date,
      default: null,
    },

    cancellationFeeWaivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cancellationFeeWaivedAt: {
      type: Date,
      default: null,
    },
    cancellationFeeWaivedReason: {
      type: String,
      trim: true,
      default: null,
    },

    cancellationFeeCollectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cancellationFeeCollectedAt: {
      type: Date,
      default: null,
    },
    cancellationFeeCollectionReference: {
      type: String,
      trim: true,
      default: null,
    },
    cancellationFeeCollectedPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    cancellationRefundId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Refund",
      default: null,
    },
    cancellationRefundStatus: {
      type: String,
      default: null,
    },
    cancellationRefundAmountPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    cancellationSettlementAt: {
      type: Date,
      default: null,
    },
    cancellationRecoveryAttempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    cancellationRecoveryLastAt: {
      type: Date,
      default: null,
    },
    cancellationRecoveryNextAt: {
      type: Date,
      default: null,
    },
    cancellationAdminNote: {
      type: String,
      trim: true,
      default: null,
    },
    cancellationAdminNoteUpdatedAt: {
      type: Date,
      default: null,
    },
    cancellationAdminNoteUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    technicianPenalty: {
      type: Number,
      default: 0,
    },

    // Penalty amount per policy (paise) vs what was actually debited
    // (shortfall remains an outstanding receivable tracked by reconciliation).
    technicianPenaltyPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    technicianPenaltyDebitedPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    technicianCancelPenaltyRule: { type: String, default: null },

    retryCount: {
      type: Number,
      default: 0,
    },

    technicianRejectCount: {
      type: Number,
      default: 0,
    },

    assignedAt: {
      type: Date,
      default: null,
      index: true,
    },

    // Optional GeoJSON point for nearby matching
    location: {
      type: geoPointSchema,
      default: null,
    },

    // Broadcasted timestamp for expiry/cleanup
    broadcastedAt: {
      type: Date,
      default: null,
      index: true,
    },

    // Search radius in meters (for technician matching)
    radius: {
      type: Number,
      default: 500,
      min: 0,
    },

    workImages: {
      beforeImage: {
        type: String,
        default: null,
      },
      afterImage: {
        type: String,
        default: null,
      },
    },

    faultProblem: {
      type: String,
      trim: true,
      default: null,
    },

    // 🚨 NO-SHOW SAFETY
    // Set when cron detects technician didn't start within 30 min of scheduledAt
    noShowAt: {
      type: Date,
      default: null,
    },

    // 🚦 EXECUTION TIMESTAMPS — needed for slot overrun and no-show logic.
    onTheWayAt: { type: Date, default: null },
    reachedAt: { type: Date, default: null },
    inProgressAt: { type: Date, default: null, index: true },

    // ⏱ LATE COMPLETION / BACKUP-FIRST REPLACEMENT
    lateCompletionAtRisk: { type: Boolean, default: false, index: true },
    lateCompletionDetectedAt: { type: Date, default: null },
    originalTechnicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      default: null,
    },
    replacementTechnicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      default: null,
    },
    backupTechnicianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianProfile",
      default: null,
      index: true,
    },
    backupTechnicianSlotId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TechnicianSlot",
      default: null,
    },

    // 🙅 CUSTOMER NO-SHOW CLAIM (technician-side, admin-reviewed)
    customerNoShowStatus: {
      type: String,
      enum: ["none", "reported", "awaiting_customer", "confirmed", "rejected"],
      default: "none",
      index: true,
    },
    customerNoShowReportedAt: { type: Date, default: null },
    customerNoShowResponseDeadline: { type: Date, default: null },
    customerNoShowCallAttempts: [
      {
        callLogId: { type: String, required: true },
        provider: { type: String, default: null },
        attemptedAt: { type: Date, default: Date.now },
        durationSeconds: { type: Number, default: 0 },
      },
    ],
    customerNoShowConfirmedAt: { type: Date, default: null },
    customerNoShowCompensationPaise: { type: Number, default: 0, min: 0 },
    customerNoShowCompensationStatus: {
      type: String,
      enum: ["none", "recorded", "approved", "paid", "rejected"],
      default: "none",
    },
    customerNoShowCompensationApprovedAt: { type: Date, default: null },
    customerNoShowCompensationApprovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    customerNoShowCompensationPaidAt: { type: Date, default: null },
    customerNoShowReviewNote: { type: String, default: null },

    // 🔔 REMINDER FLAGS (prevent duplicate cron reminders)
    remindersSent: {
      h24: { type: Boolean, default: false },
      h1: { type: Boolean, default: false },
      min15: { type: Boolean, default: false },
      enforceOTW: { type: Boolean, default: false },
      // Scheduled-job escalation ladder (technician did not start travel)
      escalate25: { type: Boolean, default: false },
      escalate15: { type: Boolean, default: false },
      escalate10: { type: Boolean, default: false },
    },

    enforcementAlertAt: {
      type: Date,
      default: null,
      index: true,
    },

    // 💳 COMPLETED-UNPAID PAYMENT REMINDERS (deduplicated cron reminders)
    // Timestamps are claimed atomically (findOneAndUpdate with a null guard)
    // so overlapping workers can never double-send for the same stage.
    // `attempts` counts every sweep attempt (including failed sends) for
    // operational monitoring. This subdocument is notification state ONLY —
    // it never drives settlement, ledger, or payout decisions.
    paymentReminders: {
      firstAt: { type: Date, default: null },
      secondAt: { type: Date, default: null },
      escalatedAt: { type: Date, default: null },
      attempts: { type: Number, default: 0, min: 0 },
      lastAttemptAt: { type: Date, default: null },
    },

    // 🕒 SEARCH & TIMEOUT TRACKING
    broadcastStartedAt: {
      type: Date,
      default: null,
      index: true,
    },

    autoCancelAt: {
      type: Date,
      default: null,
      index: true,
    },

    // Set once when the first completion OTP is requested for an instant
    // booking. The on-the-way timeout is pushed out so the technician cannot
    // be released while the customer is confirming the code. Reset on release.
    completionPinnedAt: {
      type: Date,
      default: null,
    },

    // Set when the technician first requests completion verification. This is
    // the payment-due marker: the customer may pay only after this timestamp,
    // and the OTP SMS is sent only after a successful online payment.
    completionOtpRequestedAt: {
      type: Date,
      default: null,
      index: true,
    },

    // Live SLA / overtime escalation marker (cron emits once per stall)
    slaAlertSentAt: {
      type: Date,
      default: null,
    },
    slaAlertReason: {
      type: String,
      default: null,
    },

    // 🏙 OPERATIONAL DISTRICT & 🏘 CITY ZONE — resolved at booking time from customer coordinates.
    districtId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "OperationalCity",
      default: null,
      index: true,
    },
    cityZoneId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CityZone",
      default: null,
      index: true,
    },
  },
  { timestamps: true }
);

// Helpful index for technician dashboard
serviceBookingSchema.index({ technicianId: 1, status: 1 });

// Settlement/reconciliation hot paths
serviceBookingSchema.index({ paymentStatus: 1, settlementStatus: 1 });
serviceBookingSchema.index({ settlementStatus: 1, status: 1, paymentStatus: 1 });
serviceBookingSchema.index({ rewardAwardStatus: 1, settlementStatus: 1, status: 1, paymentStatus: 1 });

// 2dsphere index for geo queries (optional, but required when using $near for bookings)
serviceBookingSchema.index({ location: "2dsphere" });

// 🚀 PRODUCTION SCALE INDEXES for enforcement and reminders
serviceBookingSchema.index({ status: 1, bookingType: 1, "remindersSent.enforceOTW": 1, scheduledAt: 1 });
serviceBookingSchema.index({ status: 1, bookingType: 1, "remindersSent.enforceOTW": 1, enforcementAlertAt: 1 });
serviceBookingSchema.index({ status: 1, "remindersSent.h24": 1, scheduledAt: 1 });
serviceBookingSchema.index({ status: 1, "remindersSent.h1": 1, scheduledAt: 1 });
serviceBookingSchema.index({ status: 1, "remindersSent.min15": 1, scheduledAt: 1 });
serviceBookingSchema.index({ status: 1, technicianId: 1, autoCancelAt: 1 });
serviceBookingSchema.index({ bookingType: 1, status: 1, scheduledAt: 1, technicianId: 1 });
serviceBookingSchema.index({ bookingType: 1, status: 1, dispatchEligibleAt: 1 });
serviceBookingSchema.index({ slotKey: 1, status: 1 });
serviceBookingSchema.index({ technicianId: 1, slotKey: 1, status: 1 });
serviceBookingSchema.index({ slotStartAt: 1, status: 1 });
serviceBookingSchema.index({ lateCompletionAtRisk: 1, status: 1 });

// Rebroadcast worker hot path (pending/broadcasted jobs due for re-matching).
serviceBookingSchema.index({ status: 1, technicianId: 1, autoCancelAt: 1, lastRebroadcastAt: 1 });
serviceBookingSchema.index({ status: 1, lastRebroadcastAt: 1 });

// Scheduled job pool hot paths
serviceBookingSchema.index({ "scheduledPool.enabled": 1, status: 1, scheduledAt: 1, technicianId: 1 });
serviceBookingSchema.index({
  "scheduledPool.enabled": 1,
  "scheduledPool.escalationAt": 1,
  "scheduledPool.adminReviewStatus": 1,
});
serviceBookingSchema.index({ "scheduledPool.enabled": 1, "scheduledPool.overdueAt": 1, scheduledAt: 1 });

// Worker lease / expiry hot path
serviceBookingSchema.index({ leaseUntil: 1, status: 1 });

// Request-level booking idempotency (explicit or short-window fingerprint keys)
serviceBookingSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

// Completed-unpaid payment-reminder sweep hot path
serviceBookingSchema.index({ status: 1, paymentStatus: 1, completedAt: 1 });

// ── NORMALIZATION HOOK ────────────────────────────────────────────────────
// Legacy statuses (ACCEPTED / SEARCHING / requested) are normalized to the
// canonical vocabulary before every save. Business logic may then rely on the
// canonical values exclusively.
serviceBookingSchema.pre("save", function () {
  if (this.status) {
    this.status = normalizeBookingStatus(this.status);
  }
  if (!this.assignmentStatus) this.assignmentStatus = "unassigned";
  if (!this.cancellationStatus) this.cancellationStatus = "active";
  if (!this.cancellationFeeStatus) this.cancellationFeeStatus = "not_collected";
});

export default mongoose.models.ServiceBooking || mongoose.model("ServiceBooking", serviceBookingSchema);
