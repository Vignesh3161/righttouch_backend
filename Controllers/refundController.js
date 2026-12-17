import Refund from "../Schemas/Refund.js";
import Payment from "../Schemas/Payment.js";
import CreditNote from "../Schemas/CreditNote.js";
import CustomerRefundPayout from "../Schemas/CustomerRefundPayout.js";
import AuditLog from "../Schemas/AuditLog.js";
import RefundOutbox from "../Schemas/RefundOutbox.js";
import ApprovalRequest from "../Schemas/ApprovalRequest.js";
import { getRefundPolicy } from "../Utils/refundPolicy.js";
import {
  previewRefund,
  createRefund,
  verifyRefund,
  approveRefund,
  rejectRefund,
  queueRefundExecution,
  ensureRefundFundsHeld,
  recordManualCustomerPayout,
  retryRefund,
  requestRefundAbandonment,
  approveRefundAbandonment,
} from "../Utils/refundEngine.js";
import { writeAuditLog } from "../Utils/audit.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";
import { ok, fail } from "../Utils/apiResponse.js";
import { recordComplaintManualRefund } from "../Services/complaintRefundService.js";
import {
  assertPaymentInAdminDistrict,
  assertRefundInAdminDistrict,
  buildRefundDistrictScopeFilter,
} from "../Utils/refundScope.js";
import { assertReportInAdminDistrict } from "../Utils/complaintDistrictScope.js";
import { parseObjectIdParam } from "../Utils/safeQuery.js";

const isFinanceStaff = (role) =>
  ["admin", "owner", "finance_approver"].includes(String(role || "").toLowerCase());

const isApproverStaff = (role) =>
  ["owner", "finance_approver"].includes(String(role || "").toLowerCase());

const requireStaff = (req, res) => {
  if (!isFinanceStaff(req.user?.role)) {
    fail(res, 403, "Admin/Owner/Finance Approver access only");
    return false;
  }
  return true;
};

const REFUND_STATUSES = new Set(Refund.schema.path("status").enumValues || []);

const resolveRefundPaymentId = async ({ paymentId = null, bookingId = null } = {}) => {
  if (paymentId) return paymentId;
  if (!bookingId) return null;
  const payment = await Payment.findOne({ bookingId, status: "success" })
    .sort({ createdAt: -1 })
    .select("_id")
    .lean();
  return payment?._id || null;
};

const assertPayoutInAdminDistrict = async (req, payoutId) => {
  const payout = await CustomerRefundPayout.findById(payoutId).select("refundId").lean();
  if (!payout) {
    const err = new Error("Customer payout not found");
    err.statusCode = 404;
    throw err;
  }
  await assertRefundInAdminDistrict(req, payout.refundId);
};

export const adminPreviewRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    const { paymentId: inputPaymentId, bookingId, ...body } = req.body || {};
    const paymentId = await resolveRefundPaymentId({
      paymentId: inputPaymentId,
      bookingId,
    });
    if (!paymentId) return fail(res, 400, "paymentId or bookingId is required");
    await assertPaymentInAdminDistrict(req, paymentId);
    const preview = await previewRefund({ ...body, paymentId });
    return ok(res, 200, "Refund preview", { preview });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message, e.code ? { code: e.code } : undefined);
  }
};

