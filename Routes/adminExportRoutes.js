import express from "express";
import rateLimit from "express-rate-limit";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { downloadDatabaseZip } from "../Controllers/adminExportController.js";

const router = express.Router();

const exportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: "RATE_LIMIT_EXCEEDED",
    message: "Too many database export attempts, please try again later",
    result: {},
  },
});

router.post(
  "/export/database",
  Auth,
  authorizeRoles("Owner"),
  exportLimiter,
  downloadDatabaseZip
);

export default router;
