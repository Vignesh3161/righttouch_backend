/**
 * 🛰 SOCKET EVENT CONSTANTS
 * Centralized registry of all socket events to ensure consistency between
 * server-side logic and client-side implementation.
 */

export const SOCKET_EVENTS = {
    // 🔌 Connection Events
    CONNECTION: "connection",
    DISCONNECT: "disconnect",
    ERROR: "error",

    // 🔔 Unified Notification Events
    NOTIFICATION_NEW: "notification:new",

    // 👤 User/Customer Events
    JOB_ACCEPTED_NOTIFY: "job_accepted", // Legacy event
    BOOKING_ACCEPTED: "booking:accepted", // Standardized event
    BOOKING_STARTED: "booking:started",
    BOOKING_ARRIVED: "booking:arrived",
    BOOKING_COMPLETED: "booking:completed",
    BOOKING_CANCELLED: "booking:cancelled",
    BOOKING_STATUS_UPDATED: "booking:status_updated", // Canonical customer status event
    BOOKING_ETA_UPDATED: "booking:eta_updated", // Live ETA/distance to customer
    TECHNICIAN_STARTED_TRAVEL: "technician_started_travel",
    TECHNICIAN_ARRIVED: "technician_arrived",

    // 👨‍🔧 Technician Events
    TECH_LOCATION_UPDATE: "technician:location_update",
    TECH_GET_JOBS: "technician:get_jobs",
    TECH_JOBS_LIST: "technician:jobs_list",
    TECH_JOBS_CHANGED: "technician:jobs_changed",
    TECH_LOCATION_REQUIRED: "technician:location_required",
    TECH_OFFLINE: "technician:offline",
    TECH_SKILLS_UPDATED: "technician:skills_updated",
    TECH_PROFILE_UPDATED: "technician:profile_updated",
    JOB_CANCELLED_BY_CUSTOMER: "job_cancelled_by_customer",

    // 📋 Job/Booking Events
    JOB_NEW: "job:new",
    JOB_BROADCAST: "job:broadcast",
    JOB_TAKEN: "job_taken",
    JOB_EXPIRED: "job:expired",

    // 📍 Location Events
    LOCATION_UPDATE_EMIT: "location_update", // Emitted to customer

    // ⏰ Reminders / Enforcement
    TRAVEL_REMINDER: "booking:travel_reminder",
    BOOKING_REMINDER: "booking:reminder",
    BOOKING_REBROADCAST: "booking:rebroadcast",
    BOOKING_AT_RISK: "booking_at_risk",

    // 💸 Payments / Payouts
    PAYMENT_SUCCESS: "payment_success",
    PAYMENT_RECEIVED: "payment_received",
    AUTO_PAYOUT_PAID: "auto_payout_paid",
    WITHDRAWAL_REQUESTED: "withdrawal:requested",
    WITHDRAWAL_FAILED: "withdrawal_failed",
    PAYMENT_STATUS: "payment:status",

    // 👑 Admin Events
    NEW_BOOKING: "new_booking",
    BOOKING_ASSIGNED: "booking_assigned",
    BOOKING_PAYMENT_OVERDUE: "booking:payment_overdue",
    CUSTOMER_NO_SHOW_REPORTED: "customer_no_show_reported",
    CUSTOMER_NO_SHOW_CONFIRMED: "customer_no_show_confirmed",
    DISPATCH_UPDATED: "dispatch:updated",
    ADMIN_UNREAD_COUNTS_UPDATED: "admin:unread_counts_updated",
    ADMIN_INBOX_UPDATED: "admin:inbox_updated",
    ADMIN_ACCESS_UPDATED: "admin:access_updated",
    SCHEDULED_POOL_ASSIGNED: "scheduled_pool_assigned",
    SCHEDULED_POOL_REASSIGNED: "scheduled_pool_reassigned",
    SCHEDULED_POOL_ESCALATED: "scheduled_pool_escalated",
    SCHEDULED_POOL_OVERDUE: "scheduled_pool_overdue",
    SCHEDULED_POOL_JOB_AVAILABLE: "scheduled_pool_job_available",
    BOOKING_RESCHEDULED: "booking_rescheduled",
    BOOKING_OVERDUE_RESCHEDULE_OFFER: "booking_overdue_reschedule_offer",
    TECHNICIAN_CHANGED: "technician:changed",
    RATING_CHANGED: "rating:changed",

    // 🛒 Product quote → quotation → booking flow (admin dashboard)
    PRODUCT_QUOTE_REQUEST_CHANGED: "product_quote_request:changed",
    PRODUCT_QUOTATION_CHANGED: "product_quotation:changed",
    PRODUCT_BOOKING_CHANGED: "product_booking:changed",

    // 🔐 Session Control & Permissions
    SESSION_REVOKED: "session:revoked",
    SESSION_REPLACED: "session:replaced",
    PERMISSION_STATUS_CHANGED: "permission_status_changed",

    // 🧾 Refunds / Complaints / Approvals
    COMPLAINT_NEW: "complaint:new",
    COMPLAINT_UPDATED: "complaint:updated",
    COMPLAINT_RECEIVED: "complaint:received",
    COMPLAINT_UNDER_REVIEW: "complaint:under_review",
    COMPLAINT_REJECTED: "complaint:rejected",
    COMPLAINT_REOPENED: "complaint:reopened",
    COMPLAINT_FILED_AGAINST_YOU: "complaint:filed_against_you",
    COMPLAINT_SLA_BREACH: "complaint:sla_breach",
    COMPLAINT_SLA_ESCALATED: "complaint:sla_escalated",
    COMPLAINT_RESPOND_DUE: "complaint:respond_due",
    APPROVAL_PENDING: "approval:pending",
    APPROVAL_DECIDED: "approval:decided",
    REFUND_STATE: "refund:state",
    REFUND_INITIATED: "refund:initiated",
    REFUND_PROCESSED: "refund:processed",
    REFUND_FAILED: "refund:failed",
    CLAWBACK_APPLIED: "clawback:applied",
    CLAWBACK_TO_DUES: "clawback:to_dues",
    HOLD_RELEASED: "hold:released",
    COMPLAINT_RESOLVED_IN_FAVOUR: "complaint:resolved_in_favour",
    KYC_STATUS_UPDATED: "technician:kyc_status_updated",
    COMPLAINT_STATUS_UPDATED: "complaint:status_updated",
    PENALTY_STATE: "penalty:state",
    PENALTY_APPLIED: "penalty:applied",
    PENALTY_CLEARED: "penalty:cleared",
    REFUND_MANUAL_REVIEW: "refund:manual_review",
    CREDIT_NOTE_DEADLINE_APPROACHING: "credit_note:deadline_approaching",
    WITHDRAWAL_STATE: "withdrawal:state",
    WALLET_UPDATED: "wallet:updated",
};

/**
 * 🔒 SOCKET ROOM PREFIXES & HELPERS
 */
export const SOCKET_ROOMS = {
    // Standardized user/role rooms
    USER: (userId) => `user:${userId}`,
    TECH: (techId) => `tech:${techId}`,
    ROLE: (role) => `role:${String(role).toLowerCase()}`,
    COMPLAINT: (reportId) => `complaint:${reportId}`,
    APPROVALS_OWNER: "approvals:owner",

    // Backward-compatible legacy rooms
    TECHNICIAN: (id) => `technician_${id}`,
    CUSTOMER: (id) => `customer_${id}`,
    ADMIN_DASHBOARD: "admin_dashboard",
    ADMIN_ROOM: "admin_room",
    ADMIN: "admin",
};
