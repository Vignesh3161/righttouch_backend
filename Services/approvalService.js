import ApprovalRequest from "../Schemas/ApprovalRequest.js";
import { assertDistinctActors } from "../Middleware/separationOfDuties.js";
import { transition, APPROVAL_TRANSITIONS } from "../Utils/stateMachine.js";
import { writeAuditLog } from "../Utils/audit.js";

/**
 * Shared maker -> verifier -> approver -> executor workflow service.
 * Enforces distinct actors across transitions and writes AuditLog records.
 */
export const requestApproval = async ({
  type,
  entityType,
  entityId,
  amountPaise = 0,
  requestedBy = null,
  actorRole = null,
  requiresDualApproval = false,
  expiresAt = null,
  note = null,
  metadata = {},
  session = null,
}) => {
  const opts = session ? { session } : {};
  const [doc] = await ApprovalRequest.create(
    [
      {
        type,
        entityType,
        entityId,
        amountPaise: Math.max(0, Math.round(Number(amountPaise) || 0)),
        requestedBy: requestedBy || null,
        status: "pending",
        requiresDualApproval: Boolean(requiresDualApproval),
        expiresAt,
        metadata,
        decisions: [
          {
            step: "request",
            actorId: requestedBy || null,
            actorRole,
            note,
            at: new Date(),
          },
        ],
      },
    ],
    opts
  );

  await writeAuditLog({
    action: "APPROVAL_REQUEST_CREATED",
    targetType: "ApprovalRequest",
    targetId: doc._id,
    actor: requestedBy,
    actorRole: actorRole || "System",
    after: { type, entityType, entityId, amountPaise: doc.amountPaise, status: "pending" },
    reason: note,
    session,
  });

  return doc;
};

export const verifyApproval = async ({
  approvalId,
  verifiedBy,
  actorRole = "Admin",
  note = null,
  session = null,
  allowSingleActor = false,
}) => {
  const opts = session ? { session } : {};
  const doc = await ApprovalRequest.findById(approvalId).session(session);
  if (!doc) {
    const err = new Error("Approval request not found");
    err.statusCode = 404;
    throw err;
  }

  if (!allowSingleActor) {
    assertDistinctActors(
      [["Verifier", verifiedBy, "Maker", doc.requestedBy]],
      "Verifier cannot be the same user who created the request"
    );
  }

  const prev = doc.status;
  transition(doc, "status", APPROVAL_TRANSITIONS, "verified");
  doc.verifiedBy = verifiedBy;
  doc.decisions.push({ step: "verify", actorId: verifiedBy, actorRole, note, at: new Date() });
  await doc.save(opts);

  await writeAuditLog({
    action: "APPROVAL_REQUEST_VERIFIED",
    targetType: "ApprovalRequest",
    targetId: doc._id,
    actor: verifiedBy,
    actorRole,
    before: { status: prev },
    after: { status: "verified" },
    reason: note,
    session,
  });

  return doc;
};

export const approveApproval = async ({
  approvalId,
  approvedBy,
  actorRole = "Owner",
  note = null,
  session = null,
  allowSingleActor = false,
}) => {
  const opts = session ? { session } : {};
  const doc = await ApprovalRequest.findById(approvalId).session(session);
  if (!doc) {
    const err = new Error("Approval request not found");
    err.statusCode = 404;
    throw err;
  }

  if (!allowSingleActor) {
    assertDistinctActors(
      [
        ["Approver", approvedBy, "Maker", doc.requestedBy],
        ["Approver", approvedBy, "Verifier", doc.verifiedBy],
      ],
      "Approver must be distinct from maker and verifier"
    );
  }

  const prev = doc.status;
  transition(doc, "status", APPROVAL_TRANSITIONS, "approved");
  doc.approvedBy = approvedBy;
  doc.decisions.push({ step: "approve", actorId: approvedBy, actorRole, note, at: new Date() });
  await doc.save(opts);

  await writeAuditLog({
    action: "APPROVAL_REQUEST_APPROVED",
    targetType: "ApprovalRequest",
    targetId: doc._id,
    actor: approvedBy,
    actorRole,
    before: { status: prev },
    after: { status: "approved" },
    reason: note,
    session,
  });

  return doc;
};

export const rejectApproval = async ({
  approvalId,
  rejectedBy,
  actorRole = "Admin",
  reason = null,
  session = null,
}) => {
  const opts = session ? { session } : {};
  const doc = await ApprovalRequest.findById(approvalId).session(session);
  if (!doc) {
    const err = new Error("Approval request not found");
    err.statusCode = 404;
    throw err;
  }

  const prev = doc.status;
  transition(doc, "status", APPROVAL_TRANSITIONS, "rejected");
  doc.rejectedBy = rejectedBy;
  doc.decisions.push({ step: "reject", actorId: rejectedBy, actorRole, note: reason, at: new Date() });
  await doc.save(opts);

  await writeAuditLog({
    action: "APPROVAL_REQUEST_REJECTED",
    targetType: "ApprovalRequest",
    targetId: doc._id,
    actor: rejectedBy,
    actorRole,
    before: { status: prev },
    after: { status: "rejected" },
    reason,
    session,
  });

  return doc;
};

export const markApprovalExecuted = async ({
  approvalId,
  executedBy,
  actorRole = "Owner",
  note = null,
  session = null,
  allowSingleActor = false,
}) => {
  const opts = session ? { session } : {};
  const doc = await ApprovalRequest.findById(approvalId).session(session);
  if (!doc) {
    const err = new Error("Approval request not found");
    err.statusCode = 404;
    throw err;
  }

  if (!allowSingleActor) {
    assertDistinctActors(
      [
        ["Executor", executedBy, "Maker", doc.requestedBy],
        ["Executor", executedBy, "Approver", doc.approvedBy],
      ],
      "Executor must be distinct from maker and approver"
    );
  }

  const prev = doc.status;
  transition(doc, "status", APPROVAL_TRANSITIONS, "executed");
  doc.executedBy = executedBy;
  doc.decisions.push({ step: "execute", actorId: executedBy, actorRole, note, at: new Date() });
  await doc.save(opts);

  await writeAuditLog({
    action: "APPROVAL_REQUEST_EXECUTED",
    targetType: "ApprovalRequest",
    targetId: doc._id,
    actor: executedBy,
    actorRole,
    before: { status: prev },
    after: { status: "executed" },
    reason: note,
    session,
  });

  return doc;
};

export const listPendingApprovals = async ({ type = null, status = null, limit = 50 } = {}) => {
  const query = {};
  if (type && type !== "all") query.type = type;
  if (status && status !== "all") query.status = status;
  else if (!status) query.status = { $in: ["pending", "verified", "approved"] };

  return ApprovalRequest.find(query)
    .populate("requestedBy", "fname lname role email")
    .populate("verifiedBy", "fname lname role email")
    .populate("approvedBy", "fname lname role email")
    .populate("executedBy", "fname lname role email")
    .sort({ createdAt: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .lean();
};
