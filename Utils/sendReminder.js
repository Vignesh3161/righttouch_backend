/**
 * 🔔 REMINDER UTILITY
 * Handles scheduled booking reminders (push + SMS) for technicians and customers.
 * Called by the scheduledBookingCron.js jobs.
 */

import { sendPushNotification, sendSocketNotification } from "./sendNotification.js";
import { SOCKET_EVENTS } from "./socketConstants.js";
import sendSms from "./sendSMS.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import User from "../Schemas/User.js";
import { BUSINESS_TIMEZONE } from "./slots.js";

/**
 * Format a booking's scheduled start timestamp in the business timezone
 * (Asia/Kolkata by default) so UTC server hosts never emit UTC clock times.
 */
export const formatReminderScheduleTime = (booking, tz = BUSINESS_TIMEZONE) => {
    const effectiveTz = booking?.timezone || tz || "Asia/Kolkata";
    if (booking?.scheduledAt) {
        return new Date(booking.scheduledAt).toLocaleString("en-IN", {
            timeZone: effectiveTz,
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
        });
    }
    if (booking?.scheduledDateLocal && booking?.scheduledTimeLocal) {
        return `${booking.scheduledDateLocal} ${booking.scheduledTimeLocal}`;
    }
    return "your scheduled time";
};

/**
 * Send a scheduled booking reminder to the assigned technician.
 *
 * @param {Object} booking  - ServiceBooking document (populated or plain)
 * @param {"h24"|"h1"|"min15"} type - Reminder type
 * @param {Object} io - Socket.IO instance
 */
export const sendScheduledReminder = async (booking, type, io) => {
    try {
        const technicianProfileId = booking.technicianId?.toString?.() || booking.technicianId;
        if (!technicianProfileId) return { success: false, reason: "No technician assigned" };

        // Resolve technician's user record for SMS
        const techProfile = await TechnicianProfile.findById(technicianProfileId)
            .select("userId")
            .populate("userId", "fname mobileNumber");

        const techName = techProfile?.userId?.fname || "Technician";
        const techPhone = techProfile?.userId?.mobileNumber || null;

        // Compose message based on type
        const scheduledDate = formatReminderScheduleTime(booking);

        const messages = {
            h24: { title: "⏰ Reminder: Job Tomorrow", body: `Hi ${techName}, you have a scheduled job tomorrow at ${scheduledDate}. Please be prepared!` },
            h1: { title: "🔔 Job in 1 Hour", body: `Hi ${techName}, your job starts in 1 hour at ${scheduledDate}. Head out soon!` },
            min15: { title: "🚀 Job Starts in 15 Minutes!", body: `Hi ${techName}, your job starts in 15 minutes. Navigate to customer location now.` },
            enforceOTW: { title: "🚀 Action Required: Start Travel", body: `Hi ${techName}, your job starts at ${scheduledDate}. Please click 'On the Way' within 5 minutes or the job will be unassigned.` },
        };

        const msg = messages[type];
        if (!msg) return { success: false, reason: "Unknown reminder type" };

        // 1️⃣ Push Notification (high-priority so background/closed apps receive it immediately)
        await sendPushNotification(technicianProfileId, {
            title: msg.title,
            body: msg.body,
            data: { type: `reminder_${type}`, bookingId: booking._id.toString(), eventType: "BOOKING_REMINDER" },
        }, { priority: "high", channelId: "righttouch_job_offers" });

        // 2️⃣ Socket notification
        if (io) {
            sendSocketNotification(io, technicianProfileId, SOCKET_EVENTS.BOOKING_REMINDER, {
                type,
                bookingId: booking._id,
                scheduledAt: booking.scheduledAt,
                message: msg.body,
            });
        }

        // 2️⃣b Customer 1-hour reminder (both customer and technician receive it)
        if (type === "h1" && booking.customerId) {
            try {
                const { getReminderConfig } = await import("./companyProfile.js");
                const cfg = await getReminderConfig();
                if (cfg.enableCustomerReminder !== false) {
                    const customerMsg = {
                        title: "⏰ Reminder: Technician Arriving Soon",
                        body: `Your technician ${techName} is scheduled to arrive within 1 hour (${scheduledDate}).`,
                    };
                    await sendPushNotification(booking.customerId.toString(), {
                        title: customerMsg.title,
                        body: customerMsg.body,
                        data: {
                            type: "reminder_h1",
                            eventType: "BOOKING_REMINDER",
                            bookingId: booking._id.toString(),
                        },
                    }, { recipientType: "customer", priority: "high" });
                    if (io) {
                        io.to(`customer_${booking.customerId}`).emit("booking_reminder", {
                            type: "h1",
                            bookingId: booking._id.toString(),
                            scheduledAt: booking.scheduledAt,
                            message: customerMsg.body,
                        });
                    }
                }
            } catch (custErr) {
                console.warn(`⚠️ Customer h1 reminder failed for booking ${booking._id}:`, custErr?.message);
            }
        }

        // 3️⃣ SMS (only for 1h and 15min reminders where urgency is high)
        if (techPhone && (type === "h1" || type === "min15")) {
            try {
                await sendSms(techPhone, msg.body);
            } catch (smsErr) {
                console.warn(`⚠️ SMS failed for tech ${technicianProfileId}:`, smsErr.message);
            }
        }

        console.log(`✅ [REMINDER:${type.toUpperCase()}] Sent to technician ${technicianProfileId} for booking ${booking._id}`);
        return { success: true };
    } catch (err) {
        console.error(`❌ sendScheduledReminder error:`, err.message);
        return { success: false, error: err.message };
    }
};

/**
 * Notify customer that their booking was re-broadcast (technician no-show).
 *
 * @param {Object} booking - ServiceBooking document
 * @param {Object} io - Socket.IO instance
 */
export const notifyCustomerOfRebroadcast = async (booking, io) => {
    try {
        const customerId = booking.customerId?.toString?.() || booking.customerId;
        if (!customerId) return;

        const message = "Your previous technician couldn't make it on time. We're finding you a new technician right away!";

        // Socket notification to customer
        if (io) {
            io.to(`customer_${customerId}`).emit(SOCKET_EVENTS.BOOKING_REBROADCAST, {
                bookingId: booking._id,
                message,
                timestamp: new Date(),
            });
        }

        // SMS to customer (best effort)
        try {
            const customer = await User.findById(customerId).select("mobileNumber fname");
            if (customer?.mobileNumber) {
                await sendSms(customer.mobileNumber, `RightTouch: ${message}`);
            }
        } catch (smsErr) {
            console.warn(`⚠️ Customer SMS failed:`, smsErr.message);
        }

        console.log(`✅ Customer ${customerId} notified of re-broadcast for booking ${booking._id}`);
    } catch (err) {
        console.error(`❌ notifyCustomerOfRebroadcast error:`, err.message);
    }
};
