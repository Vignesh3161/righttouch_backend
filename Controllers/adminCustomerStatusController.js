import mongoose from "mongoose";
import User from "../Schemas/User.js";
import { writeAuditLog } from "../Utils/audit.js";

/**
 * PUT /api/user/users/customer/:id/status  { status: "Active" | "Blocked", reason }
 * Owner-only. Blocking signs the customer out everywhere (tokenVersion bump);
 * login already refuses Blocked accounts. Every change is audited.
 */
export const setCustomerStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, code: "INVALID_ID", message: "Invalid customer id.", result: {} });
    }
    if (!["Active", "Blocked"].includes(status)) {
      return res.status(400).json({ success: false, code: "INVALID_STATUS", message: "Status must be Active or Blocked.", result: {} });
    }
    if (status === "Blocked" && reason.length < 5) {
      return res.status(422).json({
        success: false,
        code: "REASON_REQUIRED",
        message: "Give a reason of at least 5 characters to block a customer.",
        errors: [{ field: "reason", message: "Reason is required (at least 5 characters)." }],
        result: {},
      });
    }

    const user = await User.findById(id).select("role status tokenVersion fname lname");
    if (!user || user.role !== "Customer") {
      return res.status(404).json({ success: false, code: "NOT_FOUND", message: "Customer not found.", result: {} });
    }
    if (user.status === "Deleted") {
      return res.status(409).json({ success: false, code: "ACCOUNT_DELETED", message: "This account is deleted and cannot be changed.", result: {} });
    }

    const previous = user.status || "Active";
    if (previous !== status) {
      user.status = status;
      if (status === "Blocked") user.tokenVersion = (user.tokenVersion || 0) + 1;
      await user.save();
      await writeAuditLog({
        actor: req.user?.userId || null,
        actorRole: req.user?.role || null,
        action: status === "Blocked" ? "CUSTOMER_BLOCKED" : "CUSTOMER_UNBLOCKED",
        targetType: "User",
        targetId: user._id,
        before: { status: previous },
        after: { status },
        reason: reason || null,
      });
    }

    return res.status(200).json({
      success: true,
      message: status === "Blocked" ? "Customer blocked and signed out." : "Customer unblocked.",
      result: { _id: user._id, status: user.status },
    });
  } catch (err) {
    console.error("setCustomerStatus error:", err.message);
    return res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Could not update the customer. Please try again.", result: {} });
  }
};
