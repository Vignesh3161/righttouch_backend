import mongoose from "mongoose";
import axios from "axios";
import Address from "../Schemas/Address.js";
import User from "../Schemas/User.js";
import { normalizeIndianMobile } from "../Utils/phoneValidation.js";

/**
 * Internal Address Service
 * Manages customer addresses with strict cap enforcement (max 3 addresses per customer),
 * single default address guarantees, and LocationIQ geocoding integration.
 */

const ADDRESS_CAP = 3;

export const ADDRESS_LABELS = ["home", "work", "other"];

/**
 * Normalize address label: lowercase + trim.
 * Legacy "office" is mapped to "work" for backward compatibility.
 * Returns null for invalid values so callers can 400.
 */
export const normalizeAddressLabel = (raw) => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "office") return "work";
  return ADDRESS_LABELS.includes(v) ? v : null;
};

const AddressCounter =
  mongoose.models.AddressCounter ||
  mongoose.model(
    "AddressCounter",
    new mongoose.Schema(
      {
        customerId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
        seq: { type: Number, default: 0 },
      },
      { versionKey: false }
    )
  );

const INDIAN_PINCODE_RE = /\b([1-9]\d{2})\s?(\d{3})\b/;

export const extractIndianPincode = (rawPostcode, fallbackText = "") => {
  for (const candidate of [rawPostcode, fallbackText]) {
    if (!candidate) continue;
    const match = INDIAN_PINCODE_RE.exec(String(candidate));
    if (match) return `${match[1]}${match[2]}`;
  }
  return "";
};

export const parseGeocoderPlace = (raw, fallbackLat = null, fallbackLng = null) => {
  if (!raw || typeof raw !== "object" || raw.error) return null;
  const addr = raw.address && typeof raw.address === "object" ? raw.address : {};
  const displayName =
    (typeof raw.display_name === "string" && raw.display_name.trim()) || "";

  const isUsefulPart = (val) => {
    if (typeof val !== "string") return false;
    const t = val.trim();
    if (!t || /^\d+$/.test(t) || t.toLowerCase() === "unnamed road") return false;
    return true;
  };

  const localityCandidates = [
    addr.suburb,
    addr.neighbourhood,
    addr.quarter,
    addr.city_district,
    addr.residential,
    addr.hamlet,
    addr.village,
    addr.town,
    addr.road,
  ];
  const locality =
    localityCandidates.find(isUsefulPart)?.trim() ||
    displayName.split(",").map((s) => s.trim()).find(isUsefulPart) ||
    "";

  const cityCandidates = [
    addr.city,
    addr.town,
    addr.city_district,
    addr.state_district,
    addr.district,
    addr.county,
    addr.village,
  ];
  const city = cityCandidates.find(isUsefulPart)?.trim() || "";
  const state = (addr.state || addr.region || "").toString().trim();
  const pincode = extractIndianPincode(addr.postcode || addr.postal_code, displayName);

  const lat = Number.isFinite(Number(raw.lat)) ? parseFloat(raw.lat) : fallbackLat;
  const lng = Number.isFinite(Number(raw.lon)) ? parseFloat(raw.lon) : fallbackLng;
  if (!displayName && (!Number.isFinite(lat) || !Number.isFinite(lng))) return null;

  return {
    displayName,
    addressLine: displayName,
    locality,
    city,
    state,
    pincode,
    latitude: lat,
    longitude: lng,
  };
};

const mergeParsedPlaces = (primary, secondary) => {
  if (!primary) return secondary;
  if (!secondary) return primary;
  return {
    displayName: primary.displayName || secondary.displayName,
    addressLine: primary.addressLine || secondary.addressLine,
    locality: primary.locality || secondary.locality,
    city: primary.city || secondary.city,
    state: primary.state || secondary.state,
    pincode: primary.pincode || secondary.pincode,
    latitude: primary.latitude ?? secondary.latitude,
    longitude: primary.longitude ?? secondary.longitude,
  };
};

const NOMINATIM_HEADERS = {
  "User-Agent": "RightTouchBackend/1.0 (partner-support@righttouch.com)",
  "Accept-Language": "en",
};

/**
 * Searches address using LocationIQ text search, falling back to Nominatim.
 */
