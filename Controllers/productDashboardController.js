import ProductBooking from "../Schemas/ProductBooking.js";
import Product from "../Schemas/Product.js";
import Quotation from "../Schemas/Quotation.js";
import Payment from "../Schemas/Payment.js";
import AuditLog from "../Schemas/AuditLog.js";
import User from "../Schemas/User.js";
import { ok, fail } from "../Utils/apiResponse.js";

/**
 * 📊 Product Dashboard Financial & Operational Overview
 */
export const getProductDashboardSummaryController = async (req, res) => {
  try {
    const [
      allBookings,
      productPayments,
      allQuotations,
      allProducts,
    ] = await Promise.all([
      ProductBooking.find({}).lean(),
      Payment.find({ itemType: "product", status: "success" }).lean(),
      Quotation.find({}).lean(),
      Product.find({}).select("isActive stock stockQuantity lowStockThreshold").lean(),
    ]);

    let activeProductsCount = 0;
    let inactiveProductsCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    for (const prod of allProducts) {
      if (prod?.isActive === false) inactiveProductsCount++;
      else activeProductsCount++;
      const stockVal = prod?.stockQuantity ?? prod?.stock;
      if (typeof stockVal === "number" && Number.isFinite(stockVal)) {
        const threshold = typeof prod?.lowStockThreshold === "number" ? prod.lowStockThreshold : 5;
        if (stockVal <= 0) outOfStockCount++;
        else if (stockVal <= threshold) lowStockCount++;
      }
    }
    const productsCount = allProducts.length;

    let totalPaidPaise = 0;
    let totalUnpaidPaise = 0;
    let totalPendingPaise = 0;

    let activeBookingsCount = 0;
    let completedBookingsCount = 0;
    let cancelledBookingsCount = 0;

    // Direct aggregation from ProductBookings
    for (const b of allBookings) {
      const amtPaise = b.amountPaise || (b.amount ? Math.round(b.amount * 100) : 0);
      const isPaid = b.paymentStatus === "paid";
      const isCancelled = b.status === "cancelled";

      if (b.status === "active") activeBookingsCount++;
      if (b.status === "completed") completedBookingsCount++;
      if (isCancelled) cancelledBookingsCount++;

      if (isPaid) {
        totalPaidPaise += (b.paidAmountPaise || amtPaise);
      } else if (!isCancelled) {
        totalUnpaidPaise += amtPaise;
        if (b.paymentStatus === "pending") {
          totalPendingPaise += amtPaise;
        }
      }
    }

    // Fallback: Check Payment records for any successful product payments not captured in booking.paidAmountPaise
    for (const p of productPayments) {
      const pPaise = p.totalAmountPaise || (p.totalAmount ? Math.round(p.totalAmount * 100) : 0);
      const matchingBooking = allBookings.find(b => String(b._id) === String(p.bookingId));
      if (!matchingBooking || matchingBooking.paymentStatus !== "paid") {
        totalPaidPaise += pPaise;
      }
    }

    // Fallback: Check Quotations marked paid if ProductBookings list is empty or undercounting
    for (const q of allQuotations) {
      if (q.paymentStatus === "paid" && q.status === "accepted") {
        const qPaise = q.financialSnapshot?.totalAmountPaise || (q.amount ? Math.round(q.amount * 100) : 0);
        const linkedBooking = allBookings.find(b => String(b.quotationId) === String(q._id));
        if (!linkedBooking) {
          totalPaidPaise += qPaise;
        }
      }
    }

    const totalPaid = totalPaidPaise / 100;
    const totalUnpaid = totalUnpaidPaise / 100;
    const totalPending = totalPendingPaise / 100;
    const totalSalesTurnover = totalPaid + totalUnpaid;

    const summaryResult = {
      totalSalesTurnover,
      totalPaid,
      totalUnpaid,
      totalPending,
      totalSalesPaise: totalSalesTurnover * 100,
      paidPaise: totalPaidPaise,
      unpaidPaise: totalUnpaidPaise,
      pendingPaise: totalPendingPaise,
      totalBookingsCount: allBookings.length,
      activeBookingsCount,
      completedBookingsCount,
      cancelledBookingsCount,
      totalProductsCount: productsCount,
      activeProductsCount,
      inactiveProductsCount,
      lowStockCount,
      outOfStockCount,
    };

    return ok(
      res,
      200,
      "Product dashboard summary fetched successfully",
      summaryResult
    );
  } catch (error) {
    console.error("getProductDashboardSummaryController error:", error);
    return fail(res, 500, "Error fetching product dashboard summary", { error: error.message });
  }
};

