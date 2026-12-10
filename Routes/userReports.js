import express from "express";
import { Auth } from "../Middleware/Auth.js";
import { upload } from "../Utils/bunnyUpload.js";
import {
  customerCreateReport,
  customerGetMyReports,
  customerWithdrawComplaint,
  customerAddEvidence,
  participantSubmitAppeal,
  listReportCategories,
} from "../Controllers/complaintController.js";

const router = express.Router();

router.post("/", Auth, customerCreateReport);
router.get("/mine", Auth, customerGetMyReports);
router.get("/categories", Auth, listReportCategories);
router.post("/:id/withdraw", Auth, customerWithdrawComplaint);
// JSON {images, message} or multipart with up to 5 `images` files.
router.post("/:id/evidence", Auth, upload.array("images", 5), customerAddEvidence);
router.post("/:id/appeal", Auth, participantSubmitAppeal);

export default router;
