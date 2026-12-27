import express from "express";
import multer from "multer";
import path from "path";
import { protect, idempotencyMiddleware } from "../../middleware/auth.js";
import {
  submitLectureException,
  checkTestStatus,
  compareStudentFacesWithGemini,
  submitAssessment,
  uploadAssessmentProctoringVideo,
  submitOnlineClassAttendance,
} from "../../controllers/classActions.js";
import {
  fetchStudentsLecturesTimeline,
  fetchStudentsEnrolledCourses,
} from "../../controllers/fetchActions.js";

const router = express.Router();

const allowedVideoTypes = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);
const allowedVideoExt = /\.(mp4|mov|webm)$/i;
const proctoringVideoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    if (
      allowedVideoTypes.has(file.mimetype) ||
      allowedVideoExt.test(path.extname(file.originalname || ""))
    ) {
      return callback(null, true);
    }
    return callback(new Error("Only MP4, MOV, or WebM proctoring videos are allowed."));
  },
});

const handleProctoringUpload = (req, res, next) => {
  proctoringVideoUpload.single("video")(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Proctoring video exceeds the 50 MB upload limit."
        : err.message || "Invalid proctoring video upload.";
    return res.status(400).json({ success: false, message });
  });
};

router.get("/lectures/timeline", protect, fetchStudentsLecturesTimeline);
router.post(
  "/submit-attendance",
  protect,
  idempotencyMiddleware,
  submitOnlineClassAttendance,
);
router.post(
  "/attendance/verify-student",
  protect,
  idempotencyMiddleware,
  compareStudentFacesWithGemini,
);
router.get("/courses/fetch-my-courses", protect, fetchStudentsEnrolledCourses);
router.post(
  "/exceptions/submit",
  protect,
  idempotencyMiddleware,
  submitLectureException,
);
router.post(
  "/test/proctoring-video",
  protect,
  handleProctoringUpload,
  uploadAssessmentProctoringVideo,
);
router.post("/test/submit", protect, idempotencyMiddleware, submitAssessment);
router.get(
  "/courses/:courseId/assessments/:assessmentId/check-status",
  protect,
  checkTestStatus,
);

export default router;