export const searchAddressInternal = async (queryText, options = {}) => {
  const q = typeof queryText === "string" ? queryText.trim() : "";
  if (!q) {
    const err = new Error("Search query q is required");
    err.statusCode = 400;
    throw err;
  }

  const httpGet = options.httpGet || axios.get;
  const apiKey = options.apiKey !== undefined ? options.apiKey : process.env.GEOCODING_API_KEY;
  let parsedResults = [];

  if (apiKey) {
    try {
      const url = `https://us1.locationiq.com/v1/search.php?key=${apiKey}&q=${encodeURIComponent(q)}&format=json&addressdetails=1&countrycodes=in&limit=5&normalizeaddress=1&accept-language=en`;
      const response = await httpGet(url, { headers: NOMINATIM_HEADERS, timeout: 6000 });
      if (Array.isArray(response?.data)) {
        parsedResults = response.data.map((r) => parseGeocoderPlace(r)).filter(Boolean);
      }
    } catch {
      /* fall back to Nominatim */
    }
  }

  if (parsedResults.length === 0) {
    const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&addressdetails=1&countrycodes=in&limit=5&accept-language=en`;
    const response = await httpGet(nomUrl, { headers: NOMINATIM_HEADERS, timeout: 6000 });
    if (Array.isArray(response?.data)) {
      parsedResults = response.data.map((r) => parseGeocoderPlace(r)).filter(Boolean);
    }
  }

  if (parsedResults.length === 0) {
    const err = new Error("Address fetch failed, no results");
    err.statusCode = 404;
    throw err;
  }

  const first = parsedResults[0];
  return {
    ...first,
    results: parsedResults,
  };
};

/**
 * Reverse geocodes latitude/longitude using LocationIQ, enriching missing
 * address/pincode fields from Nominatim fallback.
 */
export const reverseAddressInternal = async (lat, lng, options = {}) => {
  const la = parseFloat(lat);
  const ln = parseFloat(lng);
  const httpGet = options.httpGet || axios.get;
  const apiKey = options.apiKey !== undefined ? options.apiKey : process.env.GEOCODING_API_KEY;

  let primary = null;
  let lastErrorMessage = null;

  if (apiKey) {
    try {
      const url = `https://us1.locationiq.com/v1/reverse.php?key=${apiKey}&lat=${la}&lon=${ln}&format=json&addressdetails=1&zoom=18&normalizeaddress=1&accept-language=en`;
      const response = await httpGet(url, { headers: NOMINATIM_HEADERS, timeout: 6000 });
      if (response?.data?.error) {
        lastErrorMessage = response.data.error;
      } else {
        primary = parseGeocoderPlace(response?.data, la, ln);
      }
    } catch (e) {
      lastErrorMessage = e.message;
    }
  }

  // Fallback / enrichment when LocationIQ failed or omitted pincode/locality/city.
  if (!primary || !primary.pincode || !primary.locality || !primary.city) {
    try {
      const nomUrl = `https://nominatim.openstreetmap.org/reverse?lat=${la}&lon=${ln}&format=jsonv2&addressdetails=1&zoom=18&accept-language=en`;
      const nomResp = await httpGet(nomUrl, { headers: NOMINATIM_HEADERS, timeout: 6000 });
      if (nomResp?.data && !nomResp.data.error) {
        const nomPlace = parseGeocoderPlace(nomResp.data, la, ln);
        primary = mergeParsedPlaces(primary, nomPlace);
      }
    } catch (e) {
      lastErrorMessage = lastErrorMessage || e.message;
    }
  }

  if (!primary) {
    const err = new Error(lastErrorMessage || "Unable to geocode");
    err.statusCode = 400;
    throw err;
  }

  return {
    ...primary,
    latitude: la,
    longitude: ln,
  };
};

/**
 * Creates a new address for a customer with atomic 3-address cap enforcement.
 */
