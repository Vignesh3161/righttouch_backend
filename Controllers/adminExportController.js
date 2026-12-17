import bcrypt from "bcryptjs";
import User from "../Schemas/User.js";
import { fail } from "../Utils/apiResponse.js";
import { writeAuditLog } from "../Utils/audit.js";
import { streamDatabaseZipExport } from "../Services/adminExportService.js";

/**
 * POST /api/admin/export/database
 *
 * Owner-only, password-verified full database ZIP export.
 */
export const downloadDatabaseZip = async (req, res) => {
  const actorId = req.user?._id || req.user?.userId || null;
  const actorRole = req.user?.role || null;

  try {
    // Override the 60s global timeout in index.js so large ZIP streams aren't cut off.
    if (typeof res.setTimeout === "function") {
      res.setTimeout(300000);
    }

    const rawPassword = req.body?.password;
    if (typeof rawPassword !== "string" || rawPassword.length === 0) {
      return fail(res, 400, "Password is required to download the database", {}, {
        code: "PASSWORD_REQUIRED",
      });
    }

    const user = await User.findById(actorId)
      .select("+password role status")
      .lean();

    if (!user || user.status === "Blocked" || user.status === "Deleted") {
      return fail(res, 401, "Account unavailable", {}, { code: "UNAUTHORIZED" });
    }

    if (String(user.role || "") !== "Owner") {
      return fail(res, 403, "Only Owner can download the database", {}, {
        code: "FORBIDDEN",
      });
    }

    const passwordValid =
      typeof user.password === "string" &&
      user.password.length > 0 &&
      (await bcrypt.compare(rawPassword, user.password));

    if (!passwordValid) {
      await writeAuditLog({
        actor: actorId,
        actorRole,
        action: "DATABASE_EXPORT_DENIED",
        targetType: "System",
        reason: "Invalid password",
        metadata: { ip: req.ip || null },
      });
      return fail(res, 401, "Invalid password", {}, { code: "INVALID_PASSWORD" });
    }

    const datasetsFilter = Array.isArray(req.body?.datasets)
      ? req.body.datasets.map((d) => String(d).trim()).filter(Boolean)
      : null;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `righttouch-db-export-${stamp}.zip`;

    res.status(200);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");

    const { counts, totalRows } = await streamDatabaseZipExport({
      outputStream: res,
      exportedBy: actorId,
      datasetsFilter,
    });

    await writeAuditLog({
      actor: actorId,
      actorRole,
      action: "DATABASE_EXPORT",
      targetType: "System",
      metadata: {
        format: "zip",
        filename,
        totalRows,
        counts,
        ip: req.ip || null,
      },
    });
  } catch (err) {
    console.error("[adminExportController] database export failed:", err);
    if (!res.headersSent) {
      return fail(res, err.statusCode || 500, err.message || "Failed to export database", {}, {
        code: err.code || "DATABASE_EXPORT_FAILED",
      });
    }
    res.end();
  }
};
