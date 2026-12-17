import { ZipArchive } from "archiver";
import { PassThrough } from "stream";
import { once } from "events";

import User from "../Schemas/User.js";
import Address from "../Schemas/Address.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import TechnicianSkillRequest from "../Schemas/TechnicianSkillRequest.js";
import TechnicianDistrictPermission from "../Schemas/TechnicianDistrictPermission.js";
import Category from "../Schemas/Category.js";
import Service from "../Schemas/Service.js";
import ServiceAvailability from "../Schemas/ServiceAvailability.js";
import ServiceCommissionRule from "../Schemas/ServiceCommissionRule.js";
import OperationalCity from "../Schemas/OperationalCity.js";
import CityZone from "../Schemas/CityZone.js";
import ZoneServiceMapping from "../Schemas/ZoneServiceMapping.js";
import Product from "../Schemas/Product.js";
import ProductQuoteRequest from "../Schemas/ProductQuoteRequest.js";
import Quotation from "../Schemas/Quotation.js";
import Cart from "../Schemas/Cart.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import TechnicianBroadcast from "../Schemas/TechnicianBroadcast.js";
import TechnicianBookingOffer from "../Schemas/TechnicianBookingOffer.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import Payment from "../Schemas/Payment.js";
import PaymentAttempt from "../Schemas/PaymentAttempt.js";
import PaymentEvent from "../Schemas/PaymentEvent.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";
import WalletTransaction from "../Schemas/WalletTransaction.js";
import PlatformLedgerEntry from "../Schemas/PlatformLedgerEntry.js";
import TechnicianPenaltyDeduction from "../Schemas/TechnicianPenaltyDeduction.js";
import Refund from "../Schemas/Refund.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import Receipt from "../Schemas/Receipt.js";
import CreditNote from "../Schemas/CreditNote.js";
import Chargeback from "../Schemas/Chargeback.js";
import Rating from "../Schemas/Rating.js";
import Report from "../Schemas/Report.js";
import AuditLog from "../Schemas/AuditLog.js";

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/**
 * Escapes a single CSV cell safely and neutralizes spreadsheet formula injection.
 */
export const formatCsvCell = (rawValue) => {
  if (rawValue === undefined || rawValue === null) return "";
  let str;
  if (rawValue instanceof Date) {
    str = Number.isFinite(rawValue.getTime()) ? rawValue.toISOString() : "";
  } else if (typeof rawValue === "object") {
    // Mongoose ObjectIds stringify cleanly via toString when _bsontype is present.
    if (typeof rawValue.toHexString === "function") {
      str = rawValue.toHexString();
    } else {
      try {
        str = JSON.stringify(rawValue);
      } catch {
        str = String(rawValue);
      }
    }
  } else {
    str = String(rawValue);
  }

  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const getByDotPath = (obj, dotPath) => {
  if (!obj || !dotPath) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, dotPath)) return obj[dotPath];
  const parts = dotPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
};

const getSchemaColumns = (model, excludeFields = new Set()) => {
  const paths = Object.keys(model.schema?.paths || {});
  const cols = [];
  for (const p of paths) {
    if (p === "__v") continue;
    const root = p.split(".")[0];
    if (excludeFields.has(p) || excludeFields.has(root)) continue;
    cols.push(p);
  }
  if (!cols.includes("_id")) cols.unshift("_id");
  return cols;
};

const fullName = (doc) => {
  if (!doc) return "";
  const joined = `${doc.fname || ""} ${doc.lname || ""}`.trim();
  return joined || doc.username || doc.email || doc.mobileNumber || "";
};

/**
 * Loads lightweight in-memory lookup maps so booking, payout, and wallet CSVs
 * include readable customer, technician, service, and city columns.
 */
const loadLookupMaps = async () => {
  const [users, techs, services, cities] = await Promise.all([
    User.find({}).select("_id fname lname username mobileNumber email role").lean(),
    TechnicianProfile.find({}).select("_id userId workStatus").lean(),
    Service.find({}).select("_id serviceName").lean(),
    OperationalCity.find({}).select("_id name city").lean(),
  ]);

  const userMap = new Map();
  for (const u of users) {
    userMap.set(String(u._id), {
      name: fullName(u),
      mobileNumber: u.mobileNumber || "",
      email: u.email || "",
    });
  }

  const techMap = new Map();
  for (const t of techs) {
    const u = userMap.get(String(t.userId)) || {};
    techMap.set(String(t._id), {
      userId: t.userId ? String(t.userId) : "",
      name: u.name || "",
      mobileNumber: u.mobileNumber || "",
      email: u.email || "",
      workStatus: t.workStatus || "",
    });
  }

  const serviceMap = new Map();
  for (const s of services) {
    serviceMap.set(String(s._id), s.serviceName || "");
  }

  const cityMap = new Map();
  for (const c of cities) {
    cityMap.set(String(c._id), c.name || c.city || "");
  }

  return { userMap, techMap, serviceMap, cityMap };
};