export const createAddressInternal = async ({ customerId, label, name, phone, addressLine, city, state, pincode, latitude, longitude, isDefault }) => {
  const cleanAddressLine = typeof addressLine === "string" ? addressLine.trim() : "";

  let cleanLat = undefined;
  let cleanLng = undefined;
  if (latitude !== undefined && latitude !== null && latitude !== "") {
    const latNum = Number(latitude);
    cleanLat = Number.isFinite(latNum) ? latNum : undefined;
  }
  if (longitude !== undefined && longitude !== null && longitude !== "") {
    const lngNum = Number(longitude);
    cleanLng = Number.isFinite(lngNum) ? lngNum : undefined;
  }

  if (!cleanAddressLine && (cleanLat === undefined || cleanLng === undefined)) {
    const err = new Error("Address line OR location coordinates are required");
    err.statusCode = 400;
    throw err;
  }

  const finalAddressLine = cleanAddressLine || "Pinned Location";

  // Auto-rotate: When reaching the cap (3 addresses), delete oldest non-default address
  const existingAddresses = await Address.find({ customerId }).sort({ createdAt: 1 });
  if (existingAddresses.length >= ADDRESS_CAP) {
    const countToDelete = existingAddresses.length - ADDRESS_CAP + 1;
    // Prefer deleting non-default addresses first, sorted by oldest createdAt
    const candidates = [...existingAddresses].sort((a, b) => {
      if (a.isDefault === b.isDefault) {
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      }
      return a.isDefault ? 1 : -1; // non-default (false) first
    });

    const idsToDelete = candidates.slice(0, countToDelete).map((a) => a._id);
    if (idsToDelete.length > 0) {
      await Address.deleteMany({ _id: { $in: idsToDelete } });
    }
  }

  const existingCount = await Address.countDocuments({ customerId });
  const isFirstAddress = existingCount === 0;
  const shouldBeDefault = Boolean(isDefault) || isFirstAddress;

  if (shouldBeDefault) {
    await Address.updateMany({ customerId }, { isDefault: false });
  }

  const customer = await User.findById(customerId).select("fname lname mobileNumber email");
  if (!customer) {
    const err = new Error("Customer profile not found");
    err.statusCode = 404;
    throw err;
  }

  const profileName = [customer.fname, customer.lname].filter(Boolean).join(" ").trim();
  const profilePhone = customer.mobileNumber;

  if (!profileName || !profilePhone) {
    const err = new Error("Please complete your profile (fname, mobileNumber) before adding an address");
    err.statusCode = 400;
    throw err;
  }

  let finalName = (name && name.trim()) || profileName;
  let finalPhone = (phone && phone.trim()) || profilePhone;

  if (finalPhone) {
    const normalizedPhone = normalizeIndianMobile(finalPhone);
    if (!normalizedPhone) {
      const err = new Error("Phone must be 10 digits (optional +91 prefix)");
      err.statusCode = 400;
      throw err;
    }
    finalPhone = normalizedPhone;
  }

  if ((cleanLat !== undefined || cleanLng !== undefined) && (cleanLat === undefined || cleanLng === undefined)) {
    const err = new Error("Both latitude and longitude must be provided together");
    err.statusCode = 400;
    throw err;
  }

  let finalLabel = "home";
  if (label !== undefined && label !== null && String(label).trim() !== "") {
    const normalized = normalizeAddressLabel(label);
    if (!normalized) {
      const err = new Error(`Invalid label. Allowed: ${ADDRESS_LABELS.join(", ")}`);
      err.statusCode = 400;
      throw err;
    }
    finalLabel = normalized;
  }

  const address = await Address.create({
    customerId,
    label: finalLabel,
    name: finalName,
    phone: finalPhone,
    addressLine: finalAddressLine,
    city,
    state,
    pincode,
    latitude: cleanLat,
    longitude: cleanLng,
    isDefault: shouldBeDefault,
  });

  // Keep AddressCounter synced safely
  await AddressCounter.updateOne(
    { customerId },
    { $set: { seq: existingCount + 1 } },
    { upsert: true }
  ).catch(() => {});

  return address;
};

/**
 * Gets all addresses for customer.
 */
export const getMyAddressesInternal = async (customerId) => {
  return Address.find({ customerId })
    .populate("customerId", "fname lname mobileNumber email")
    .sort({ isDefault: -1, createdAt: -1 });
};

/**
 * Gets single address by ID with ownership verification.
 */
export const getAddressByIdInternal = async (customerId, addressId) => {
  if (!addressId || !mongoose.Types.ObjectId.isValid(addressId)) {
    const err = new Error("Invalid address id");
    err.statusCode = 400;
    throw err;
  }

  const address = await Address.findOne({ _id: addressId, customerId }).populate(
    "customerId",
    "fname lname mobileNumber email"
  );
  if (!address) {
    const err = new Error("Address not found");
    err.statusCode = 404;
    throw err;
  }

  return address;
};