export const adminCreateRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    const {
      paymentId: inputPaymentId,
      bookingId,
      requestedPaise: inputRequestedPaise,
      amount,
      type,
      reason: inputReason,
      faultParty,
      materialCostPaise = 0,
      sharePct = 100,
      speed = "normal",
      reportId = null,
      confirmNetRefundPaise,
      note = null,
    } = req.body || {};

    const paymentId = await resolveRefundPaymentId({
      paymentId: inputPaymentId,
      bookingId,
    });
    const requestedPaise =
      inputRequestedPaise != null
        ? inputRequestedPaise
        : amount != null
          ? Math.round(Number(amount) * 100)
          : null;
    const reason = inputReason || (type ? String(type) : null);

    if (!paymentId || !reason || requestedPaise == null) {
      return fail(res, 400, "paymentId or bookingId, requestedPaise or amount, and reason are required");
    }
    await assertPaymentInAdminDistrict(req, paymentId);
    if (reportId) {
      await assertReportInAdminDistrict(req, reportId);
      const r = await (await import("../Schemas/Report.js")).default.findById(reportId).lean();
      if (!r) return fail(res, 404, "Report not found");
      if (r.status !== "open" && r.status !== "under_review") {
        return fail(res, 409, "Report already resolved");
      }
    }

    const preview = await previewRefund({
      paymentId,
      requestedPaise,
      reason,
      faultParty,
      materialCostPaise,
      sharePct,
      speed,
    });
    const serverNet = preview.netRefundPaise;
    if (confirmNetRefundPaise != null && Math.abs(serverNet - Number(confirmNetRefundPaise)) > 0) {
      return fail(res, 409, "AMOUNT_CHANGED", { serverNetRefundPaise: serverNet });
    }

    const requestIdem = req.get("Idempotency-Key") || req.body.idempotencyKey || null;

    const refund = await createRefund({
      paymentId,
      requestedPaise,
      reason,
      faultParty,
      materialCostPaise,
      sharePct,
      speed,
      reportId,
      initiatedBy: req.user.userId,
      actorRole: req.user.role,
      note,
      idempotencyKey: requestIdem,
    });

    const policy = await getRefundPolicy();
    return ok(res, 201, "Refund draft created — awaiting verification and approval", {
      refund,
      serverNetRefundPaise: serverNet,
      requiresDualApproval: serverNet > policy.REFUND_DUAL_APPROVAL_ABOVE_PAISE,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminVerifyRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    await assertRefundInAdminDistrict(req, req.params.id);
    const { note } = req.body || {};
    const refund = await verifyRefund(req.params.id, req.user.userId, {
      note,
      actorRole: req.user.role,
    });
    return ok(res, 200, "Refund verified — ready for approval", { refund });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminApproveRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    const { note } = req.body || {};
    const refund = await approveRefund(req.params.id, req.user.userId, {
      note,
      actorRole: req.user.role,
    });
    return ok(res, 200, "Refund approved (side effects applied) — ready for execution click", { refund });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRejectRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    await assertRefundInAdminDistrict(req, req.params.id);
    const { reason } = req.body || {};
    const refund = await rejectRefund(req.params.id, req.user.userId, {
      reason,
      actorRole: req.user.role,
    });
    return ok(res, 200, "Refund rejected", { refund });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminExecuteRefund = async (req, res) => {
  try {
    if (!isApproverStaff(req.user?.role)) {
      return fail(res, 403, "Owner or Finance Approver access required to execute refunds");
    }
    const { note } = req.body || {};
    const refund = await queueRefundExecution(req.params.id, req.user.userId, {
      note,
      actorRole: req.user.role,
    });
    return ok(res, 200, "Refund queued for gateway execution", { refund });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRetryRefund = async (req, res) => {
  try {
    if (!isApproverStaff(req.user?.role)) {
      return fail(res, 403, "Owner or Finance Approver access required");
    }
    const refund = await retryRefund(req.params.id, req.user.userId);
    return ok(res, 200, "Refund re-queued", { refund });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRequestRefundAbandonment = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    await assertRefundInAdminDistrict(req, req.params.id);
    const { reason } = req.body || {};
    const result = await requestRefundAbandonment({
      refundId: req.params.id,
      reason,
      requestedBy: req.user.userId,
      actorRole: req.user.role,
    });
    return ok(
      res,
      result.idempotent ? 200 : 201,
      result.idempotent
        ? "Refund abandonment request already pending"
        : "Refund abandonment requested — awaiting Finance approval",
      { refund: result.refund, approval: result.approval, idempotent: Boolean(result.idempotent) }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message, e.code ? { code: e.code } : undefined);
  }
};

export const adminApproveRefundAbandonment = async (req, res) => {
  try {
    if (!isApproverStaff(req.user?.role)) {
      return fail(res, 403, "Owner or Finance Approver access required");
    }
    const { note, reason } = req.body || {};
    const result = await approveRefundAbandonment({
      refundId: req.params.id,
      approvedBy: req.user.userId,
      actorRole: req.user.role,
      note: note || reason || null,
    });
    return ok(
      res,
      200,
      result.alreadyAbandoned ? "Refund already abandoned" : "Refund abandoned",
      result
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message, e.code ? { code: e.code } : undefined);
  }
};

export const adminListRefunds = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    const { status } = req.query;
    if (
      status != null &&
      (typeof status !== "string" || !REFUND_STATUSES.has(status))
    ) {
      return fail(res, 400, "Invalid refund status filter");
    }

    const customerId = parseObjectIdParam(req.query.customerId, "customerId");
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      200,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 100)
    );
    const scope = await buildRefundDistrictScopeFilter(req);
    const q = {
      ...(status ? { status } : {}),
      ...(customerId ? { customerId } : {}),
      ...(scope || {}),
    };

    const [refunds, total] = await Promise.all([
      Refund.find(q)
        .populate({ path: "customerId", select: "fname lname mobileNumber email" })
        .populate({
          path: "paymentId",
          select:
            "bookingId status mode providerPaymentId totalAmountPaise capturedAmountPaise amountRefundedPaise createdAt",
        })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Refund.countDocuments(q),
    ]);
    return ok(
      res,
      200,
      "Refunds",
      { refunds },
      { pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message, e.code ? { code: e.code } : undefined);
  }
};

export const adminCreateCustomerPayoutRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    const { refundId, destination } = req.body;
    if (!refundId || !destination) return fail(res, 400, "refundId and destination are required");
    await assertRefundInAdminDistrict(req, refundId);

    const refund = await Refund.findById(refundId);
    if (!refund) return fail(res, 404, "Refund not found");
    if (!["approved", "failed", "manual_review", "unrefundable_source"].includes(refund.status)) {
      return fail(res, 409, `Refund must be approved before switching to manual_bank rail (current: ${refund.status})`);
    }
    if (refund.rail === "manual_bank") {
      const existingPayout = await CustomerRefundPayout.findOne({ refundId: refund._id }).lean();
      if (existingPayout) {
        return ok(res, 200, "Customer manual bank payout already exists", {
          payout: existingPayout,
          idempotent: true,
        });
      }
      // A high-value manual refund may reach "approved" before its payout is
      // created, so fall through and create the payout now.
    }
    if (refund.providerRefundId) {
      await writeAuditLog({
        action: "CUSTOMER_REFUND_PAYOUT_BLOCKED",
        targetType: "Refund",
        targetId: refund._id,
        actor: req.user.userId,
        actorRole: req.user.role,
        after: { reason: "reverse already submitted to provider", providerRefundId: refund.providerRefundId },
      });
      return fail(res, 409, "RAIL_AUTHORITY_AMBIGUOUS", {
        code: "RAIL_AUTHORITY_AMBIGUOUS",
        detail: "Reverse refund already submitted to provider — reconcile provider status before creating a manual_bank payout refund",
        providerRefundId: refund.providerRefundId,
      });
    }
    const reverseOutbox = await RefundOutbox.findOne({ refundId: refund._id }).lean();
    if (reverseOutbox && ["processing", "done"].includes(reverseOutbox.status)) {
      await writeAuditLog({
        action: "CUSTOMER_REFUND_PAYOUT_BLOCKED",
        targetType: "Refund",
        targetId: refund._id,
        actor: req.user.userId,
        actorRole: req.user.role,
        after: { reason: "reverse outbox already claimed/completed", outboxStatus: reverseOutbox.status },
      });
      return fail(res, 409, "RAIL_AUTHORITY_AMBIGUOUS", {
        code: "RAIL_AUTHORITY_AMBIGUOUS",
        detail: `Reverse outbox is '${reverseOutbox.status}' — reconcile provider status before creating a manual_bank payout refund`,
        outboxStatus: reverseOutbox.status,
      });
    }

    try {
      await ensureRefundFundsHeld(refund);
    } catch (holdError) {
      return fail(
        res,
        holdError.statusCode || 409,
        holdError.message,
        holdError.code ? { code: holdError.code } : undefined
      );
    }

    const policy = await getRefundPolicy();
    if (refund.netRefundPaise > policy.MAX_CUSTOMER_PAYOUT_REFUND_PAISE) {
      return fail(res, 422, "Amount exceeds manual finance threshold");
    }

    const preExisting = await CustomerRefundPayout.findOne({ refundId: refund._id }).lean();
    if (preExisting) {
      await Refund.updateOne(
        { _id: refund._id },
        { $set: { rail: "manual_bank", status: "manual_review" } }
      );
      return ok(res, 200, "Customer manual bank payout already exists", {
        payout: preExisting,
        idempotent: true,
      });
    }

    const customer = await (await import("../Schemas/User.js")).default.findById(refund.customerId).lean();
    const destName = destination.accountName || "";
    const nameMatch = !!customer && !!destName && destName.toLowerCase().includes((customer.fname || "").toLowerCase());

    const payout = await CustomerRefundPayout.create({
      refundId,
      customerId: refund.customerId,
      amountPaise: refund.netRefundPaise,
      destination,
      nameMatch,
      rail: "manual_bank",
      status: "pending_approval",
      idempotencyKey: `crp:${refundId}`,
    });

    await Refund.updateOne({ _id: refund._id }, { $set: { rail: "manual_bank", status: "manual_review" } });
    await import("../Utils/cancellationSettlement.js")
      .then(({ syncCancellationRefundStatus }) =>
        syncCancellationRefundStatus({
          bookingId: refund.bookingId,
          refundId: refund._id,
          status: "manual_review",
        })
      )
      .catch(() => {});
    if (reverseOutbox && reverseOutbox.status === "new") {
      await RefundOutbox.updateOne(
        { _id: reverseOutbox._id, status: "new" },
        { $set: { status: "failed", lastError: "parked: superseded by manual_bank rail" } }
      );
    }

    await ApprovalRequest.create({
      type: "customer_payout",
      entityType: "CustomerRefundPayout",
      entityId: payout._id,
      amountPaise: payout.amountPaise,
      requestedBy: req.user.userId,
      status: "pending",
      requiresDualApproval: true,
      decisions: [{ step: "request", actorId: req.user.userId, actorRole: req.user.role, at: new Date() }],
    });

    await writeAuditLog({
      action: "CUSTOMER_REFUND_PAYOUT_CREATED",
      targetType: "CustomerRefundPayout",
      targetId: payout._id,
      actor: req.user.userId,
      actorRole: req.user.role,
      after: { refundId, amountPaise: payout.amountPaise, nameMatch, rail: "manual_bank" },
    });

    return ok(res, 201, "Customer manual bank refund payout pending approval", { payout });
  } catch (e) {
    if (e?.code === 11000) {
      return fail(res, 409, "Customer manual bank payout already exists", {
        code: "PAYOUT_ALREADY_EXISTS",
      });
    }
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminApproveCustomerPayoutRefund = async (req, res) => {
  try {
    if (!isApproverStaff(req.user?.role)) {
      return fail(res, 403, "Owner or Finance Approver access required");
    }
    const payout = await CustomerRefundPayout.findById(req.params.payoutId);
    if (!payout) return fail(res, 404, "Customer refund payout not found");
    if (payout.status !== "pending_approval") {
      return fail(res, 409, `Cannot approve payout in status '${payout.status}'`);
    }

    const reqDoc = await ApprovalRequest.findOne({
      entityType: "CustomerRefundPayout",
      entityId: payout._id,
    });
    if (reqDoc?.requestedBy) {
      assertDistinctActors(
        [["Approver", req.user.userId, "Requester", reqDoc.requestedBy]],
        "Approver cannot be the same user who created the payout request"
      );
    }

    payout.status = "approved";
    payout.approvedBy = req.user.userId;
    payout.approvedAt = new Date();
    if (!payout.dualApprovedBy.includes(req.user.userId)) {
      payout.dualApprovedBy.push(req.user.userId);
    }
    await payout.save();

    if (reqDoc) {
      reqDoc.status = "approved";
      reqDoc.approvedBy = req.user.userId;
      reqDoc.decisions.push({ step: "approve", actorId: req.user.userId, actorRole: req.user.role, at: new Date() });
      await reqDoc.save();
    }

    await writeAuditLog({
      action: "CUSTOMER_REFUND_PAYOUT_APPROVED",
      targetType: "CustomerRefundPayout",
      targetId: payout._id,
      actor: req.user.userId,
      actorRole: req.user.role,
      after: { status: "approved" },
    });

    return ok(res, 200, "Customer manual bank refund approved for UTR execution", { payout });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};

export const adminRecordCustomerPayoutRefund = async (req, res) => {
  try {
    await assertPayoutInAdminDistrict(req, req.params.payoutId);
    const { utr, payoutMode, mode, proofUrl, proof, transferDate, note } = req.body || {};
    const result = await recordManualCustomerPayout({
      payoutId: req.params.payoutId,
      utr,
      payoutMode: payoutMode || mode || "NEFT",
      proofUrl: proofUrl || proof,
      transferDate,
      recordedBy: req.user.userId,
      actorRole: req.user.role,
      note,
    });
    return ok(
      res,
      200,
      result.idempotent
        ? "Customer manual bank refund already recorded with this UTR"
        : "Customer manual bank refund transfer recorded",
      {
        payout: result.payout,
        refund: result.refund,
        idempotent: Boolean(result.idempotent),
      }
    );
  } catch (e) {
    return fail(
      res,
      e.statusCode || 500,
      e.message,
      e.code ? { code: e.code } : undefined
    );
  }
};

// Deprecated endpoint alias: now records (never initiates) the external
// transfer and enforces the new recorder separation-of-duties rules.
export const adminExecuteCustomerPayoutRefund = async (req, res) => {
  res.set("Deprecation", "true");
  res.set("Link", '</api/admin/refunds/customer-payout/:payoutId/record-transfer>; rel="successor-version"');
  return adminRecordCustomerPayoutRefund(req, res);
};

export const adminRecordComplaintManualRefund = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    await assertReportInAdminDistrict(req, req.params.id);
    const {
      amountPaise,
      amount,
      faultParty,
      destination,
      utr,
      payoutMode,
      mode,
      proofUrl,
      proof,
      transferDate,
      note,
    } = req.body || {};

    const result = await recordComplaintManualRefund({
      reportId: req.params.id,
      amountPaise,
      amount,
      faultParty,
      destination,
      utr,
      payoutMode: payoutMode || mode || "NEFT",
      proofUrl: proofUrl || proof,
      transferDate,
      note,
      actor: req.user,
      actorRole: req.user.role,
      allowSingleActor: String(req.user.role || "").toLowerCase() === "owner",
    });

    return ok(
      res,
      result.requiresApproval ? 202 : 200,
      result.requiresApproval
        ? "Complaint refund created — Owner approval required"
        : result.idempotent
          ? "Complaint refund already recorded with this UTR"
          : "Complaint refund recorded and complaint resolved",
      result
    );
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message, e.code ? { code: e.code } : undefined);
  }
};

