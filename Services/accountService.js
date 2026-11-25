import mongoose from "mongoose";
import User from "../Schemas/User.js";
import TechnicianProfile from "../Schemas/TechnicianProfile.js";
import TechnicianKyc from "../Schemas/TechnicianKYC.js";
import Address from "../Schemas/Address.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import Otp from "../Schemas/Otp.js";
import TempUser from "../Schemas/TempUser.js";
import WithdrawalRequest from "../Schemas/WithdrawalRequest.js";

/**
 * Internal Account Service
 * Encapsulates self and admin user account deletion logic with multi-document transactions,
 * active owner safeguards, and snapshot preservation for service bookings.
 */

/**
 * Self account deletion by authenticated user.
 */
export const deleteMyAccountInternal = async ({ userId, tokenRole }) => {
  if (!userId) {
    const err = new Error("Unauthorized");
    err.statusCode = 401;
    throw err;
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const user = await User.findById(userId).session(session);
      if (!user) {
        const err = new Error("ACCOUNT_NOT_FOUND");
        err.statusCode = 404;
        throw err;
      }

      if (tokenRole && user.role !== tokenRole) {
        const err = new Error("ROLE_MISMATCH");
        err.statusCode = 401;
        throw err;
      }

      if (user.role === "Owner") {
        const activeOwners = await User.countDocuments({
          role: "Owner",
          status: "Active",
          _id: { $ne: userId },
        }).session(session);

        if (activeOwners < 1) {
          const err = new Error("OWNER_REQUIRED");
          err.statusCode = 400;
          throw err;
        }
      }

      // Cleanup addresses
      await Address.deleteMany({ customerId: userId }).session(session);
      await Address.deleteMany({ userId }).session(session);

      if (user.role === "Technician") {
        const techProfile = await TechnicianProfile.findOne({ userId })
          .select("_id availableBalancePaise walletBalance reservedBalancePaise reserveBalancePaise outstandingDuesPaise")
          .session(session);

        if (techProfile) {
          const availablePaise = Number(techProfile.availableBalancePaise) || (Number(techProfile.walletBalance) || 0) * 100 || 0;
          const reservedPaise = Number(techProfile.reservedBalancePaise) || 0;
          const reservePaise = Number(techProfile.reserveBalancePaise) || 0;
          const totalActiveBalancePaise = availablePaise + reservedPaise + reservePaise;

          if (totalActiveBalancePaise > 0) {
            const err = new Error(`Cannot delete account with active wallet balance of ₹${(totalActiveBalancePaise / 100).toFixed(2)}. Please withdraw or settle your balance before deleting your account.`);
            err.statusCode = 400;
            err.code = "WALLET_BALANCE_ACTIVE";
            throw err;
          }

          if ((Number(techProfile.outstandingDuesPaise) || 0) > 0) {
            const err = new Error(`Cannot delete account with outstanding dues of ₹${(techProfile.outstandingDuesPaise / 100).toFixed(2)}. Please settle all dues before deleting your account.`);
            err.statusCode = 400;
            err.code = "OUTSTANDING_DUES_EXIST";
            throw err;
          }

          const hasPendingPayout = await WithdrawalRequest.exists({
            technicianId: techProfile._id,
            status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
          });

          if (hasPendingPayout) {
            const err = new Error("Cannot delete account while payout requests are pending or in-flight.");
            err.statusCode = 400;
            err.code = "PENDING_PAYOUTS_EXIST";
            throw err;
          }

          const techProfileId = techProfile._id;
          await ServiceBooking.updateMany(
            { technicianId: techProfileId },
            {
              $set: {
                "technicianSnapshot.name": `${user.fname || ""} ${user.lname || ""}`.trim() || "Unknown",
                "technicianSnapshot.mobile": user.mobileNumber || "",
                "technicianSnapshot.deleted": true,
              },
            },
            { session }
          );

          await TechnicianProfile.deleteOne({ _id: techProfileId }).session(session);
          await TechnicianKyc.deleteOne({ technicianId: techProfileId }).session(session);
        }
      }

      await Otp.deleteMany({ identifier: user.mobileNumber }).session(session);
      await TempUser.deleteMany({ identifier: user.mobileNumber }).session(session);

      await User.deleteOne({ _id: userId }).session(session);
    });

    return true;
  } catch (err) {
    if (err.message === "ACCOUNT_NOT_FOUND") {
      const error = new Error("Account not found");
      error.statusCode = 404;
      throw error;
    }
    if (err.message === "OWNER_REQUIRED") {
      const error = new Error("At least one active owner required");
      error.statusCode = 400;
      throw error;
    }
    if (err.message === "ROLE_MISMATCH") {
      const error = new Error("Unauthorized");
      error.statusCode = 401;
      throw error;
    }
    throw err;
  } finally {
    session.endSession();
  }
};