const withUserCols = (doc, idField, prefix, userMap) => {
  const info = userMap.get(String(doc?.[idField] || "")) || {};
  return {
    [`${prefix}Name`]: info.name || "",
    [`${prefix}Mobile`]: info.mobileNumber || "",
  };
};

const withTechCols = (doc, idField, prefix, techMap) => {
  const info = techMap.get(String(doc?.[idField] || "")) || {};
  return {
    [`${prefix}Name`]: info.name || "",
    [`${prefix}Mobile`]: info.mobileNumber || "",
  };
};

const buildExportDatasets = () => [
  {
    key: "users",
    filename: "users.csv",
    model: User,
    exclude: new Set(["password", "failedPasswordAttempts", "passwordLockedUntil"]),
    select: "-password -failedPasswordAttempts -passwordLockedUntil",
  },
  { key: "addresses", filename: "addresses.csv", model: Address },
  {
    key: "technicians",
    filename: "technicians.csv",
    model: TechnicianProfile,
    extraColumns: ["technicianName", "technicianMobile", "technicianEmail"],
    enrich: (doc, { userMap }) => {
      const u = userMap.get(String(doc.userId || "")) || {};
      return {
        technicianName: u.name || "",
        technicianMobile: u.mobileNumber || "",
        technicianEmail: u.email || "",
      };
    },
  },
  {
    key: "technician_kyc",
    filename: "technician_kyc.csv",
    model: TechnicianKyc,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  {
    key: "technician_skill_requests",
    filename: "technician_skill_requests.csv",
    model: TechnicianSkillRequest,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  {
    key: "technician_district_permissions",
    filename: "technician_district_permissions.csv",
    model: TechnicianDistrictPermission,
  },
  { key: "categories", filename: "categories.csv", model: Category },
  { key: "services", filename: "services.csv", model: Service },
  { key: "service_availability", filename: "service_availability.csv", model: ServiceAvailability },
  { key: "service_commission_rules", filename: "service_commission_rules.csv", model: ServiceCommissionRule },
  { key: "operational_cities", filename: "operational_cities.csv", model: OperationalCity },
  { key: "city_zones", filename: "city_zones.csv", model: CityZone },
  { key: "zone_service_mappings", filename: "zone_service_mappings.csv", model: ZoneServiceMapping },
  { key: "products", filename: "products.csv", model: Product },
  { key: "product_quote_requests", filename: "product_quote_requests.csv", model: ProductQuoteRequest },
  { key: "quotations", filename: "quotations.csv", model: Quotation },
  { key: "carts", filename: "carts.csv", model: Cart },
  {
    key: "service_bookings",
    filename: "service_bookings.csv",
    model: ServiceBooking,
    extraColumns: [
      "customerName",
      "customerMobile",
      "serviceName",
      "acceptedByTechnicianName",
      "acceptedByTechnicianMobile",
      "districtName",
    ],
    enrich: (doc, { userMap, techMap, serviceMap, cityMap }) => {
      const acceptedTechId = doc.technicianId || doc.acceptanceClaim?.technicianId;
      const tech = techMap.get(String(acceptedTechId || "")) || {};
      return {
        ...withUserCols(doc, "customerId", "customer", userMap),
        serviceName: serviceMap.get(String(doc.serviceId || "")) || "",
        acceptedByTechnicianName: tech.name || "",
        acceptedByTechnicianMobile: tech.mobileNumber || "",
        districtName: cityMap.get(String(doc.districtId || "")) || "",
      };
    },
  },
  {
    key: "technician_broadcasts",
    filename: "technician_broadcasts.csv",
    model: TechnicianBroadcast,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  {
    key: "technician_booking_offers",
    filename: "technician_booking_offers.csv",
    model: TechnicianBookingOffer,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  {
    key: "product_bookings",
    filename: "product_bookings.csv",
    model: ProductBooking,
    extraColumns: ["customerName", "customerMobile"],
    enrich: (doc, { userMap }) => withUserCols(doc, "customerId", "customer", userMap),
  },
  {
    key: "payments",
    filename: "payments.csv",
    model: Payment,
    extraColumns: ["customerName", "customerMobile"],
    enrich: (doc, { userMap }) => withUserCols(doc, "customerId", "customer", userMap),
  },
  { key: "payment_attempts", filename: "payment_attempts.csv", model: PaymentAttempt },
  { key: "payment_events", filename: "payment_events.csv", model: PaymentEvent },
  {
    key: "withdrawal_requests",
    filename: "withdrawal_requests.csv",
    model: WithdrawalRequest,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  {
    key: "wallet_transactions",
    filename: "wallet_transactions.csv",
    model: WalletTransaction,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  { key: "platform_ledger_entries", filename: "platform_ledger_entries.csv", model: PlatformLedgerEntry },
  {
    key: "technician_penalties",
    filename: "technician_penalties.csv",
    model: TechnicianPenaltyDeduction,
    extraColumns: ["technicianName", "technicianMobile"],
    enrich: (doc, { techMap }) => withTechCols(doc, "technicianId", "technician", techMap),
  },
  { key: "refunds", filename: "refunds.csv", model: Refund },
  { key: "customer_refund_payouts", filename: "customer_refund_payouts.csv", model: CustomerRefundPayout },
  { key: "receipts", filename: "receipts.csv", model: Receipt },
  { key: "credit_notes", filename: "credit_notes.csv", model: CreditNote },
  { key: "chargebacks", filename: "chargebacks.csv", model: Chargeback },
  { key: "ratings", filename: "ratings.csv", model: Rating },
  { key: "reports", filename: "reports.csv", model: Report },
  { key: "audit_logs", filename: "audit_logs.csv", model: AuditLog },
];

const writeChunk = async (stream, text) => {
  if (!stream.write(text)) {
    await once(stream, "drain");
  }
};

const streamDatasetCsv = async (archive, dataset, lookups) => {
  const schemaCols = getSchemaColumns(dataset.model, dataset.exclude);
  const extraCols = dataset.extraColumns || [];
  const allCols = [...extraCols, ...schemaCols];

  const entryStream = new PassThrough();
  archive.append(entryStream, { name: dataset.filename });

  await writeChunk(entryStream, `${allCols.map(formatCsvCell).join(",")}\n`);

  let query = dataset.model.find({});
  if (dataset.select) query = query.select(dataset.select);
  const cursor = query.lean().cursor({ batchSize: 500 });

  let count = 0;
  for await (const doc of cursor) {
    const extra = dataset.enrich ? dataset.enrich(doc, lookups) : {};
    const row = allCols.map((col) => {
      const value = Object.prototype.hasOwnProperty.call(extra, col)
        ? extra[col]
        : getByDotPath(doc, col);
      return formatCsvCell(value);
    });
    await writeChunk(entryStream, `${row.join(",")}\n`);
    count += 1;
  }

  entryStream.end();
  return count;
};

/**
 * Streams a full ZIP archive of CSV exports + manifest.json into `outputStream`.
 * Returns `{ counts, totalRows }`.
 */
export const streamDatabaseZipExport = async ({
  outputStream,
  exportedBy = null,
  datasetsFilter = null,
} = {}) => {
  const lookups = await loadLookupMaps();
  const allDatasets = buildExportDatasets();
  const selectedDatasets =
    Array.isArray(datasetsFilter) && datasetsFilter.length > 0
      ? allDatasets.filter((d) => datasetsFilter.includes(d.key))
      : allDatasets;

  const archive = new ZipArchive({ zlib: { level: 6 } });
  const archiveDone = new Promise((resolve, reject) => {
    archive.on("error", reject);
    outputStream.on("error", reject);
    outputStream.on("finish", resolve);
    outputStream.on("close", resolve);
  });

  archive.pipe(outputStream);

  const counts = {};
  let totalRows = 0;

  for (const dataset of selectedDatasets) {
    const count = await streamDatasetCsv(archive, dataset, lookups);
    counts[dataset.key] = count;
    totalRows += count;
  }

  const manifest = {
    exportedAt: new Date().toISOString(),
    exportedBy: exportedBy ? String(exportedBy) : null,
    totalRows,
    collections: counts,
  };
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });

  await archive.finalize();
  await archiveDone;

  return { counts, totalRows };
};
