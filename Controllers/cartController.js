import Cart from "../Schemas/Cart.js";
import Service from "../Schemas/Service.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Address from "../Schemas/Address.js";
import User from "../Schemas/User.js";
import JobBroadcast from "../Schemas/TechnicianBroadcast.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import mongoose from "mongoose";
import { matchAndBroadcastBooking } from "../Utils/technicianMatching.js";
import { resolveUserLocation } from "../Utils/resolveUserLocation.js";
import { ensureCustomer } from "../Utils/ensureCustomer.js";
import { resolveDistrictAndZoneFromCoordinates } from "../Utils/resolveZoneFromCoordinates.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import { paiseToRupees, toPaise, isPayableTotalPaise } from "../Utils/money.js";
import {
  resolveScheduleInput,
  buildServiceBookingDoc,
  createBookingAndOutbox,
  resolveBookingIdempotencyKey,
  isDuplicateKeyError,
} from "../Utils/bookingService.js";
import { prepareScheduledBooking } from "../Services/slotCapacityService.js";
import {
    checkInstantAvailability,
    buildInstantUnavailableResponse,
} from "../Services/instantAvailabilityService.js";
import { resolveCartItemSchedule } from "../Utils/scheduleIntent.js";
import {
  validateScheduledAtUtc,
  validateSlot,
  scheduleBookingWindow,
  BUSINESS_TIMEZONE,
  formatBusinessTime24h,
  localDateInBusinessTimezone,
  generateScheduleDays,
  generateTimeSlots,
  getScheduleDaysCount,
} from "../Utils/slots.js";
import { refreshSlotConfigIfStale } from "../Utils/slotConfig.js";
import { getScheduledPoolConfig } from "../Utils/scheduledPoolConfig.js";
import { coerceTipAmountPaise, sanitizeTipPaise } from "../Utils/tip.js";
import { getGstConfig, getGstPercentage, refreshGstConfigIfStale } from "../Utils/gstConfig.js";
import {
    aggregatePriceBreakdowns,
    buildCartLinePriceBreakdown,
    buildPriceBreakdownFromSnapshot,
    serializeServiceForRole,
} from "../Utils/priceBreakdown.js";

const formatCartItemWithBreakdown = ({ cartItem, service = null, gstPercentage = null, gstConfig = null }) => {
    const raw = cartItem?.toObject ? cartItem.toObject() : { ...(cartItem || {}) };
    const resolvedService =
        service && typeof service === "object" && service._id
            ? service
            : raw.itemId && typeof raw.itemId === "object" && raw.itemId._id
                ? raw.itemId
                : null;
    const safeItem = resolvedService ? serializeServiceForRole(resolvedService, "Customer") : null;
    const resolvedConfig = gstConfig || getGstConfig();
    const resolvedGstPercentage =
        gstPercentage !== undefined && gstPercentage !== null
            ? gstPercentage
            : resolvedConfig.gstPercentage;
    const priceBreakdown = buildCartLinePriceBreakdown({
        service: resolvedService || {},
        quantity: raw.quantity || 1,
        tipAmountPaise: sanitizeTipPaise(raw.tipAmountPaise),
        gstPercentage: resolvedGstPercentage,
        gstConfig: resolvedConfig,
    });
    return {
        ...raw,
        itemId: resolvedService?._id || raw.itemId,
        item: safeItem,
        unitPrice: priceBreakdown.unitPrice,
        price: priceBreakdown.unitPrice,
        exactPriceWithGst: priceBreakdown.exactPriceWithGst,
        priceBreakdown,
        split: priceBreakdown.split,
    };
};




const toFiniteNumber = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === "string" && v.trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};


const normalizeAddressId = (v) => {
    if (typeof v !== "string") return null;
    const trimmed = v.trim();
    return trimmed === "" || trimmed === "null" || trimmed === "undefined" ? null : trimmed;
};

const buildCheckoutReplay = async (res, bookings) => {
    const services = await Service.find({ _id: { $in: bookings.map((b) => b.serviceId) } })
        .select("serviceName")
        .lean();
    const serviceNameById = new Map(services.map((s) => [String(s._id), s.serviceName]));
    const serviceBookings = bookings.map((b) => ({
        bookingId: b._id,
        serviceId: b.serviceId,
        serviceName: serviceNameById.get(String(b.serviceId)) || null,
        quantity: 1,
        baseAmount: b.baseAmount,
        status: b.status,
        priceBreakdown: buildPriceBreakdownFromSnapshot(b.financialSnapshot || {}, {
            variant: "customer",
        }),
    }));
    const totalAmountPaise = bookings.reduce(
        (sum, b) => sum + toPaise(b.financialSnapshot?.totalAmountPaise),
        0
    );
    const firstId = serviceBookings[0]?.bookingId;
    const summary = aggregatePriceBreakdowns(
        serviceBookings.map((booking) => booking.priceBreakdown)
    );
    return res.status(200).json({
        success: true,
        message: "Service booking confirmed successfully",
        result: {
            serviceBookings,
            priceBreakdown: summary,
            summary,
            split: summary.split,
            totalAmountPaise,
            totalAmount: totalAmountPaise / 100,
            _id: firstId,
            bookingId: firstId,
            deduped: true,
        },
        meta: {
            summary,
            split: summary.split,
        },
    });
};

const getErrorMessage = (error) => {
    if (error.code === 11000) {
        return "Item already exists in cart with same ID";
    }
    // Handle Mongoose Validation Errors specifically to show which field failed
    if (error.name === "ValidationError") {
        return Object.values(error.errors)
            .map((err) => err.message)
            .join(", ");
    }
    if (error.statusCode) {
        return error.message;
    }
    // Return the actual error message if possible, for better debugging
    return error.message || "An error occurred. Please try again.";
};

