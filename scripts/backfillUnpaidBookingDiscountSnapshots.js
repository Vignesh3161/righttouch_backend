import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import ServiceBooking from "../Schemas/ServiceBooking.js";
import Service from "../Schemas/Service.js";
import Payment from "../Schemas/Payment.js";
import { resolveServiceSellingPricePaise } from "../Utils/priceBreakdown.js";
import { resolveCommissionSnapshot } from "../Utils/commission.js";
import { getGstConfig, refreshGstConfigIfStale } from "../Utils/gstConfig.js";
import { paiseToRupees } from "../Utils/money.js";

const isDryRun = process.argv.includes("--dry-run");

async function run() {
  console.log(`Starting backfill for unpaid booking discount & GST snapshots... (Dry Run: ${isDryRun})`);
  await mongoose.connect(process.env.MONGO_URI);
  console.log("Connected to MongoDB.");

  await refreshGstConfigIfStale();
  const gstConfig = getGstConfig();
  const gstPercentage = gstConfig.gstPercentage;
  console.log(`Live GST config: model=${gstConfig.gstModel}, gstPercentage=${gstPercentage}%`);

  // Find all unpaid bookings linked to a service
  const bookings = await ServiceBooking.find({
    paymentStatus: "pending",
    serviceId: { $ne: null },
  });

  console.log(`Found ${bookings.length} unpaid bookings to evaluate.`);

  let updatedCount = 0;

  for (const booking of bookings) {
    const service = await Service.findById(booking.serviceId);
    if (!service) continue;

    const mrpPaise = Math.max(0, Math.round((Number(service.serviceCost) || 0) * 100));
    const unitPricePaise = resolveServiceSellingPricePaise(service);
    const discountPaise = Math.max(mrpPaise - unitPricePaise, 0);

    const snap = booking.financialSnapshot || {};
    const currentDiscountPaise = snap.discountAmountPaise || 0;
    const currentTipPaise = snap.tipAmountPaise ?? Math.max(0, Math.round((Number(booking.tipAmount) || 0) * 100));
    const currentTotalPaise = snap.totalAmountPaise || 0;
    const currentSellingPaise =
      snap.serviceSellingPricePaise != null && Number(snap.serviceSellingPricePaise) > 0
        ? Number(snap.serviceSellingPricePaise)
        : Math.max(0, currentTotalPaise - currentTipPaise);

    const missingDiscount = discountPaise > 0 && (currentDiscountPaise !== discountPaise || currentSellingPaise >= mrpPaise);
    const staleGst = Number(snap.gstPercentage ?? booking.gstPercentage ?? 0) !== Number(gstPercentage);
    const missingSnapshotMetadata = !snap.mrpAmountPaise || !snap.serviceSellingPricePaise;

    if (missingDiscount || staleGst || missingSnapshotMetadata) {
      const newSnapshot = await resolveCommissionSnapshot({
        booking: {
          servicePricePaise: unitPricePaise,
          mrpAmountPaise: mrpPaise,
          discountAmountPaise: discountPaise,
          itemType: "service",
        },
        service,
        tipAmountPaise: currentTipPaise,
        tipAmountRupees: paiseToRupees(currentTipPaise),
        gstPercentage,
        gstConfig,
      });

      console.log(`\nUpdating Booking ${booking._id}:`);
      console.log(`  Service: "${service.serviceName}" (MRP: ₹${service.serviceCost}, Disc: ${service.serviceDiscountPercentage}%)`);
      console.log(`  Before: total=₹${paiseToRupees(currentTotalPaise)}, selling=₹${paiseToRupees(currentSellingPaise)}, disc=₹${paiseToRupees(currentDiscountPaise)}, gst=${snap.gstPercentage ?? booking.gstPercentage ?? 0}%`);
      console.log(`  After:  total=₹${paiseToRupees(newSnapshot.totalAmountPaise)}, selling=₹${paiseToRupees(newSnapshot.serviceSellingPricePaise)}, base=₹${paiseToRupees(newSnapshot.baseAmountPaise)}, gstAmt=₹${paiseToRupees(newSnapshot.gstAmountPaise)} (${newSnapshot.gstPercentage}%), disc=₹${paiseToRupees(newSnapshot.discountAmountPaise)}`);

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
              tipAmount: paiseToRupees(newSnapshot.tipAmountPaise),
            },
          }
        );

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