/**
 * Updates address with ownership verification and single default guarantee.
 */
export const updateAddressInternal = async ({ customerId, addressId, body }) => {
  if (!addressId || !mongoose.Types.ObjectId.isValid(addressId)) {
    const err = new Error("Invalid address id");
    err.statusCode = 400;
    throw err;
  }

  const address = await Address.findOne({ _id: addressId, customerId });
  if (!address) {
    const err = new Error("Address not found");
    err.statusCode = 404;
    throw err;
  }

  if (body.isDefault) {
    await Address.updateMany({ customerId, _id: { $ne: addressId } }, { isDefault: false });
  }

  const allowed = [
    "label",
    "name",
    "phone",
    "addressLine",
    "city",
    "state",
    "pincode",
    "latitude",
    "longitude",
    "isDefault",
  ];

  for (const key of allowed) {
    if (body[key] !== undefined) {
      if (key === "label" && body[key] !== null) {
        const normalized = normalizeAddressLabel(body[key]);
        if (!normalized) {
          const err = new Error(`Invalid label. Allowed: ${ADDRESS_LABELS.join(", ")}`);
          err.statusCode = 400;
          throw err;
        }
        address[key] = normalized;
      } else if (key === "phone" && body[key]) {
        const normalizedPhone = normalizeIndianMobile(body[key]);
        if (!normalizedPhone) {
          const err = new Error("Phone must be 10 digits (optional +91 prefix)");
          err.statusCode = 400;
          throw err;
        }
        address[key] = normalizedPhone;
      } else if (key === "latitude" || key === "longitude") {
        if (body[key] !== null && body[key] !== "") {
          const coordNum = Number(body[key]);
          address[key] = Number.isFinite(coordNum) ? coordNum : undefined;
        } else {
          address[key] = body[key];
        }
      } else {
        address[key] = body[key];
      }
    }
  }

  await address.save();
  return address;
};

/**
 * Deletes address with ownership verification and counter slot release.
 */
export const deleteAddressInternal = async ({ customerId, addressId }) => {
  if (!addressId || !mongoose.Types.ObjectId.isValid(addressId)) {
    const err = new Error("Invalid address id");
    err.statusCode = 400;
    throw err;
  }

  const address = await Address.findOneAndDelete({ _id: addressId, customerId });
  if (!address) {
    const err = new Error("Address not found");
    err.statusCode = 404;
    throw err;
  }

  const remainingCount = await Address.countDocuments({ customerId });
  await AddressCounter.updateOne(
    { customerId },
    { $set: { seq: remainingCount } },
    { upsert: true }
  ).catch(() => {});

  return true;
};

/**
 * Sets address as default.
 */
export const setDefaultAddressInternal = async ({ customerId, addressId }) => {
  if (!addressId || !mongoose.Types.ObjectId.isValid(addressId)) {
    const err = new Error("Invalid address id");
    err.statusCode = 400;
    throw err;
  }

  const address = await Address.findOne({ _id: addressId, customerId });
  if (!address) {
    const err = new Error("Address not found");
    err.statusCode = 404;
    throw err;
  }

  await Address.updateMany({ customerId, _id: { $ne: addressId } }, { isDefault: false });
  const updatedAddress = await Address.findByIdAndUpdate(addressId, { isDefault: true }, { returnDocument: "after" });
  return updatedAddress;
};

/**
 * Gets default address for customer.
 */
export const getDefaultAddressInternal = async (customerId) => {
  const address = await Address.findOne({ customerId, isDefault: true }).populate(
    "customerId",
    "fname lname mobileNumber email"
  );
  return address;
};

/**
 * Admin get all addresses.
 */
export const adminGetAllAddressesInternal = async () => {
  return Address.find()
    .populate("customerId", "fname lname mobileNumber email")
    .sort({ createdAt: -1 });
};

/**
 * Admin get address by ID.
 */
export const adminGetAddressByIdInternal = async (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    const err = new Error("Invalid address id");
    err.statusCode = 400;
    throw err;
  }

  const address = await Address.findById(id).populate("customerId", "fname lname mobileNumber email");
  if (!address) {
    const err = new Error("Address not found");
    err.statusCode = 404;
    throw err;
  }
  return address;
};