/* ================= ADD TO CART ================= */
export const addToCart = async (req, res) => {
    try {
        ensureCustomer(req);
        const { itemId, itemType, quantity = 1 } = req.body;

        let customerId;
        let targetItemId;
        try {
            customerId = new mongoose.Types.ObjectId(req.user.userId);
            targetItemId = new mongoose.Types.ObjectId(itemId);
        } catch (castError) {
            return res.status(400).json({
                success: false,
                message: "Invalid ID format",
                result: { reason: castError.message },
            });
        }

        if (!itemId || !itemType) {
            return res.status(400).json({
                success: false,
                message: "Item ID and item type are required",
                result: {},
            });
        }

        if (itemType === "product") {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only. Request a product quote instead of adding it to the cart.",
                result: {},
            });
        }

        if (itemType !== "service") {
            return res.status(400).json({
                success: false,
                message: "Invalid item type. Cart supports services only.",
                result: {},
            });
        }

        if (!Number.isInteger(quantity) || quantity <= 0) {
            return res.status(400).json({
                success: false,
                message: "Quantity must be a positive integer",
                result: {},
            });
        }

        // 💝 Optional per-line tip (paise). Only applied when provided so an
        // existing line keeps its tip when the customer increments quantity.
        const tipResult = coerceTipAmountPaise(req.body || {});
        if (!tipResult.ok) {
            return res.status(400).json({
                success: false,
                message: tipResult.error,
                result: {},
            });
        }

        const cartUpdate = {
            $inc: { quantity },
            $set: {
                tipAmountPaise: tipResult.provided ? tipResult.tipAmountPaise : 0,
            },
        };

        // 🚀 OPTIMIZED: One-step add/update with detailed population
        const cartItem = await Cart.findOneAndUpdate(
            { customerId, itemType, itemId: targetItemId },
            cartUpdate,
            {
                new: true,
                runValidators: true,
                upsert: true,
                setDefaultsOnInsert: true
            }
        ).populate({
            path: "itemId",
            model: "Service",
        });

        if (!cartItem) {
            return res.status(500).json({
                success: false,
                message: "Failed to save cart item",
                result: {},
            });
        }

        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const formatted = formatCartItemWithBreakdown({
            cartItem,
            gstPercentage: gstConfig.gstPercentage,
            gstConfig,
        });

        res.status(200).json({
            success: true,
            message: `${itemType} added to cart`,
            result: formatted,
            meta: {
                summary: formatted.priceBreakdown,
                split: formatted.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Add to cart error:", error);
        const statusCode = error.code === 11000 ? 400 : (error.statusCode || 500);
        res.status(statusCode).json({
            success: false,
            message: "Failed to add item to cart",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= GET MY CART ================= */
export const getMyCart = async (req, res) => {
    try {
        ensureCustomer(req);
        const customerId = req.user.userId;

        // Product carts are disabled: the cart is service-only.
        const cartItems = await Cart.find({ customerId, itemType: "service" }).lean();
        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const gstPercentage = gstConfig.gstPercentage;

        if (!cartItems.length) {
            const emptySummary = aggregatePriceBreakdowns([]);
            return res.status(200).json({
                success: true,
                message: "Cart is empty",
                result: [],
                meta: {
                    summary: emptySummary,
                    split: emptySummary.split,
                },
            });
        }

        const serviceIds = cartItems.map((item) => item.itemId);
        const services = await Service.find({ _id: { $in: serviceIds } }).lean();
        const itemMap = Object.fromEntries(services.map((service) => [service._id.toString(), service]));

        const result = cartItems.map((cartItem) =>
            formatCartItemWithBreakdown({
                cartItem,
                service: itemMap[cartItem.itemId.toString()] || null,
                gstPercentage,
                gstConfig,
            })
        );
        const summary = aggregatePriceBreakdowns(result.map((item) => item.priceBreakdown));

        res.status(200).json({
            success: true,
            message: "Cart fetched successfully",
            result,
            meta: {
                summary,
                split: summary.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Get my cart error:", error);
        res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to fetch cart",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= UPDATE CART ITEM ================= */
export const updateCartItem = async (req, res) => {
    try {
        ensureCustomer(req);
        const { itemId, itemType, quantity } = req.body;
        const customerId = req.user.userId;

        if (!itemId || !itemType || quantity === undefined) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        const tipResult = coerceTipAmountPaise(req.body || {});
        if (!tipResult.ok) {
            return res.status(400).json({ success: false, message: tipResult.error, result: {} });
        }

        if (itemType === "product" && quantity > 0) {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only and cannot be updated in the cart.",
                result: {},
            });
        }

        if (quantity <= 0) {
            await Cart.findOneAndDelete({ customerId, itemType, itemId });
            return res.status(200).json({ success: true, message: "Item removed", result: { deleted: true, itemId } });
        }

        const updateFields = { quantity };
        if (tipResult.provided) updateFields.tipAmountPaise = tipResult.tipAmountPaise;

        // 🚀 ATOMIC & POPULATED: Return full details for instant UI update
        const cartItem = await Cart.findOneAndUpdate(
            { customerId, itemType, itemId },
            updateFields,
            { new: true, runValidators: true }
        ).populate({
            path: "itemId",
            model: "Service",
        }).lean();

        if (!cartItem) {
            return res.status(404).json({ success: false, message: "Cart item not found" });
        }

        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const formatted = formatCartItemWithBreakdown({
            cartItem,
            gstPercentage: gstConfig.gstPercentage,
            gstConfig,
        });

        res.status(200).json({
            success: true,
            message: "Cart item updated",
            result: formatted,
            meta: {
                summary: formatted.priceBreakdown,
                split: formatted.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Update cart item error:", error);
        res.status(500).json({ success: false, message: "Update failed" });
    }
};

/* ================= GET CART BY ID ================= */
export const getCartById = async (req, res) => {
    try {
        ensureCustomer(req);
        const { id } = req.params;
        const customerId = req.user.userId;

        const cartItem = await Cart.findOne({ _id: id, customerId });

        if (!cartItem) {
            return res.status(404).json({
                success: false,
                message: "Cart item not found",
                result: {},
            });
        }

        if (cartItem.itemType === "product") {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only and are not available in the cart.",
                result: {},
            });
        }

        // Populate the item (uses populate; keeps response shape the same)
        await cartItem.populate({ path: "itemId", model: "Service" });

        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const formatted = formatCartItemWithBreakdown({
            cartItem,
            gstPercentage: gstConfig.gstPercentage,
            gstConfig,
        });

        res.status(200).json({
            success: true,
            message: "Cart item fetched",
            result: formatted,
            meta: {
                summary: formatted.priceBreakdown,
                split: formatted.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Get cart by id error:", error);
        res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to fetch cart item",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= GET CART BY ID (UNRESTRICTED) ================= */
export const getCartByIdUnrestricted = async (req, res) => {
    try {
        const { id } = req.params;

        const cartItem = await Cart.findById(id);

        if (!cartItem) {
            return res.status(404).json({
                success: false,
                message: "Cart item not found",
                result: {},
            });
        }

        // 🔒 Ownership — a user may only read their OWN cart item
        if (
            req.user?.userId &&
            cartItem.customerId &&
            String(cartItem.customerId) !== String(req.user.userId)
        ) {
            return res.status(403).json({
                success: false,
                message: "Access denied",
                result: {},
            });
        }

        if (cartItem.itemType === "product") {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only and are not available in the cart.",
                result: {},
            });
        }

        // Populate the item (uses populate; keeps response shape the same)
        await cartItem.populate({ path: "itemId", model: "Service" });

        const obj = cartItem.toObject();
        const isPopulated = obj.itemId && typeof obj.itemId === "object" && obj.itemId._id;
        const item = isPopulated ? obj.itemId : null;

        res.status(200).json({
            success: true,
            message: "Cart item fetched",
            result: {
                ...obj,
                itemId: isPopulated ? obj.itemId._id : obj.itemId,
                item,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Get cart by id unrestricted error:", error);
        res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to fetch cart item",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= UPDATE CART BY ID ================= */
export const updateCartById = async (req, res) => {
    try {
        ensureCustomer(req);
        const { id } = req.params;
        const { quantity } = req.body;
        const customerId = req.user.userId;

        if (quantity == null) {
            return res.status(400).json({
                success: false,
                message: "Quantity is required",
                result: {},
            });
        }

        if (!Number.isInteger(quantity)) {
            return res.status(400).json({
                success: false,
                message: "Quantity must be an integer",
                result: {},
            });
        }

        const tipResult = coerceTipAmountPaise(req.body || {});
        if (!tipResult.ok) {
            return res.status(400).json({ success: false, message: tipResult.error, result: {} });
        }

        if (quantity <= 0) {
            // Remove the item
            const deletedItem = await Cart.findOneAndDelete({ _id: id, customerId });
            if (!deletedItem) {
                return res.status(404).json({
                    success: false,
                    message: "Cart item not found",
                    result: {},
                });
            }
            return res.status(200).json({
                success: true,
                message: "Cart item removed",
                result: {},
            });
        }

        const existing = await Cart.findOne({ _id: id, customerId }).select("itemType").lean();
        if (!existing) {
            return res.status(404).json({ success: false, message: "Cart item not found" });
        }
        if (existing.itemType === "product") {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only and cannot be updated in the cart.",
                result: {},
            });
        }

        const updateFields = { quantity };
        if (tipResult.provided) updateFields.tipAmountPaise = tipResult.tipAmountPaise;

        // 🚀 SCALABILITY: Populate and return lean object for speed
        const cartItem = await Cart.findOneAndUpdate(
            { _id: id, customerId },
            updateFields,
            { new: true, runValidators: true }
        ).populate({ path: "itemId", model: "Service" });

        if (!cartItem) {
            return res.status(404).json({ success: false, message: "Cart item not found" });
        }

        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const formatted = formatCartItemWithBreakdown({
            cartItem,
            gstPercentage: gstConfig.gstPercentage,
            gstConfig,
        });

        res.status(200).json({
            success: true,
            message: "Cart item updated",
            result: formatted,
            meta: {
                summary: formatted.priceBreakdown,
                split: formatted.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Update cart by id error:", error);
        res.status(500).json({ success: false, message: "Update failed" });
    }
};

/* ================= SET CART ITEM SCHEDULE ================= */
// Helper to parse timeSlot range ("02:00 PM - 03:00 PM") or time string ("14:00", "02:00 PM") into HH:MM
const parseTimeString = (timeInput) => {
    if (!timeInput || typeof timeInput !== "string") return null;
    let str = timeInput.trim();

    if (str.includes("-")) {
        str = str.split("-")[0].trim();
    }

    const match12 = str.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (match12) {
        let hours = parseInt(match12[1], 10);
        const minutes = match12[2];
        const ampm = match12[3].toUpperCase();
        if (ampm === "PM" && hours < 12) hours += 12;
        if (ampm === "AM" && hours === 12) hours = 0;
        const hh = hours < 10 ? `0${hours}` : `${hours}`;
        return `${hh}:${minutes}`;
    }

    const match24 = str.match(/^(\d{1,2}):(\d{2})$/);
    if (match24) {
        const hours = parseInt(match24[1], 10);
        const minutes = match24[2];
        const hh = hours < 10 ? `0${hours}` : `${hours}`;
        return `${hh}:${minutes}`;
    }

    return null;
};

/**
 * @route   GET /api/user/cart/schedule-slots
 * @desc    Get allowed schedule dates (Tomorrow & Day After Tomorrow) and formatted time slots
 * @access  Private (Auth) / Public
 */
export const getCartScheduleSlots = async (req, res) => {
    try {
        await refreshSlotConfigIfStale();
        const days = generateScheduleDays();
        const timeSlots = generateTimeSlots().map((slot) => ({
            timeSlot: slot.label,
            startTime: slot.value,
            endTime: slot.endTime,
            label: slot.label,
        }));

        const allowedDates = days.map((day) => ({
            label: day.label,
            date: day.date,
            month: day.month,
            dayName: day.dayName,
            bookingDate: day.fullDate,
        }));

        return res.status(200).json({
            success: true,
            message: `Cart schedule slots retrieved successfully (next ${getScheduleDaysCount()} days)`,
            result: {
                allowedDates,
                timeSlots,
                samplePayloadFormat: {
                    itemId: "SAMPLE_ITEM_ID",
                    bookingDate: allowedDates[0]?.bookingDate,
                    timeSlot: timeSlots[0]?.label,
                    faultProblem: "Optional description of issue"
                }
            }
        });
    } catch (error) {
        console.error("❌ getCartScheduleSlots Error:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to retrieve schedule slots",
            result: { error: error.message }
        });
    }
};

export const setCartItemSchedule = async (req, res) => {
    try {
        ensureCustomer(req);
        await refreshSlotConfigIfStale();
        const { itemId, scheduledDate, bookingDate, scheduledTime, timeSlot, scheduledAt, faultProblem, bookingType, clearSchedule } = req.body;
        const itemType = req.body.itemType || "service"; // Default to service
        const customerId = req.user.userId;

        const tipResult = coerceTipAmountPaise(req.body || {});
        if (!tipResult.ok) {
            return res.status(400).json({ success: false, message: tipResult.error, result: {} });
        }

        if (!itemId) {
            return res.status(400).json({
                success: false,
                message: "itemId is required",
                result: {},
            });
        }

        if (itemType === "product") {
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only and cannot be scheduled in the cart.",
                result: {},
            });
        }

        const isResetToInstant =
            clearSchedule === true ||
            (typeof bookingType === "string" && bookingType.trim().toLowerCase() === "instant");

        const effectiveDate = isResetToInstant ? null : (scheduledDate || bookingDate);
        const rawTime = isResetToInstant ? null : (scheduledTime || timeSlot);
        const parsedTime = isResetToInstant ? null : parseTimeString(rawTime);

        // ─── Resolve Time (timezone-safe, same utility as GET /slots) ──────
        let finalScheduledAt = null;
        let scheduledDateLocal = null;
        let scheduledTimeLocal = null;
        let timezone = null;
        if (effectiveDate && parsedTime) {
            const validation = validateSlot(effectiveDate, parsedTime);
            if (!validation.valid) {
                const { from, to } = scheduleBookingWindow();
                return res.status(400).json({
                    success: false,
                    message: validation.error,
                    result: {
                        providedDate: effectiveDate,
                        allowed: [from.toISOString().split("T")[0], to.toISOString().split("T")[0]],
                    },
                });
            }
            finalScheduledAt = validation.scheduledAt;
            timezone = BUSINESS_TIMEZONE;
            const local = formatBusinessTime24h(finalScheduledAt);
            scheduledDateLocal = localDateInBusinessTimezone(finalScheduledAt);
            scheduledTimeLocal = `${local.hours}:${local.minutes}`;
        } else if (!isResetToInstant && scheduledAt) {
            finalScheduledAt = new Date(scheduledAt);
        }

        // If neither time provided, and we're not just clearing it, error
        if (!isResetToInstant && !finalScheduledAt && (effectiveDate || rawTime || scheduledAt)) {
            return res.status(400).json({ success: false, message: "Invalid date/time format provided", result: {} });
        }


        const updateData = {};
        if (isResetToInstant) {
            updateData.scheduledAt = null;
            updateData.scheduledDate = null;
            updateData.scheduledTime = null;
            updateData.timezone = null;
        } else if (finalScheduledAt) {
            updateData.scheduledAt = finalScheduledAt;
            updateData.scheduledDate = scheduledDateLocal || effectiveDate;
            updateData.scheduledTime = scheduledTimeLocal || parsedTime;
            updateData.timezone = timezone;
        }
        if (faultProblem !== undefined) {
            if (faultProblem === null) {
                updateData.faultProblem = null;
            } else if (typeof faultProblem === "string") {
                updateData.faultProblem = faultProblem.trim() || null;
            }
        }
        if (tipResult.provided) updateData.tipAmountPaise = tipResult.tipAmountPaise;

        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({
                success: false,
                message: "No schedule, tip or fault data provided",
                result: {},
            });
        }

        const populateItem = {
            path: "itemId",
            model: "Service",
        };

        // Primary contract: `itemId` is the Service _id (the value stored in
        // Cart.itemId). Always scoped to the authenticated customer.
        let cartItem = await Cart.findOneAndUpdate(
            { customerId, itemType, itemId },
            updateData,
            { new: true, runValidators: true }
        ).populate(populateItem).lean();

        // Compatibility fallback: some clients send the Cart document _id.
        // Accept it too so scheduling never silently fails and checkout
        // doesn't fall back to instant. Ownership is still enforced via
        // customerId + itemType.
        if (!cartItem && mongoose.Types.ObjectId.isValid(itemId)) {
            cartItem = await Cart.findOneAndUpdate(
                { _id: itemId, customerId, itemType },
                updateData,
                { new: true, runValidators: true }
            ).populate(populateItem).lean();
        }

        if (!cartItem) {
            return res.status(404).json({
                success: false,
                message: "Cart item not found. Add to cart first.",
                result: {},
            });
        }

        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const formatted = formatCartItemWithBreakdown({
            cartItem,
            gstPercentage: gstConfig.gstPercentage,
            gstConfig,
        });

        res.status(200).json({
            success: true,
            message: "Schedule updated",
            result: formatted,
            meta: {
                summary: formatted.priceBreakdown,
                split: formatted.split,
            },
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Set cart item schedule error:", error);
        res.status(500).json({ success: false, message: "Scheduling failed" });
    }
};

/* ================= REMOVE FROM CART ================= */
export const removeFromCart = async (req, res) => {
    try {
        ensureCustomer(req);
        const { id } = req.params;
        const customerId = req.user.userId;

        const cartItem = await Cart.findOneAndDelete({ _id: id, customerId });

        if (!cartItem) {
            return res.status(404).json({
                success: false,
                message: "Cart item not found",
                result: {},
            });
        }

        res.status(200).json({
            success: true,
            message: "Item removed from cart",
            result: {},
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Remove from cart error:", error);
        res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to remove item from cart",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= REMOVE FROM CART (UNRESTRICTED) ================= */
export const removeFromCartUnrestricted = async (req, res) => {
    try {
        const { id } = req.params;

        const cartItem = await Cart.findById(id);

        if (!cartItem) {
            return res.status(404).json({
                success: false,
                message: "Cart item not found",
                result: {},
            });
        }

        // 🔒 Ownership — a user may only delete their OWN cart item
        if (
            req.user?.userId &&
            cartItem.customerId &&
            String(cartItem.customerId) !== String(req.user.userId)
        ) {
            return res.status(403).json({
                success: false,
                message: "Access denied",
                result: {},
            });
        }

        await Cart.findByIdAndDelete(id);

        res.status(200).json({
            success: true,
            message: "Item removed from cart",
            result: {},
        });
    } catch (error) {
        if (res.headersSent) return;
        console.error("Remove from cart unrestricted error:", error);
        res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to remove item from cart",
            result: { reason: getErrorMessage(error) },
        });
    }
};

/* ================= CHECKOUT (WITH TRANSACTION & VALIDATION) ================= */
export const checkout = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    const checkoutKeys = [];
    let preparedBookings = [];

    try {
        ensureCustomer(req);
        await refreshSlotConfigIfStale();
        // Read the global inclusive GST rate ONCE for the whole checkout and
        // snapshot it onto every booking created in this transaction.
        await refreshGstConfigIfStale();
        const gstConfig = getGstConfig();
        const gstPercentage = gstConfig.gstPercentage;
        const customerId = req.user.userId;

        // Optional safety: ensure user still exists
        if (!req.user) {
            await session.abortTransaction();
            return res.status(404).json({
                success: false,
                message: "User not found",
                result: {},
            });
        }
        // Check for required user fields - REMOVED to allow ad-hoc checkout with provided name/phone
        // Logical validation happens later with derivedName/derivedPhone

        const productCartItem = await Cart.findOne({ customerId, itemType: "product" })
            .select("_id itemId")
            .session(session)
            .lean();
        if (productCartItem) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                code: "PRODUCT_CART_DISABLED",
                message: "Products are quotation-only. Remove product items from your cart and request a quote instead.",
                result: { cartItemId: productCartItem._id, itemId: productCartItem.itemId },
            });
        }

        const addressId = normalizeAddressId(req.body?.addressId);

        // Check for nested address object (Frontend sends this)
        const addressPayload = req.body?.address || req.body || {};

        const addressLineInput = typeof addressPayload.addressLine === "string" ? addressPayload.addressLine.trim() : "";
        const cityInput = typeof addressPayload.city === "string" ? addressPayload.city.trim() : undefined;
        const stateInput = typeof addressPayload.state === "string" ? addressPayload.state.trim() : undefined;
        const pincodeInput = typeof addressPayload.pincode === "string" ? addressPayload.pincode.trim() : undefined;

        // Support both top-level lat/lng and nested location { latitude, longitude } and address.latitude
        const latInput =
            toFiniteNumber(addressPayload.latitude) ??
            toFiniteNumber(addressPayload.location?.latitude) ??
            toFiniteNumber(req.body?.latitude);

        const lngInput =
            toFiniteNumber(addressPayload.longitude) ??
            toFiniteNumber(addressPayload.location?.longitude) ??
            toFiniteNumber(req.body?.longitude);

        // Validate address provided
        const hasCoords = latInput !== null && lngInput !== null;
        const hasAnyAddressInput = Boolean(addressId) || Boolean(addressLineInput) || hasCoords;
        if (!hasAnyAddressInput) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                message: "Provide either addressId or addressLine or latitude/longitude",
                result: {},
            });
        }

        // ─── Resolve checkout timing ───────────────────────────────
        const now = new Date();

        // 🔁 Decision Logic: Address ID vs Current Location (Automated locationType)
        let resolvedLocation;
        try {
            // Automatically determine locationType if not provided
            let locType = req.body.locationType;
            if (addressId) {
                locType = "saved";
            } else if (latInput !== null && lngInput !== null) {
                locType = "gps";
            }

            resolvedLocation = await resolveUserLocation({
                locationType: locType || "gps",
                addressId: addressId,
                latitude: latInput,
                longitude: lngInput,
                userId: customerId,
            });
        } catch (locErr) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                message: locErr.message,
                result: {},
            });
        }

        // 🏘 ZONE & DISTRICT RESOLUTION — strict: include inactive zones so a
        // deactivated zone BLOCKS checkout instead of falling back to district.
        let resolvedZoneId = null;
        let resolvedDistrictId = null;
        let resolvedZoneActive = null;
        if (resolvedLocation.latitude && resolvedLocation.longitude) {
            const { district, zone } = await resolveDistrictAndZoneFromCoordinates(
                resolvedLocation.latitude,
                resolvedLocation.longitude,
                { includeInactiveZone: true }
            );
            if (zone) {
                resolvedZoneId = zone._id;
                resolvedZoneActive = zone.active !== false;
                if (resolvedZoneActive === false) {
                    await session.abortTransaction();
                    return res.status(400).json({
                        success: false,
                        code: "SERVICE_NOT_AVAILABLE",
                        message: "Services are currently unavailable in your area (zone deactivated)",
                        result: { zoneId: zone._id, reason: "ZONE_INACTIVE" },
                    });
                }
            }
            if (district?._id) resolvedDistrictId = district._id;
            // FINAL RULE: booking address must resolve to BOTH District AND Zone.
            // No zone (outside all zone polygons) → block, no district fallback.
            if (!resolvedZoneId || !resolvedDistrictId) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    code: "SERVICE_NOT_AVAILABLE",
                    message: "Service unavailable in this area. This service is currently not available at the selected address.",
                    result: { reason: !resolvedZoneId ? "ZONE_REQUIRED" : "DISTRICT_REQUIRED" },
                });
            }
            // Parent-link guard: zone must belong to the geo district.
            if (zone && district && String(zone.operationalCityId) !== String(district._id)) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    code: "SERVICE_NOT_AVAILABLE",
                    message: "Service unavailable in this area. This service is currently not available at the selected address.",
                    result: { reason: "ZONE_DISTRICT_MISMATCH" },
                });
            }
        } else {
            // STRICT: booking requires a resolvable address location.
            // Saved addresses without coordinates cannot be zone-resolved,
            // so block instead of bypassing geo restrictions.
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                code: "SERVICE_NOT_AVAILABLE",
                message: "Service unavailable in this area. This service is currently not available at the selected address.",
                result: { reason: "LOCATION_REQUIRED" },
            });
        }

        // Address Snapshot for both Products and Services
        const addressSnapshot = resolvedLocation.addressSnapshot;

        // Legacy support: ensure some address text exists
        if (!addressSnapshot.addressLine) {
            addressSnapshot.addressLine = "Pinned Location";
        }

        // Validate that name and phone exist (required for booking)
        if (!addressSnapshot.name || !addressSnapshot.phone) {
            // Fetch user profile as fallback if name/phone still missing
            const userProfile = await User.findById(customerId).select("fname lname mobileNumber").session(session);

            if (!addressSnapshot.name && userProfile) {
                addressSnapshot.name = [userProfile.fname, userProfile.lname].filter(Boolean).join(" ").trim();
            }

            if (!addressSnapshot.phone && userProfile?.mobileNumber) {
                addressSnapshot.phone = userProfile.mobileNumber;
            }

            // Final validation: name and phone MUST exist for booking
            if (!addressSnapshot.name || !addressSnapshot.phone) {
                const error = new Error("Complete profile with name and phone required for booking");
                error.statusCode = 400;
                throw error;
            }
        }

        // Get all service cart items for the user (product carts are disabled)
        const cartItems = await Cart.find({ customerId, itemType: "service" }).session(session);

        if (cartItems.length === 0) {
            const rawExplicitKey =
                req?.get?.("Idempotency-Key") ??
                req?.headers?.["idempotency-key"] ??
                req?.body?.idempotencyKey ??
                null;
            if (rawExplicitKey !== null && rawExplicitKey !== undefined && String(rawExplicitKey).trim()) {
                const prefix = `cart-checkout:${customerId}:${String(rawExplicitKey).trim()}:`;
                const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const existingReplay = await ServiceBooking.find({
                    customerId,
                    idempotencyKey: { $regex: `^${escaped}` },
                }).session(session);
                if (existingReplay.length > 0) {
                    await session.abortTransaction();
                    return buildCheckoutReplay(res, existingReplay);
                }
            }
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                message: "Cart is empty",
                result: {},
            });
        }

        // 🔒 VALIDATE: Remove deleted/inactive items and check for price changes/invalid schedules
        const validServiceItems = [];
        const removedItems = [];
        const invalidSchedules = [];

        for (const cartItem of cartItems) {
            if (cartItem.itemType === "service") {
                const service = await Service.findById(cartItem.itemId).session(session);
                if (!service || !service.isActive) {
                    await Cart.findOneAndDelete({ _id: cartItem._id, customerId }).session(session);
                    removedItems.push({ id: cartItem.itemId, name: service?.serviceName || "Unknown Service", type: "service", reason: "not found or inactive" });
                } else {
                    // Check if schedule is in the past or invalid window (timezone-safe)
                    if (cartItem.scheduledAt) {
                        const itemCheck = validateScheduledAtUtc(new Date(cartItem.scheduledAt), { now });
                        if (!itemCheck.valid) {
                            invalidSchedules.push({
                                id: cartItem.itemId,
                                name: service.serviceName,
                                currentSchedule: new Date(cartItem.scheduledAt).toLocaleString("en-IN", {
                                    day: "2-digit", month: "short", year: "numeric",
                                    hour: "2-digit", minute: "2-digit", hour12: true
                                })
                            });
                        }
                    }
                    validServiceItems.push(cartItem);
                }
            }
        }

        // 🔒 Block checkout if items were removed or have invalid schedules
        if (removedItems.length > 0 || invalidSchedules.length > 0) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                message: invalidSchedules.length > 0
                    ? "Some items in your cart have outdated schedules. Please refresh your selected date/time."
                    : "Some items in your cart are no longer available.",
                result: { removedItems, invalidSchedules },
            });
        }

        if (validServiceItems.length === 0) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                message: "No valid items in cart",
                result: {},
            });
        }

        // Resolve top-level schedule intent once. Per-item schedules stay
        // authoritative; a valid top-level schedule fills only items that do
        // not have their own date/time. This keeps older clients from
        // silently creating instant bookings for a scheduled checkout.
        const topLevelSchedule = resolveScheduleInput(req.body, { now });
        const requestedSchedule =
            topLevelSchedule.scheduleIntent === true ||
            topLevelSchedule.bookingType === "schedule";

        const itemHasSchedule = (item) =>
            Boolean(item.scheduledAt || (item.scheduledDate && item.scheduledTime));

        const unscheduledItems = validServiceItems.filter((item) => !itemHasSchedule(item));
        const fallbackSchedule =
            topLevelSchedule.bookingType === "schedule" && !topLevelSchedule.error
                ? topLevelSchedule
                : null;

        if (requestedSchedule && unscheduledItems.length > 0 && !fallbackSchedule) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                code: topLevelSchedule.errorCode || "SCHEDULE_SELECTION_REQUIRED",
                message:
                    topLevelSchedule.error ||
                    "Select a valid date and time for this service before scheduling checkout.",
                result: {
                    unscheduledItems: unscheduledItems.map((item) => ({
                        cartItemId: item._id,
                        itemId: item.itemId,
                    })),
                },
            });
        }

        const checkoutTipResult = coerceTipAmountPaise(req.body || {});
        if (!checkoutTipResult.ok) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                code: "INVALID_TIP",
                message: checkoutTipResult.error,
                result: {},
            });
        }

        const cartTipSumPaise = validServiceItems.reduce(
            (sum, item) => sum + sanitizeTipPaise(item?.tipAmountPaise),
            0
        );
        if (
            cartTipSumPaise > 0 &&
            checkoutTipResult.provided &&
            checkoutTipResult.tipAmountPaise > 0 &&
            cartTipSumPaise !== checkoutTipResult.tipAmountPaise
        ) {
            await session.abortTransaction();
            return res.status(400).json({
                success: false,
                code: "CONFLICTING_TIP",
                message: `Conflicting tip values: cart lines store ${cartTipSumPaise} paise while checkout body passed ${checkoutTipResult.tipAmountPaise} paise.`,
                result: {},
            });
        }

        // Multi-service policy: per-line tipAmountPaise is authoritative when present;
        // an explicit cart-level fallback tip attaches strictly ONCE to index === 0
        // when all cart lines currently carry 0 tip (never duplicated across lines).
        const effectiveTipPaiseFor = (cartItem, index) => {
            if (cartTipSumPaise > 0) return sanitizeTipPaise(cartItem?.tipAmountPaise);
            if (index === 0 && checkoutTipResult.provided && checkoutTipResult.tipAmountPaise > 0) {
                return checkoutTipResult.tipAmountPaise;
            }
            return 0;
        };

        const effectiveScheduleFor = (cartItem) =>
            resolveCartItemSchedule(cartItem, { now, fallbackSchedule });
        const faultProblemFor = (cartItem) =>
            typeof cartItem?.faultProblem === "string" && cartItem.faultProblem.trim()
                ? cartItem.faultProblem.trim()
                : null;

        for (let index = 0; index < validServiceItems.length; index += 1) {
            const cartItem = validServiceItems[index];
            const effectiveSchedule = effectiveScheduleFor(cartItem);
            if (effectiveSchedule.error) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    code: "INVALID_SCHEDULE",
                    message: effectiveSchedule.error,
                    result: {},
                });
            }
            checkoutKeys.push(
                resolveBookingIdempotencyKey({
                    req,
                    scope: "cart-checkout",
                    customerId: String(customerId),
                    suffix: String(cartItem._id),
                    fingerprint: {
                        serviceId: String(cartItem.itemId),
                        bookingType: effectiveSchedule.bookingType,
                        scheduledAt: effectiveSchedule.scheduledAt
                            ? new Date(effectiveSchedule.scheduledAt).toISOString()
                            : null,
                        slotKey: effectiveSchedule.slotKey || null,
                        scheduledDate:
                            cartItem.scheduledDate || effectiveSchedule.scheduledDateLocal || null,
                        scheduledTime:
                            cartItem.scheduledTime || effectiveSchedule.scheduledTimeLocal || null,
                        faultProblem: faultProblemFor(cartItem),
                        quantity: cartItem.quantity || 1,
                        tipAmountPaise: effectiveTipPaiseFor(cartItem, index),
                        addressId: resolvedLocation.addressId
                            ? String(resolvedLocation.addressId)
                            : null,
                        latitude: resolvedLocation.latitude,
                        longitude: resolvedLocation.longitude,
                    },
                })
            );
        }

        const existingBookings = await ServiceBooking.find({
            idempotencyKey: { $in: checkoutKeys },
        }).session(session);
        const existingByKey = new Map(
            existingBookings.map((booking) => [booking.idempotencyKey, booking])
        );

        if (existingBookings.length === checkoutKeys.length) {
            await Cart.deleteMany({ customerId }).session(session);
            await session.commitTransaction();
            return buildCheckoutReplay(res, existingBookings);
        }

        const bookingResults = {
            address: {
                _id: addressSnapshot._id,
                name: addressSnapshot.name,
                phone: addressSnapshot.phone,
                addressLine: addressSnapshot.addressLine,
                city: addressSnapshot.city,
                state: addressSnapshot.state,
                pincode: addressSnapshot.pincode,
                latitude: addressSnapshot.latitude,
                longitude: addressSnapshot.longitude,
            },
            serviceBookings: [],
            totalAmount: 0,
            totalAmountPaise: 0,
        };

        // Recompute live service breakdowns before creating bookings and reject stale client totals.
        const liveServiceIds = validServiceItems.map((i) => i.itemId);
        const liveServiceDocs = await Service.find({ _id: { $in: liveServiceIds } }).session(session);
        const liveServiceMap = new Map(liveServiceDocs.map((s) => [String(s._id), s]));
        const recomputedBreakdowns = [];
        for (let index = 0; index < validServiceItems.length; index += 1) {
            const cartItem = validServiceItems[index];
            const svc = liveServiceMap.get(String(cartItem.itemId));
            if (!svc || !svc.isActive) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    message: "Service is not active",
                    result: {},
                });
            }
            recomputedBreakdowns.push(
                buildCartLinePriceBreakdown({
                    service: svc,
                    quantity: cartItem.quantity || 1,
                    tipAmountPaise: effectiveTipPaiseFor(cartItem, index),
                    gstPercentage,
                    gstConfig,
                })
            );
        }
        const recomputedSummary = aggregatePriceBreakdowns(recomputedBreakdowns);
        const expectedTotalInput = req.body?.expectedTotalPaise ?? req.body?.expectedSummaryTotalPaise;
        if (expectedTotalInput !== undefined && expectedTotalInput !== null && expectedTotalInput !== "") {
            const expectedTotalPaise = Number(expectedTotalInput);
            if (!Number.isFinite(expectedTotalPaise) || Math.round(expectedTotalPaise) !== recomputedSummary.totalAmountPaise) {
                await session.abortTransaction();
                return res.status(409).json({
                    success: false,
                    code: "PRICE_CHANGED",
                    message: "Service prices changed since adding to cart. Review updated cart.",
                    result: {
                        expectedTotalPaise: Number.isFinite(expectedTotalPaise) ? Math.round(expectedTotalPaise) : null,
                        currentTotalPaise: recomputedSummary.totalAmountPaise,
                        summary: recomputedSummary,
                    },
                });
            }
        }

        const serviceBroadcastTasks = [];
        preparedBookings = [];
        const cartGroupId = `cart_${customerId}_${Date.now()}`;

        // Create Service Bookings
        for (let index = 0; index < validServiceItems.length; index += 1) {
            const cartItem = validServiceItems[index];
            const idempotencyKey = checkoutKeys[index];
            const service = await Service.findById(cartItem.itemId).session(session);

            if (!service || !service.isActive) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    message: "Service is not active",
                    result: {},
                });
            }

            // 🏘 SERVICE AVAILABILITY CHECK (Zone & District)
            const { resolveServiceAvailability } = await import("../Services/serviceAvailabilityService.js");
            const avail = await resolveServiceAvailability({
                serviceId: cartItem.itemId,
                districtId: resolvedDistrictId,
                cityZoneId: resolvedZoneId,
            });
            if (!avail.available) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    message: "Service unavailable in this area. This service is currently not available at the selected address.",
                    code: "SERVICE_NOT_AVAILABLE",
                    result: { reason: avail.reason || "SERVICE_NOT_AVAILABLE" },
                });
            }

            // ─── Resolve effective schedule per item (per-item first) ───
            const schedule = effectiveScheduleFor(cartItem);

            if (schedule.error) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    code: "INVALID_SCHEDULE",
                    message: schedule.error,
                    result: {},
                });
            }

            // ⚡ Instant cart lines need live supply before any booking row is
            // created; one unavailable instant line blocks the whole checkout.
            if (schedule.bookingType !== "schedule") {
                const instantAvailability = await checkInstantAvailability({
                    serviceId: cartItem.itemId,
                    latitude: resolvedLocation.latitude,
                    longitude: resolvedLocation.longitude,
                    cityZoneId: resolvedZoneId,
                });
                if (!instantAvailability.available) {
                    await session.abortTransaction();
                    const unavailable = buildInstantUnavailableResponse({
                        serviceId: cartItem.itemId,
                        serviceName: service.serviceName,
                        availability: instantAvailability,
                    });
                    return res.status(409).json({
                        success: false,
                        message: unavailable.message,
                        code: unavailable.code,
                        result: unavailable.result,
                    });
                }
            }

            // 💰 SERVER-SIDE SPLIT — canonical financial snapshot per cart item.
            const doc = await buildServiceBookingDoc({
                service,
                resolvedLocation,
                schedule,
                faultProblem: faultProblemFor(cartItem),
                tipAmountPaise: effectiveTipPaiseFor(cartItem, index),
                gstPercentage,
                gstConfig,
                customerId,
                quantity: cartItem.quantity || 1,
                cityZoneId: resolvedZoneId,
                districtId: resolvedDistrictId,
                scheduledPoolConfig: schedule.bookingType === "schedule"
                    ? await getScheduledPoolConfig()
                    : null,
            });

            // 💸 Fail fast: online payments require a total of ₹0 (free) or at least ₹1.
            const docTotalPaise = toPaise(doc.financialSnapshot?.totalAmountPaise);
            if (!isPayableTotalPaise(docTotalPaise)) {
                await session.abortTransaction();
                return res.status(400).json({
                    success: false,
                    message: `Minimum payable amount is ₹1 (booking total is ₹${(docTotalPaise / 100).toFixed(2)})`,
                    result: {},
                });
            }

            const existingBooking = existingByKey.get(idempotencyKey);
            if (existingBooking) {
                bookingResults.serviceBookings.push({
                    bookingId: existingBooking._id,
                    serviceId: cartItem.itemId,
                    serviceName: service.serviceName,
                    quantity: cartItem.quantity,
                    baseAmount: existingBooking.baseAmount,
                    status: existingBooking.status,
                    priceBreakdown: buildPriceBreakdownFromSnapshot(
                        existingBooking.financialSnapshot || {},
                        { variant: "customer" }
                    ),
                });
                bookingResults.totalAmountPaise += toPaise(existingBooking.financialSnapshot?.totalAmountPaise);
                continue;
            }

            doc.idempotencyKey = idempotencyKey;
            doc.cartGroupId = cartGroupId;

            let booking;
            if (doc.bookingType === "schedule") {
                const prepared = await prepareScheduledBooking({
                    doc,
                    session,
                    latitude: resolvedLocation.latitude,
                    longitude: resolvedLocation.longitude,
                    cartGroupId,
                });
                preparedBookings.push(prepared);
                booking = prepared.booking;
            } else {
                const created = await createBookingAndOutbox({ doc, session });
                booking = created.booking;
            }

            // Always broadcast immediately for both Instant and Scheduled in new flow
            serviceBroadcastTasks.push({ bookingId: booking._id });

            bookingResults.serviceBookings.push({
                bookingId: booking._id,
                serviceId: cartItem.itemId,
                serviceName: service.serviceName,
                quantity: cartItem.quantity,
                baseAmount: doc.baseAmount,
                status: "pending",
                priceBreakdown: buildPriceBreakdownFromSnapshot(doc.financialSnapshot, {
                    variant: "customer",
                }),
            });

            // Accumulate the GST-inclusive, paise-based total from the canonical
            // financial snapshot (base + GST + tip) — NOT the ex-GST baseAmount,
            // so service and product lines reconcile to the same definition.
            bookingResults.totalAmountPaise += toPaise(doc.financialSnapshot?.totalAmountPaise);
        }

        // Clear the cart only after all items are processed successfully
        await Cart.deleteMany({ customerId }).session(session);

        await session.commitTransaction();

        // 7️⃣ Post-Transaction: Broadcast Jobs (Safe & Smart)
        if (serviceBroadcastTasks.length > 0) {
            (async () => {
                for (const task of serviceBroadcastTasks) {
                    await matchAndBroadcastBooking(task.bookingId, req.io);
                }
            })();
        }

        const hasScheduled = bookingResults.serviceBookings.length > 0 && preparedBookings.length > 0;
        const responseMessage = hasScheduled
            ? "Booking placed. Scheduled services are awaiting technician confirmation."
            : "Service booking confirmed successfully";

        const firstId = bookingResults.serviceBookings?.[0]?.bookingId;

        bookingResults.totalAmount = bookingResults.totalAmountPaise / 100;
        const summary = aggregatePriceBreakdowns(
            bookingResults.serviceBookings.map((booking) => booking.priceBreakdown)
        );

        return res.status(200).json({
            success: true,
            message: responseMessage,
            result: {
                ...bookingResults,
                priceBreakdown: summary,
                summary,
                split: summary.split,
                _id: firstId,
                bookingId: firstId,
            },
            meta: {
                summary,
                split: summary.split,
            },
        });
    } catch (error) {
        await session.abortTransaction();
        for (const prepared of preparedBookings || []) {
            if (prepared?.releaseCapacity) await prepared.releaseCapacity();
        }
        console.error("Checkout error:", error);

        if (isDuplicateKeyError(error) && checkoutKeys.length > 0) {
            const existing = await ServiceBooking.find({
                idempotencyKey: { $in: checkoutKeys },
            }).lean();
            if (existing.length === checkoutKeys.length) {
                return buildCheckoutReplay(res, existing);
            }
        }

        const isWriteConflict =
            error?.code === 112 ||
            /WriteConflict|TransientTransactionError/i.test(String(error?.message || ""));
        const statusCode =
            isDuplicateKeyError(error) || isWriteConflict
                ? 409
                : (error?.statusCode || 500);
        res.status(statusCode).json({
            success: false,
            code: error?.code || undefined,
            message: isWriteConflict
                ? "Checkout already in progress. Please retry."
                : error?.code === "SLOT_BUSY"
                    ? error.message
                    : "Checkout failed",
            result: { reason: getErrorMessage(error) },
        });
    } finally {
        session.endSession();
    }
};
