import "dotenv/config";
import mongoose from "mongoose";
import ProductBooking from "../Schemas/ProductBooking.js";
import { resolveDistrictAndZoneFromCoordinates } from "../Utils/resolveZoneFromCoordinates.js";

const parseArgs = (argv) => {
  const args = { apply: false, help: false };
  for (const arg of argv) {
    if (arg === "--apply") args.apply = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
  }
  return args;
};

const usage = () => {
  console.log(`Usage: node scripts/backfillProductBookingDistricts.js [options]

Resolves districtId/cityZoneId for ProductBookings created before district
snapshots were stored. Coordinates are read from location or addressSnapshot.
Rows whose coordinates fall outside an operational district remain unresolved
and stay fail-closed for district-scoped Admins. Safe to re-run.

Options:
  --apply   Apply the backfill. Without this flag the script is a dry run.
  --help    Show this message.`);
};

const getCoordinates = (booking) => {
  const location = booking.location?.coordinates;
  if (Array.isArray(location) && location.length === 2) {
    const [longitude, latitude] = location.map(Number);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      return { latitude, longitude };
    }
  }

  const latitude = Number(booking.addressSnapshot?.latitude);
  const longitude = Number(booking.addressSnapshot?.longitude);
  if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
    return { latitude, longitude };
  }

  return null;
};

const run = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not configured");

  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });

  const filter = {
    $or: [
      { districtId: { $exists: false } },
      { districtId: null },
      { cityZoneId: { $exists: false } },
      { cityZoneId: null },
    ],
  };

  const cursor = ProductBooking.find(filter)
    .select("_id location addressSnapshot districtId cityZoneId")
    .sort({ createdAt: 1 })
    .cursor();

  let scanned = 0;
  let resolved = 0;
  let unresolved = 0;
  const updates = [];

  for await (const booking of cursor) {
    scanned += 1;
    const coords = getCoordinates(booking);
    if (!coords) {
      unresolved += 1;
      continue;
    }

    const { district, zone } = await resolveDistrictAndZoneFromCoordinates(
      coords.latitude,
      coords.longitude,
      { includeInactiveDistrict: true, includeInactiveZone: true }
    );

    if (!district) {
      unresolved += 1;
      continue;
    }

    resolved += 1;
    updates.push({
      updateOne: {
        filter: { _id: booking._id },
        update: {
          $set: {
            districtId: district._id,
            cityZoneId: zone?._id || null,
          },
        },
      },
    });
  }

  console.log(
    `[backfill] ${args.apply ? "Applying" : "Dry run:"} scanned=${scanned} resolved=${resolved} unresolved=${unresolved}`
  );

  if (!args.apply || updates.length === 0) {
    for (const update of updates.slice(0, 20)) {
      console.log(
        `  ${update.updateOne.filter._id} -> district=${update.updateOne.update.$set.districtId} zone=${update.updateOne.update.$set.cityZoneId}`
      );
    }
    if (updates.length > 20) console.log(`  ... and ${updates.length - 20} more`);
    return;
  }

  const result = await ProductBooking.bulkWrite(updates, { ordered: false });
  console.log(`[backfill] matched=${result.matchedCount} modified=${result.modifiedCount}`);
};

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