/**
 * 📈 Product Sales Reports Engine
 */
export const getSalesReportController = async (req, res) => {
  try {
    const { startDate, endDate, status, paymentStatus, search } = req.query;

    const filter = {};
    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const bookings = await ProductBooking.find(filter)
      .populate("customerId", "fname lname mobileNumber email")
      .populate("productId", "productName productType categoryId productImages")
      .populate("quotationId", "quotationNumber financialSnapshot")
      .populate({
        path: "paymentId",
        select: "provider mode providerPaymentId verifiedAt offlineDetails"
      })
      .sort({ createdAt: -1 })
      .lean();

    const mappedData = bookings.map((b) => {
      const amt = b.paidAmount || b.amount || (b.amountPaise ? b.amountPaise / 100 : 0);
      return {
        _id: b._id,
        bookingId: b._id,
        bookingNumber: b._id.toString().slice(-8).toUpperCase(),
        customerName: b.customerId ? `${b.customerId.fname || ""} ${b.customerId.lname || ""}`.trim() : "Valued Customer",
        customerPhone: b.customerId?.mobileNumber || "—",
        productName: b.productId?.productName || "Product Order",
        quantity: b.quantity || 1,
        amount: amt,
        amountPaise: b.amountPaise || amt * 100,
        status: b.status,
        paymentStatus: b.paymentStatus || "pending",
        paymentMode: b.paymentMode || b.paymentId?.mode || "Online",
        transactionRef: b.paymentProviderPaymentId || b.paymentId?.providerPaymentId || "—",
        createdAt: b.createdAt,
        paidAt: b.updatedAt,
      };
    });

    const term = String(search || "").trim().toLowerCase();
    const reportData = term
      ? mappedData.filter((row) =>
          [
            row.bookingNumber,
            row.bookingId,
            row.customerName,
            row.customerPhone,
            row.productName,
            row.transactionRef,
            row.paymentMode,
            row.status,
            row.paymentStatus,
          ].some((val) => String(val || "").toLowerCase().includes(term))
        )
      : mappedData;

    const totalSales = reportData.reduce(
      (sum, row) => (row.paymentStatus === "paid" ? sum + Number(row.amount || 0) : sum),
      0
    );

    return ok(
      res,
      200,
      "Sales report fetched successfully",
      reportData,
      { meta: { totalSales } }
    );
  } catch (error) {
    console.error("getSalesReportController error:", error);
    return fail(res, 500, "Error fetching sales report", { error: error.message });
  }
};

/**
 * 📜 Product Module Audit Logs
 */
export const getProductAuditLogsController = async (req, res) => {
  try {
    const { page = 1, limit = 20, search, action } = req.query;

    const filter = {
      targetType: { $in: ["Product", "ProductBooking", "Quotation", "Payment", "ProductQuoteRequest"] }
    };

    if (action) filter.action = action;
    if (search) {
      filter.$or = [
        { action: { $regex: search, $options: "i" } },
        { targetId: { $regex: search, $options: "i" } },
        { reason: { $regex: search, $options: "i" } }
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skipNum = (pageNum - 1) * limitNum;

    const total = await AuditLog.countDocuments(filter);
    const logs = await AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip(skipNum)
      .limit(limitNum)
      .lean();

    return ok(
      res,
      200,
      "Audit logs fetched successfully",
      logs,
      {
        total,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
      }
    );
  } catch (error) {
    console.error("getProductAuditLogsController error:", error);
    return fail(res, 500, "Error fetching audit logs", { error: error.message });
  }
};

export const getAuditLogByIdController = async (req, res) => {
  try {
    const { id } = req.params;
    const log = await AuditLog.findById(id).lean();
    if (!log) {
      return fail(res, 404, "Audit log entry not found");
    }
    return ok(res, 200, "Audit log fetched successfully", log);
  } catch (error) {
    return fail(res, 500, "Error fetching audit log", { error: error.message });
  }
};