export const adminGetRefundDetail = async (req, res) => {
  try {
    if (!requireStaff(req, res)) return;
    await assertRefundInAdminDistrict(req, req.params.id);
    const refund = await Refund.findById(req.params.id)
      .populate({ path: "customerId", select: "fname lname mobileNumber email" })
      .populate({
        path: "paymentId",
        select:
          "bookingId status mode providerPaymentId totalAmountPaise capturedAmountPaise amountRefundedPaise createdAt",
      })
      .lean();
    if (!refund) return fail(res, 404, "Refund not found");

    const payout = await CustomerRefundPayout.findOne({ refundId: refund._id }).lean();
    const creditNote = await CreditNote.findOne({ refundId: refund._id }).lean();
    const abandonmentApproval = refund.abandonApprovalRequestId
      ? await ApprovalRequest.findById(refund.abandonApprovalRequestId).lean()
      : null;
    const auditTrail = await AuditLog.find({
      $or: [
        { targetType: "Refund", targetId: refund._id },
        ...(payout ? [{ targetType: "CustomerRefundPayout", targetId: payout._id }] : []),
      ],
    })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    return ok(res, 200, "Refund detail", {
      refund,
      payout,
      creditNote,
      abandonmentApproval,
      auditTrail,
    });
  } catch (e) {
    return fail(res, e.statusCode || 500, e.message);
  }
};
