import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import ServiceBooking from "../Schemas/ServiceBooking.js";
import Service from "../Schemas/Service.js";
import Payment from "../Schemas/Payment.js";
import { resolveServiceSellingPricePaise } from "../Utils/priceBreakdown.js";
import { resolveCommissionSnapshot } from "../Utils/commission.js";
import { getGstPercentage, refreshGstConfigIfStale } from "../Utils/gstConfig.js";
import { paiseToRupees } from "../Utils/money.js";

const isDryRun = process.argv.includes("--dry-run");

async function run() {
  console.log(`Starting backfill for unpaid booking discount snapshots... (Dry Run: ${isDryRun})`);
  await mongoose.connect(process.env.MONGO_URI);
  console.log("Connected to MongoDB.");

  await refreshGstConfigIfStale();
  const gstPercentage = getGstPercentage();

  // Find all unpaid bookings
  const bookings = await ServiceBooking.find({
    paymentStatus: "pending",
    serviceId: { $ne: null },
  });

  console.log(`Found ${bookings.length} unpaid bookings to evaluate.`);

  let updatedCount = 0;

  for (const booking of bookings) {
    const service = await Service.findById(booking.serviceId);
    if (!service) continue;

    const mrpPaise = Math.round((Number(service.serviceCost) || 0) * 100);
    const unitPricePaise = resolveServiceSellingPricePaise(service);
    const discountPaise = Math.max(mrpPaise - unitPricePaise, 0);

    // Only update if service has a discount and booking didn't have the discount applied
    const currentDiscountPaise = booking.financialSnapshot?.discountAmountPaise || 0;
    const currentTotalPaise = booking.financialSnapshot?.totalAmountPaise || 0;

    if (discountPaise > 0 && (currentDiscountPaise === 0 || currentTotalPaise === mrpPaise)) {
      const newSnapshot = await resolveCommissionSnapshot({
        booking: {
          servicePricePaise: unitPricePaise,
          discountAmountPaise: discountPaise,
          itemType: "service",
        },
        service,
        tipAmountRupees: booking.tipAmount || 0,
        gstPercentage,
      });

      console.log(`\nUpdating Booking ${booking._id}:`);
      console.log(`  Service: "${service.serviceName}" (MRP: ₹${service.serviceCost}, Disc: ${service.serviceDiscountPercentage}%)`);
      console.log(`  Before: totalAmount = ₹${paiseToRupees(currentTotalPaise)}, discount = ₹${paiseToRupees(currentDiscountPaise)}, version = ${booking.financialSnapshot?.calculationVersion}`);
      console.log(`  After:  totalAmount = ₹${paiseToRupees(newSnapshot.totalAmountPaise)}, discount = ₹${paiseToRupees(newSnapshot.discountAmountPaise)}, version = ${newSnapshot.calculationVersion}`);

      if (!isDryRun) {
        await ServiceBooking.updateOne(
          { _id: booking._id },
          {
            $set: {
              baseAmount: paiseToRupees(newSnapshot.baseAmountPaise),
              financialSnapshot: newSnapshot,
              commissionPercentage: newSnapshot.commissionPercentage,
              commissionAmount: paiseToRupees(newSnapshot.commissionAmountPaise),
              technicianAmount: paiseToRupees(newSnapshot.technicianAmountPaise),
              gstPercentage: newSnapshot.gstPercentage,
              gstAmount: paiseToRupees(newSnapshot.gstAmountPaise),
            },
          }
        );

        // Also update any pending Payment record to prevent snapshot mismatch
        await Payment.updateMany(
          { bookingId: booking._id, status: { $ne: "success" } },
          {
            $set: {
              totalAmountPaise: newSnapshot.totalAmountPaise,
              baseAmountPaise: newSnapshot.baseAmountPaise,
              commissionAmountPaise: newSnapshot.commissionAmountPaise,
              technicianAmountPaise: newSnapshot.technicianAmountPaise,
              gstAmountPaise: newSnapshot.gstAmountPaise,
              calculationVersion: newSnapshot.calculationVersion,
            },
          }
        );
      }

      updatedCount++;
    }
  }

  console.log(`\nBackfill complete. ${updatedCount} bookings ${isDryRun ? "identified for update" : "successfully updated"}.`);
  process.exit(0);
}

run().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
