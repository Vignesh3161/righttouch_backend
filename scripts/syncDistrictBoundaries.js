/**
 * Sync persisted OperationalCity polygons with the canonical Tamil Nadu
 * district boundary geodata used by the admin dashboard.
 *
 * Why: sub-zone saves are validated against the OperationalCity polygon stored
 * in MongoDB, while the admin map/draw tools can be loaded from the newer
 * high-resolution district boundary file. When a district was created from an
 * older low-precision boundary, zones snapped to the newer border can be
 * rejected as "outside" the parent district. Run this script after updating
 * geodata so both sides use the same geometry.
 *
 * Usage:
 *   node scripts/syncDistrictBoundaries.js [options]
 *
 * Options:
 *   --file=<path>       Boundary file (.json map or .geojson FeatureCollection)
 *   --district=<value>  Only process one district (id, name, or city)
 *   --apply             Persist changes (default is dry-run)
 *   --help              Show help
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";
import {
  validateAndSanitizePolygon,
  validateZoneInsideDistrict,
} from "../Utils/geoValidation.js";
import {
  withZoneWriteTransaction,
  recordPolygonVersion,
  invalidateDistrictPolygonCache,
} from "../Services/zoneWriteService.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const parseArgs = (argv) => {
  const args = { apply: false, help: false, file: null, district: null };
  for (const arg of argv) {
    if (arg === "--apply") args.apply = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--file=")) args.file = arg.slice("--file=".length).trim();
    else if (arg.startsWith("--district=")) args.district = arg.slice("--district=".length).trim();
  }
  return args;
};

const usage = () => {
  console.log(`Usage: node scripts/syncDistrictBoundaries.js [options]

Options:
  --file=<path>       Boundary JSON/GeoJSON file (defaults to frontend geodata)
  --district=<value>  Only process one district (id, name, or city)
  --apply             Persist changes (default: dry-run)
  --help              Show this message`);
};

export const normalizeKey = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+operational\s+range$/i, "");

const resolveInputFile = (explicitFile) => {
  const candidates = explicitFile
    ? [path.resolve(process.cwd(), explicitFile), path.resolve(rootDir, explicitFile)]
    : [
        path.resolve(rootDir, "../AdmindashboardRighttouch/src/data/tamilNaduDistrictBoundaries.json"),
        path.resolve(rootDir, "../AdmindashboardRighttouch/tamilnadu_districts.geojson"),
        path.resolve(rootDir, "../AdmindashboardRighttouch/public/tamilnadu_districts.geojson"),
        path.resolve(rootDir, "data/tamilnadu_districts.geojson"),
      ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `Boundary file not found. Pass --file=<path>. Tried:\n${candidates.join("\n")}`
    );
  }
  return found;
};

export const parseBoundaryData = (raw) => {
  const boundaries = new Map();
  const add = (name, geometry) => {
    const key = normalizeKey(name);
    if (!key || !geometry) return;
    boundaries.set(key, geometry);
  };

  if (raw?.type === "FeatureCollection" && Array.isArray(raw.features)) {
    for (const feature of raw.features) {
      const props = feature?.properties || {};
      add(props.district || props.name, feature.geometry);
    }
  } else if (raw?.type === "Feature") {
    const props = raw.properties || {};
    add(props.district || props.name, raw.geometry);
  } else if (raw && typeof raw === "object") {
    for (const [name, geometry] of Object.entries(raw)) {
      if (geometry?.type === "Polygon" || geometry?.type === "MultiPolygon") {
        add(name, geometry);
      }
    }
  }
  return boundaries;
};

const parseBoundaryFile = (file) =>
  parseBoundaryData(JSON.parse(fs.readFileSync(file, "utf8")));

export const findGeometryForDistrict = (doc, boundaries) => {
  const candidates = [doc.city, doc.name, normalizeKey(doc.name)]
    .map(normalizeKey)
    .filter(Boolean);
  for (const candidate of candidates) {
    if (boundaries.has(candidate)) return boundaries.get(candidate);
  }
  return null;
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  const file = resolveInputFile(args.file);
  const boundaries = parseBoundaryFile(file);
  if (!boundaries.size) throw new Error(`No Polygon/MultiPolygon boundaries found in ${file}`);

  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not defined");
  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 15000,
  });

  try {
    const filter = {};
    if (args.district) {
      if (mongoose.Types.ObjectId.isValid(args.district)) {
        filter._id = args.district;
      } else {
        filter.$or = [
          { name: new RegExp(`^${args.district.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          { city: new RegExp(`^${args.district.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        ];
      }
    }

    const districts = await OperationalCity.find(filter).sort({ name: 1 }).lean();
    console.log(`Boundary source: ${file}`);
    console.log(`Districts to inspect: ${districts.length}`);
    console.log(`Mode: ${args.apply ? "APPLY" : "DRY-RUN"}\n`);

    let updated = 0;
    let unchanged = 0;
    let skipped = 0;

    for (const district of districts) {
      const label = district.name || district.city || String(district._id);
      const geometry = findGeometryForDistrict(district, boundaries);
      if (!geometry) {
        skipped += 1;
        console.log(`SKIP  ${label}: no matching boundary in source file`);
        continue;
      }

      const validation = validateAndSanitizePolygon(geometry);
      if (!validation.valid) {
        skipped += 1;
        console.log(`SKIP  ${label}: invalid source geometry — ${validation.errors.join("; ")}`);
        continue;
      }
      const nextPolygon = validation.sanitizedPolygon;

      if (JSON.stringify(district.polygon) === JSON.stringify(nextPolygon)) {
        unchanged += 1;
        console.log(`OK    ${label}: already in sync`);
        continue;
      }

      const zones = await CityZone.find({ operationalCityId: district._id })
        .select("_id name polygon")
        .lean();
      const failures = [];
      for (const zone of zones) {
        if (!zone.polygon) continue;
        const containment = validateZoneInsideDistrict(zone.polygon, nextPolygon);
        if (!containment.valid) {
          failures.push(`${zone.name || zone._id}: ${containment.reason}`);
        }
      }
      if (failures.length) {
        skipped += 1;
        console.log(
          `SKIP  ${label}: ${failures.length} existing zone(s) would fall outside the new boundary`
        );
        failures.forEach((reason) => console.log(`        - ${reason}`));
        continue;
      }

      if (!args.apply) {
        updated += 1;
        console.log(
          `WOULD UPDATE ${label}: ${district.polygon?.coordinates?.[0]?.length || 0} -> ${
            nextPolygon.coordinates?.[0]?.length || 0
          } vertices`
        );
        continue;
      }

      await withZoneWriteTransaction(async (session) => {
        const opts = session ? { session } : {};
        await OperationalCity.updateOne(
          { _id: district._id },
          {
            $set: { polygon: nextPolygon },
            $inc: { version: 1 },
          },
          opts
        );
        await recordPolygonVersion(
          {
            entityType: "DISTRICT",
            entityId: district._id,
            polygon: nextPolygon,
            changedBy: null,
            changeReason: "Sync district boundary to official geodata",
          },
          session
        );
      });
      invalidateDistrictPolygonCache(district._id);
      updated += 1;
      console.log(
        `UPDATED ${label}: ${district.polygon?.coordinates?.[0]?.length || 0} -> ${
          nextPolygon.coordinates?.[0]?.length || 0
        } vertices`
      );
    }

    console.log(
      `\nDone. ${args.apply ? "Updated" : "Would update"}: ${updated}, unchanged: ${unchanged}, skipped: ${skipped}`
    );
  } finally {
    await mongoose.disconnect();
  }
};

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
