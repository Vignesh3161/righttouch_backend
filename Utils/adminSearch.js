// Shared free-text search for admin list endpoints.
//
// Staff type what they see on screen: a person's name or phone, a service
// name, or a short ID like "#8F2EDF" (the last hex characters of a Mongo id).
// This turns one search term into Mongo clauses so each list endpoint can
// match those against its own fields.
import mongoose from "mongoose";
import User from "../Schemas/User.js";
import Service from "../Schemas/Service.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import { containsRegex } from "./safeQuery.js";

export const MAX_ADMIN_SEARCH_LENGTH = 100;
const LOOKUP_LIMIT = 200;

export const normalizeAdminSearch = (value) => {
  if (value === undefined || value === null) return "";
  return String(value).trim().slice(0, MAX_ADMIN_SEARCH_LENGTH);
};

// Phone digits without spaces/dashes and without a leading +91 / 91 country
// code, so "+91 70123 45050" matches a stored "7012345050".
const phoneDigits = (term) => {
  const digits = term.replace(/\D/g, "");
  return digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
};

/**
 * Clauses that match an id field by full ObjectId or by its short code
 * ("#8F2EDF" / "8f2edf" = the end of the hex id).
 */
export const buildIdClauses = (term, field = "_id") => {
  const clauses = [];
  const s = term.replace(/^#/, "");
  if (mongoose.Types.ObjectId.isValid(s) && /^[0-9a-f]{24}$/i.test(s)) {
    clauses.push({ [field]: new mongoose.Types.ObjectId(s) });
  } else if (/^[0-9a-f]{4,23}$/i.test(s)) {
    clauses.push({
      $expr: {
        $regexMatch: { input: { $toString: `$${field}` }, regex: `${s}$`, options: "i" },
      },
    });
  }
  return clauses;
};

/**
 * Look up the people and services a term refers to.
 * Returns ids to match with `$in` on the list's own reference fields.
 *   userIds       - users (customers or staff) by first/last/full name or phone
 *   technicianIds - TechnicianProfile ids of matching users
 *   serviceIds    - services by name
 */
export const resolveAdminSearchRefs = async (term, { services = true } = {}) => {
  const regex = containsRegex(term);
  const userOr = [{ fname: regex }, { lname: regex }, { mobileNumber: regex }];
  const digits = phoneDigits(term);
  if (digits.length >= 4 && digits !== term) {
    userOr.push({ mobileNumber: containsRegex(digits) });
  }
  // "Priya Ramesh": first + last name together.
  const parts = term.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    userOr.push({ fname: containsRegex(parts[0]), lname: containsRegex(parts.slice(1).join(" ")) });
  }

  const [users, matchedServices] = await Promise.all([
    User.find({ $or: userOr }).select("_id").limit(LOOKUP_LIMIT).lean(),
    services
      ? Service.find({ serviceName: regex }).select("_id").limit(LOOKUP_LIMIT).lean()
      : Promise.resolve([]),
  ]);
  const userIds = users.map((u) => u._id);
  const technicians = userIds.length
    ? await TechnicianProfile.find({ userId: { $in: userIds } }).select("_id").lean()
    : [];

  return {
    regex,
    userIds,
    technicianIds: technicians.map((t) => t._id),
    serviceIds: matchedServices.map((s) => s._id),
  };
};

export default {
  normalizeAdminSearch,
  buildIdClauses,
  resolveAdminSearchRefs,
};
