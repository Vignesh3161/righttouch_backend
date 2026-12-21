import crypto from "crypto";
import mongoose from "mongoose";
import WarrantyClaim from "../Schemas/WarrantyClaim.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import { ok, fail } from "../Utils/apiResponse.js";
import { writeAuditLog } from "../Utils/audit.js";

const isSafeHttpsUrl = (value) => {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * Parse human warranty period strings like "30 days", "6 months", "1 year", "2 yrs" into days.
 * Returns null if no valid warranty period is configured.
 */
export const parseWarrantyDays = (raw) => {
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  const str = String(raw).trim().toLowerCase();
  if (!str || str === "none" || str === "no warranty" || str === "0") return null;
  const match = str.match(/(\d+(?:\.\d+)?)\s*(day|days|d|week|weeks|w|month|months|mo|year|years|yr|yrs|y)?/);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = match[2] || "days";
  if (unit.startsWith("y")) return Math.round(val * 365);
  if (unit.startsWith("mo")) return Math.round(val * 30);
  if (unit.startsWith("w")) return Math.round(val * 7);
  return Math.round(val);
};

const makeClaimCode = () => `WC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

/** List completed services & delivered products that currently have active warranty. */
export const listWarrantyEligibleItems = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, "Unauthorized");
    const now = new Date();

    const [services, products, existingClaims] = await Promise.all([
      ServiceBooking.find({
        customerId: userId,
        status: "completed",
      })
        .populate("serviceId", "serviceName serviceWarranty warrantyPeriod")
        .sort({ completedAt: -1, updatedAt: -1 })
        .limit(50)
        .lean(),
      ProductBooking.find({
        customerId: userId,
        status: { $in: ["completed", "delivered"] },
      })
        .populate("productId", "productName warrantyPeriod")
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
      WarrantyClaim.find({
        customerId: userId,
        status: { $in: ["submitted", "under_review", "approved", "visit_scheduled"] },
      })
        .select("sourceType sourceId status claimCode")
        .lean(),
    ]);

    const openClaimMap = new Map(existingClaims.map((c) => [`${c.sourceType}:${c.sourceId}`, c]));
    const items = [];

    for (const b of services) {
      const label = b.serviceId?.serviceWarranty || b.serviceId?.warrantyPeriod || null;
      const days = parseWarrantyDays(label);
      if (!days) continue;
      const startAt = b.completedAt || b.updatedAt || b.createdAt;
      const expiresAt = new Date(new Date(startAt).getTime() + days * 86400000);
      const remainingDays = Math.ceil((expiresAt.getTime() - now.getTime()) / 86400000);
      const key = `service_booking:${b._id}`;
      items.push({
        sourceType: "service_booking",
        sourceId: String(b._id),
        title: b.serviceId?.serviceName || b.serviceName || "Service",
        warrantyPeriodLabel: String(label),
        warrantyStartAt: startAt,
        warrantyExpiresAt: expiresAt,
        isEligible: remainingDays >= 0,
        remainingDays: Math.max(0, remainingDays),
        activeClaim: openClaimMap.get(key) || null,
      });
    }

    for (const p of products) {
      const label = p.productId?.warrantyPeriod || null;
      const days = parseWarrantyDays(label);
      if (!days) continue;
      const startAt = p.deliveredAt || p.updatedAt || p.createdAt;
      const expiresAt = new Date(new Date(startAt).getTime() + days * 86400000);
      const remainingDays = Math.ceil((expiresAt.getTime() - now.getTime()) / 86400000);
      const key = `product_booking:${p._id}`;
      items.push({
        sourceType: "product_booking",
        sourceId: String(p._id),
        title: p.productId?.productName || "Product Order",
        warrantyPeriodLabel: String(label),
        warrantyStartAt: startAt,
        warrantyExpiresAt: expiresAt,
        isEligible: remainingDays >= 0,
        remainingDays: Math.max(0, remainingDays),
        activeClaim: openClaimMap.get(key) || null,
      });
    }

    return ok(res, 200, "Warranty eligible items", { items });
  } catch (err) {
    return fail(res, 500, "Failed to load warranty items", { error: err.message });
  }
};

export const createWarrantyClaim = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, "Unauthorized");
    const { sourceType, sourceId, issueTitle, issueDescription, evidenceImages } = req.body || {};

    if (!["service_booking", "product_booking"].includes(sourceType)) {
      return fail(res, 400, "Invalid sourceType");
    }
    if (!sourceId || !mongoose.Types.ObjectId.isValid(sourceId)) {
      return fail(res, 400, "Valid sourceId is required");
    }
    if (!issueTitle?.trim() || !issueDescription?.trim()) {
      return fail(res, 400, "Issue title and description are required");
    }

    const existing = await WarrantyClaim.findOne({
      customerId: userId,
      sourceType,
      sourceId,
      status: { $in: ["submitted", "under_review", "approved", "visit_scheduled"] },
    }).lean();
    if (existing) {
      return fail(res, 409, `An active warranty claim (${existing.claimCode}) already exists for this item.`);
    }

    let itemTitle = "Item";
    let warrantyPeriodLabel = "";
    let warrantyStartAt = new Date();
    let serviceId = null;
    let productId = null;
    let districtId = null;

    if (sourceType === "service_booking") {
      const b = await ServiceBooking.findOne({ _id: sourceId, customerId: userId })
        .populate("serviceId", "serviceName serviceWarranty warrantyPeriod")
        .lean();
      if (!b || b.status !== "completed") return fail(res, 404, "Completed service booking not found");
      warrantyPeriodLabel = b.serviceId?.serviceWarranty || b.serviceId?.warrantyPeriod || "";
      itemTitle = b.serviceId?.serviceName || b.serviceName || "Service";
      warrantyStartAt = b.completedAt || b.updatedAt || b.createdAt;
      serviceId = b.serviceId?._id || null;
      districtId = b.districtId || null;
    } else {
      const p = await ProductBooking.findOne({ _id: sourceId, customerId: userId })
        .populate("productId", "productName warrantyPeriod")
        .lean();
      if (!p) return fail(res, 404, "Product order not found");
      warrantyPeriodLabel = p.productId?.warrantyPeriod || "";
      itemTitle = p.productId?.productName || "Product";
      warrantyStartAt = p.deliveredAt || p.updatedAt || p.createdAt;
      productId = p.productId?._id || null;
      districtId = p.districtId || null;
    }

    const days = parseWarrantyDays(warrantyPeriodLabel);
    if (!days) {
      return fail(res, 400, "This item does not have an active warranty period configured.");
    }
    const warrantyExpiresAt = new Date(new Date(warrantyStartAt).getTime() + days * 86400000);
    if (warrantyExpiresAt.getTime() < Date.now()) {
      return fail(res, 400, "The warranty period for this item has expired.");
    }

    const sanitizedImages = Array.isArray(evidenceImages)
      ? evidenceImages.slice(0, 5).map((u) => String(u).trim()).filter(isSafeHttpsUrl)
      : [];

    const claim = await WarrantyClaim.create({
      claimCode: makeClaimCode(),
      customerId: userId,
      districtId,
      sourceType,
      sourceId,
      serviceId,
      productId,
      itemTitle,
      warrantyPeriodLabel: String(warrantyPeriodLabel),
      warrantyStartAt,
      warrantyExpiresAt,
      issueTitle: issueTitle.trim(),
      issueDescription: issueDescription.trim(),
      evidenceImages: sanitizedImages,
      status: "submitted",
    });

    return ok(res, 201, "Warranty claim submitted", claim);
  } catch (err) {
    return fail(res, 500, "Failed to submit warranty claim", { error: err.message });
  }
};

export const listMyWarrantyClaims = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const claims = await WarrantyClaim.find({ customerId: userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return ok(res, 200, "My warranty claims", { claims });
  } catch (err) {
    return fail(res, 500, "Failed to load warranty claims", { error: err.message });
  }
};

export const adminListWarrantyClaims = async (req, res) => {
  try {
    const filter = {};
    if (req.query.status && req.query.status !== "all") {
      filter.status = String(req.query.status);
    }
    if (req.user?.role !== "Owner") {
      const scope = Array.isArray(req.scopedDistrictIds) ? req.scopedDistrictIds : [];
      if (scope.length === 0) {
        return ok(res, 200, "Warranty claims", { claims: [] });
      }
      filter.districtId = { $in: scope };
    }
    const claims = await WarrantyClaim.find(filter)
      .populate("customerId", "fname lname mobileNumber email")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    return ok(res, 200, "Warranty claims", { claims });
  } catch (err) {
    return fail(res, 500, "Failed to list warranty claims", { error: err.message });
  }
};

export const adminUpdateWarrantyClaim = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return fail(res, 400, "Invalid warranty claim ID");
    }
    const existingClaim = await WarrantyClaim.findById(id).lean();
    if (!existingClaim) return fail(res, 404, "Warranty claim not found");
    if (req.user?.role !== "Owner") {
      const scope = Array.isArray(req.scopedDistrictIds) ? req.scopedDistrictIds.map(String) : [];
      if (!existingClaim.districtId || !scope.includes(String(existingClaim.districtId))) {
        return fail(res, 403, "Warranty claim is outside your assigned districts");
      }
    }

    const { status, adminNotes, resolutionNotes, assignedTechnicianId, visitScheduledAt } = req.body || {};
    const validStatuses = ["submitted", "under_review", "approved", "visit_scheduled", "resolved", "rejected"];
    if (status && !validStatuses.includes(status)) {
      return fail(res, 400, "Invalid warranty claim status");
    }
    const update = {
      reviewedBy: req.user?.userId || null,
    };
    if (status) update.status = status;
    if (typeof adminNotes === "string") update.adminNotes = adminNotes.trim();
    if (typeof resolutionNotes === "string") update.resolutionNotes = resolutionNotes.trim();
    if (assignedTechnicianId !== undefined) {
      if (assignedTechnicianId && !mongoose.Types.ObjectId.isValid(assignedTechnicianId)) {
        return fail(res, 400, "Invalid assignedTechnicianId");
      }
      update.assignedTechnicianId = assignedTechnicianId || null;
    }
    if (visitScheduledAt !== undefined && visitScheduledAt !== null && visitScheduledAt !== "") {
      const parsedDate = new Date(visitScheduledAt);
      if (Number.isNaN(parsedDate.getTime())) {
        return fail(res, 400, "Invalid visitScheduledAt date");
      }
      update.visitScheduledAt = parsedDate;
    }
    if (status === "resolved") update.resolvedAt = new Date();

    const updated = await WarrantyClaim.findByIdAndUpdate(id, { $set: update }, { returnDocument: "after" });
    if (!updated) return fail(res, 404, "Warranty claim not found");
    await writeAuditLog({
      actorId: req.user?.userId,
      actorRole: req.user?.role,
      action: "WARRANTY_CLAIM_UPDATED",
      targetType: "WarrantyClaim",
      targetId: id,
      before: { status: existingClaim.status },
      after: { status: updated.status },
    }).catch(() => {});
    return ok(res, 200, "Warranty claim updated", updated);
  } catch (err) {
    return fail(res, 500, "Failed to update warranty claim", { error: err.message });
  }
};