/**
 * Admin (Owner-only) deletion of target user account by ID.
 */
export const deleteUserByIdInternal = async ({ adminUser, targetUserId }) => {
  if (adminUser?.role !== "Owner") {
    const err = new Error("Owner access only");
    err.statusCode = 403;
    throw err;
  }

  if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
    const err = new Error("Invalid user ID");
    err.statusCode = 400;
    throw err;
  }

  const user = await User.findById(targetUserId);
  if (!user) {
    const err = new Error("User not found");
    err.statusCode = 404;
    throw err;
  }

  if (user.status === "Deleted") {
    const err = new Error("User already deleted");
    err.statusCode = 400;
    throw err;
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await Address.deleteMany({ customerId: targetUserId }).session(session);
      await Address.deleteMany({ userId: targetUserId }).session(session);

      if (user.role === "Technician") {
        const techProfile = await TechnicianProfile.findOne({ userId: targetUserId })
          .select("_id availableBalancePaise walletBalance reservedBalancePaise reserveBalancePaise outstandingDuesPaise")
          .session(session);

        if (techProfile) {
          const availablePaise = Number(techProfile.availableBalancePaise) || (Number(techProfile.walletBalance) || 0) * 100 || 0;
          const reservedPaise = Number(techProfile.reservedBalancePaise) || 0;
          const reservePaise = Number(techProfile.reserveBalancePaise) || 0;
          const totalActiveBalancePaise = availablePaise + reservedPaise + reservePaise;

          if (totalActiveBalancePaise > 0) {
            const err = new Error(`Cannot delete technician account with active wallet balance of ₹${(totalActiveBalancePaise / 100).toFixed(2)}. All funds must be settled prior to account deletion.`);
            err.statusCode = 400;
            err.code = "WALLET_BALANCE_ACTIVE";
            throw err;
          }

          if ((Number(techProfile.outstandingDuesPaise) || 0) > 0) {
            const err = new Error(`Cannot delete technician account with outstanding dues of ₹${(techProfile.outstandingDuesPaise / 100).toFixed(2)}. Unsettled dues must be recovered prior to deletion.`);
            err.statusCode = 400;
            err.code = "OUTSTANDING_DUES_EXIST";
            throw err;
          }

          const hasPendingPayout = await WithdrawalRequest.exists({
            technicianId: techProfile._id,
            status: { $in: ["pending", "requested", "approved", "processing", "manual_review"] },
          });

          if (hasPendingPayout) {
            const err = new Error("Cannot delete technician account while payout requests are pending or in-flight.");
            err.statusCode = 400;
            err.code = "PENDING_PAYOUTS_EXIST";
            throw err;
          }

          await ServiceBooking.updateMany(
            { technicianId: techProfile._id },
            {
              $set: {
                "technicianSnapshot.name": `${user.fname || ""} ${user.lname || ""}`.trim() || "Unknown",
                "technicianSnapshot.mobile": user.mobileNumber || "",
                "technicianSnapshot.deleted": true,
              },
            },
            { session }
          );

          await TechnicianProfile.deleteOne({ _id: techProfile._id }).session(session);
          await TechnicianKyc.deleteOne({ technicianId: techProfile._id }).session(session);
        }
      }

      await Otp.deleteMany({ identifier: user.mobileNumber }).session(session);
      await TempUser.deleteMany({ identifier: user.mobileNumber }).session(session);

      await User.deleteOne({ _id: targetUserId }).session(session);
    });

    return { deletedUserId: targetUserId, role: user.role };
  } catch (err) {
    throw err;
  } finally {
    session.endSession();
  }
};
