/**
 * Notification templates. Each event may have multiple languages; the render
 * function receives `data` and returns { title, body }.
 */
const TEMPLATES = {
  // 👑 ADMIN TEMPLATES
  NEW_BOOKING: {
    en: ({ bookingCode, serviceName, customerName, totalAmount } = {}) => ({
      title: "🆕 New Booking Created",
      body: `Booking ${bookingCode || ""} for ${serviceName || "Service"} by ${customerName || "Customer"} (₹${totalAmount || 0})`.trim(),
    }),
  },
  BOOKING_AT_RISK: {
    en: ({ bookingCode, scheduledAt, delayMinutes } = {}) => ({
      title: "⚠️ Booking at Risk",
      body: `Booking ${bookingCode || ""} scheduled for ${scheduledAt || "soon"} is at risk of delay (${delayMinutes || 25} min remaining).`.trim(),
    }),
  },
  SCHEDULED_POOL_OVERDUE: {
    en: ({ bookingCode, serviceName, scheduledTime } = {}) => ({
      title: "🚨 Scheduled Job Overdue & Unassigned",
      body: `Booking ${bookingCode || ""} (${serviceName || "Service"}) missed its ${scheduledTime || "scheduled"} start window with no technician assigned. Open Scheduling Ops to assign, reschedule, or cancel.`.trim(),
    }),
  },
  SCHEDULED_POOL_JOB_AVAILABLE: {
    en: ({ bookingCode, serviceName, scheduledTime, slotLabel, earnings } = {}) => ({
      title: "📋 New Scheduled Job Available",
      body: `${serviceName || "Service"} on ${scheduledTime || slotLabel || "your schedule"}${bookingCode ? ` (${bookingCode})` : ""} is available to claim${earnings ? ` — earn ₹${earnings}` : ""}.`.trim(),
    }),
  },
  BOOKING_OVERDUE_RESCHEDULE_OFFER: {
    en: ({ bookingCode, serviceName } = {}) => ({
      title: "⏰ Need to Reschedule Your Booking?",
      body: `No technician could reach ${serviceName || "your service"} (${bookingCode || ""}) on time. We are working on it—you can reschedule to a new time slot anytime in the app.`.trim(),
    }),
  },
  COMPLAINT_REOPENED: {
    en: ({ reportId } = {}) => ({
      title: "Complaint Reopened",
      body: `Complaint #${reportId || ""} has been reopened for further review.`.trim(),
    }),
  },
  COMPLAINT_SLA_BREACH: {
    en: ({ reportId, elapsedHours } = {}) => ({
      title: "🚨 Complaint SLA Breached",
      body: `Complaint #${reportId || ""} has exceeded SLA response time (${elapsedHours || 24}h).`.trim(),
    }),
  },
  REFUND_MANUAL_REVIEW: {
    en: ({ refundId, bookingCode, amountRupees } = {}) => ({
      title: "⚠️ Manual Refund Required",
      body: `Refund for booking ${bookingCode || ""} (₹${amountRupees || 0}) requires manual admin review.`.trim(),
    }),
  },

  // 🔧 TECHNICIAN TEMPLATES
  JOB_NEW: {
    en: ({ serviceName, locality, payoutRupees } = {}) => ({
      title: "🆕 New Job Available",
      body: `New ${serviceName || "service"} job available in ${locality || "your area"}${payoutRupees ? " (Earn ₹" + payoutRupees + ")" : ""}.`.trim(),
    }),
  },
  JOB_ASSIGNED_BY_ADMIN: {
    en: ({ serviceName, whenText } = {}) => ({
      title: "📋 New job assigned to you",
      body: `New ${serviceName || "service"} job${whenText ? " on " + whenText : ""} has been assigned to you. Open the app to see the details.`,
    }),
  },
  JOB_BROADCAST: {
    en: ({ serviceName, locality, payoutRupees } = {}) => ({
      title: "⚡ Urgent Job Broadcast",
      body: `New ${serviceName || "service"} broadcast in ${locality || "your zone"}${payoutRupees ? " (₹" + payoutRupees + ")" : ""}. Accept now!`.trim(),
    }),
  },
  JOB_EXPIRED: {
    en: ({ serviceName } = {}) => ({
      title: "Job Expired",
      body: `The ${serviceName || "service"} job is no longer available.`.trim(),
    }),
  },
  JOB_CANCELLED_BY_CUSTOMER: {
    en: ({ bookingCode, reason } = {}) => ({
      title: "Booking Cancelled",
      body: `Booking ${bookingCode || ""} was cancelled by the customer${reason ? ": " + reason : "."}`.trim(),
    }),
  },
  TRAVEL_REMINDER: {
    en: ({ timeRemaining, bookingCode } = {}) => ({
      title: "🕒 Travel Reminder",
      body: `Your job ${bookingCode || ""} starts in ${timeRemaining || "35 mins"}. Please start travel now.`.trim(),
    }),
  },
  PAYMENT_RECEIVED: {
    en: ({ amountRupees, bookingCode } = {}) => ({
      title: "💰 Payment Received",
      body: `Payment of ₹${amountRupees || 0} received for booking ${bookingCode || ""}.`.trim(),
    }),
  },
  AUTO_PAYOUT_PAID: {
    en: ({ amountRupees, utrNumber } = {}) => ({
      title: "💸 Payout Successful",
      body: `₹${amountRupees || 0} credited to your bank account${utrNumber ? " (UTR: " + utrNumber + ")" : ""}.`.trim(),
    }),
  },
  WITHDRAWAL_FAILED: {
    en: ({ amountRupees, reason } = {}) => ({
      title: "❌ Payout Failed",
      body: `Payout of ₹${amountRupees || 0} failed: ${reason || "Please check your bank details"}.`.trim(),
    }),
  },
  COMPLAINT_FILED_AGAINST_YOU: {
    en: ({ bookingCode } = {}) => ({
      title: "⚠️ Complaint Filed",
      body: `A complaint was filed on booking ${bookingCode || ""}. Applicable earnings are held pending review.`.trim(),
    }),
  },
  CLAWBACK_APPLIED: {
    en: ({ amountRupees, bookingCode } = {}) => ({
      title: "Clawback Applied",
      body: `₹${amountRupees || 0} was deducted from your earnings for booking ${bookingCode || ""}.`.trim(),
    }),
  },
  PENALTY_APPLIED: {
    en: ({ amountRupees, deductedRupees, duesRupees } = {}) => ({
      title: "Penalty Applied",
      body: `A ₹${amountRupees || 0} penalty was applied. ₹${deductedRupees || 0} was deducted from your wallet${
        Number(duesRupees) > 0 ? ` and ₹${duesRupees} was added to outstanding dues` : ""
      }.`.trim(),
    }),
  },
  PENALTY_CLEARED: {
    en: ({ status, reason } = {}) => ({
      title: "Penalty Update",
      body: reason || `The post-completion cancellation penalty was ${status || "cleared"}.`.trim(),
    }),
  },
  PENALTY_REVERSED: {
    en: ({ amountRupees, walletCreditRupees, duesReducedRupees, reason } = {}) => ({
      title: "✅ Penalty Reversed",
      body: `Penalty of ₹${amountRupees || 0} was reversed${Number(walletCreditRupees) > 0 ? ` (₹${walletCreditRupees} credited to wallet)` : ""}${Number(duesReducedRupees) > 0 ? ` (₹${duesReducedRupees} reduced from dues)` : ""}${reason ? `: ${reason}` : "."}`.trim(),
    }),
  },
  HOLD_RELEASED: {
    en: ({ bookingCode } = {}) => ({
      title: "✅ Earnings Hold Released",
      body: `The earnings hold on booking ${bookingCode || ""} has been released.`.trim(),
    }),
  },
  PERMISSION_STATUS_CHANGED: {
    en: ({ permissionType, status } = {}) => ({
      title: "Verification Status Updated",
      body: `Your ${permissionType || "account"} validation status is now ${status || "UPDATED"}.`.trim(),
    }),
  },
  SKILL_REQUEST_NEW: {
    en: ({ technicianName, serviceNames, count } = {}) => ({
      title: "New Skill Request",
      body: `${technicianName || "A technician"} requested ${count || 1} new skill${Number(count) > 1 ? "s" : ""}${serviceNames ? `: ${serviceNames}` : ""}.`.trim(),
    }),
  },
  SKILL_REQUEST_APPROVED: {
    en: ({ serviceName } = {}) => ({
      title: "Skill Approved",
      body: `Your request for ${serviceName || "a new skill"} was approved.`.trim(),
    }),
  },
  SKILL_REQUEST_REJECTED: {
    en: ({ serviceName, adminRemarks } = {}) => ({
      title: "Skill Request Rejected",
      body: `Your request for ${serviceName || "a new skill"} was rejected${adminRemarks ? `: ${adminRemarks}` : "."}`.trim(),
    }),
  },
  BANK_CHANGE_REQUESTED: {
    en: ({ technicianName, bankName } = {}) => ({
      title: "Bank Change Request",
      body: `${technicianName || "A technician"} submitted a bank account change request${bankName ? ` (${bankName})` : ""}.`.trim(),
    }),
  },
  BANK_CHANGE_APPROVED: {
    en: () => ({
      title: "Bank Details Updated",
      body: "Your new bank account has been approved for payouts.",
    }),
  },
  BANK_CHANGE_REJECTED: {
    en: ({ rejectionReason } = {}) => ({
      title: "Bank Change Rejected",
      body: `Your bank change request was rejected${rejectionReason ? `: ${rejectionReason}` : "."}`.trim(),
    }),
  },
  BANK_VERIFIED: {
    en: () => ({
      title: "Bank Account Verified",
      body: "Your bank details have been verified for payouts.",
    }),
  },
  BANK_REJECTED: {
    en: ({ rejectionReason } = {}) => ({
      title: "Bank Verification Failed",
      body: `Your bank details require updates${rejectionReason ? `: ${rejectionReason}` : "."}`.trim(),
    }),
  },
  WITHDRAWAL_REQUESTED: {
    en: ({ technicianName, amountRupees } = {}) => ({
      title: "New Withdrawal Request",
      body: `${technicianName || "A technician"} requested a withdrawal of ₹${amountRupees || 0}.`.trim(),
    }),
  },
  WITHDRAWAL_APPROVED: {
    en: ({ netRupees } = {}) => ({
      title: "Withdrawal Approved",
      body: `Your withdrawal request of ₹${netRupees || 0} has been approved and is queued for payout.`.trim(),
    }),
  },
  WITHDRAWAL_REJECTED: {
    en: ({ reason, amountRupees } = {}) => ({
      title: "Withdrawal Request Rejected",
      body: `Your withdrawal request${amountRupees ? ` of ₹${amountRupees}` : ""} was rejected${reason ? `: ${reason}` : "."}`.trim(),
    }),
  },
  WITHDRAWAL_PAID: {
    en: ({ amountRupees, utr } = {}) => ({
      title: "Payout Transferred",
      body: `₹${amountRupees || 0} has been transferred to your verified bank/UPI account${utr ? ` (UTR: ${utr})` : ""}.`.trim(),
    }),
  },

  // 👤 CUSTOMER TEMPLATES
  OTP: {
    en: ({ otp } = {}) => ({
      title: "RightTouch Verification OTP",
      body: `Your RightTouch OTP is ${otp || ""}. Valid for 5 minutes. Do not share with anyone.`.trim(),
    }),
  },
  BOOKING_ACCEPTED: {
    en: ({ technicianName, serviceName } = {}) => ({
      title: "Technician Assigned!",
      body: `${technicianName || "A technician"} has accepted your booking for ${serviceName || "Service"}.`.trim(),
    }),
  },
  TECHNICIAN_TRAVEL_STARTED: {
    en: ({ technicianName, etaMinutes } = {}) => ({
      title: "Technician on the way 🛵",
      body: `${technicianName || "Technician"} is traveling to your location${etaMinutes ? " (ETA: " + etaMinutes + " mins)" : ""}.`.trim(),
    }),
  },
  TECHNICIAN_ARRIVED: {
    en: ({ technicianName } = {}) => ({
      title: "Technician Arrived 🚪",
      body: `${technicianName || "Technician"} has arrived at your doorstep.`.trim(),
    }),
  },
  BOOKING_COMPLETED: {
    en: ({ serviceName, bookingCode } = {}) => ({
      title: "Service Completed 🎉",
      body: `Your ${serviceName || "service"} (${bookingCode || ""}) is complete! Please rate your technician.`.trim(),
    }),
  },
  BOOKING_CANCELLED: {
    en: ({ bookingCode, reason } = {}) => ({
      title: "Booking Cancelled",
      body: `Your booking ${bookingCode || ""} has been cancelled${reason ? ": " + reason : "."}`.trim(),
    }),
  },
  PAYMENT_SUCCESS: {
    en: ({ amountRupees, bookingCode } = {}) => ({
      title: "Payment Successful ✅",
      body: `Payment of ₹${amountRupees || 0} for booking ${bookingCode || ""} was successful.`.trim(),
    }),
  },
  REFUND_INITIATED: {
    en: ({ amountRupees, bookingCode } = {}) => ({
      title: "Refund Initiated 💳",
      body: `Refund of ₹${amountRupees || 0} for booking ${bookingCode || ""} has been initiated.`.trim(),
    }),
  },
  REFUND_PROCESSED: {
    en: ({ amountRupees, bookingCode } = {}) => ({
      title: "Refund Processed ✅",
      body: `Refund of ₹${amountRupees || 0} for booking ${bookingCode || ""} has been processed to your payment method.`.trim(),
    }),
  },
  REFUND_FAILED: {
    en: ({ bookingCode } = {}) => ({
      title: "Refund Failed",
      body: `We could not process your refund for booking ${bookingCode || ""}. Our support team is reviewing it.`.trim(),
    }),
  },
  QUOTATION_SENT: {
    en: ({ quotationNumber, totalAmount, validUntil } = {}) => ({
      title: "Quotation Ready 📄",
      body: `Quotation ${quotationNumber || ""} for ₹${totalAmount || 0} is ready${validUntil ? " (Valid until " + validUntil + ")" : ""}.`.trim(),
    }),
  },
  COMPLAINT_RECEIVED: {
    en: ({ reportId } = {}) => ({
      title: "Complaint Received",
      body: "We have received your complaint and our support team will review it shortly.",
    }),
  },
  COMPLAINT_UNDER_REVIEW: {
    en: ({ message } = {}) => ({
      title: message ? "More Details Needed" : "Complaint Under Review",
      body: message || "Your complaint is currently under review by our operations team.",
    }),
  },
  COMPLAINT_REJECTED: {
    en: ({ resolutionNote } = {}) => ({
      title: "Complaint Update",
      body: resolutionNote || "Your complaint was reviewed and closed.",
    }),
  },
  KYC_STATUS_UPDATED: {
    en: ({ status, rejectionReason } = {}) =>
      status === "approved"
        ? { title: "KYC approved ✅", body: "Your identity documents are verified. Complete the remaining steps to start taking jobs." }
        : { title: "KYC needs attention", body: rejectionReason ? `Your KYC was rejected: ${rejectionReason}` : "Your KYC was rejected. Please re-upload your documents." },
  },
  COMPLAINT_RESOLVED_IN_FAVOUR: {
    en: ({ resolutionNote } = {}) => ({
      title: "Complaint Resolved ✅",
      body: resolutionNote || "Your complaint was resolved in your favour.",
    }),
  },
  COMPLAINT_STATUS_UPDATED: {
    en: ({ status } = {}) => ({
      title: "Complaint Status Updated",
      body: `Complaint status changed to ${status || "UPDATED"}.`.trim(),
    }),
  },
  COMPLAINT_WITHDRAWN: {
    en: ({ reportId } = {}) => ({
      title: "Complaint Withdrawn",
      body: `Complaint #${reportId || ""} was withdrawn by the customer.`.trim(),
    }),
  },
};

export const renderTemplate = (eventType, language = "en", data = {}) => {
  const byLang = TEMPLATES[eventType];
  if (!byLang) return null;
  const fn = byLang[language] || byLang.en;
  if (typeof fn !== "function") return null;
  try {
    return fn(data);
  } catch {
    return null;
  }
};
