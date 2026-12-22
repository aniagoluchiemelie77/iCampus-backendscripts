import express from "express";
import multer from "multer";
import path from "path";
import { protect, idempotencyMiddleware, upload } from "../../middleware/auth.js";
import {
  manageExceptions,
  createLectureSchedule,
  createAssessment,
  deleteLecture,
  fetchLectureAttendanceReport,
  uploadCourseMaterial,
  deleteCourseMaterial,
  createCourseContent,
  extractCourseContentFromImage,
  editCourseContent,
  deleteCourseContent,
  createCourseAssignment,
  uploadAssignmentAttachments,
  deleteCourseAssignment,
  getAssessmentReport,
  editLectures,
  getCourseGradebook,
} from "../../controllers/classActions.js";
import {
  fetchAllCourseAssessments,
  fetchLecturersLecturesTimeline,
  fetchLecturerEnrolledCourses,
} from "../../controllers/fetchActions.js";

const router = express.Router();
const allowedMaterialTypes = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);
const allowedMaterialExtensions =
  /\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|csv|jpe?g|png|webp|heic|heif)$/i;
const courseMaterialUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    if (
      allowedMaterialTypes.has(file.mimetype) ||
      allowedMaterialExtensions.test(path.extname(file.originalname || ""))
    ) {
      return callback(null, true);
    }
    return callback(new Error("Unsupported course material file type."));
  },
});
const assignmentAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 6 },
  fileFilter: (req, file, callback) => {
    if (
      allowedMaterialTypes.has(file.mimetype) ||
      allowedMaterialExtensions.test(path.extname(file.originalname || ""))
    ) {
      return callback(null, true);
    }
    return callback(new Error("Unsupported assignment attachment type."));
  },
});

router.get("/courses/fetch-my-courses", protect, fetchLecturerEnrolledCourses);
router.get("/lectures/timeline", protect, fetchLecturersLecturesTimeline);
router.post(
  "/courses/addCourseContent/:courseId",
  protect,
  idempotencyMiddleware,
  createCourseContent,
);
router.post(
  "/courses/extractCourseContent/:courseId",
  protect,
  upload.single("image"),
  extractCourseContentFromImage,
);
router.put(
  "/courses/editCourseContent/:courseId",
  protect,
  idempotencyMiddleware,
  editCourseContent,
);
router.delete(
  "/courses/deleteCourseContent/:courseId",
  protect,
  idempotencyMiddleware,
  deleteCourseContent,
);
router.post(
  "/courses/uploadMaterial/:courseId",
  protect,
  idempotencyMiddleware,
  (req, res, next) => {
    courseMaterialUpload.single("file")(req, res, (error) => {
      if (!error) return next();
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({
        message:
          error.code === "LIMIT_FILE_SIZE"
            ? "File is too large. Upload a file under 15 MB."
            : error.message || "Invalid course material file.",
      });
    });
  },
  uploadCourseMaterial,
);
router.delete(
  "/courses/deleteMaterial/:courseId",
  protect,
  idempotencyMiddleware,
  deleteCourseMaterial,
);
router.post("/courses/:courseId/assignments", protect, createCourseAssignment);
router.post(
  "/courses/:courseId/assignments/upload",
  protect,
  idempotencyMiddleware,
  assignmentAttachmentUpload.array("files", 6),
  uploadAssignmentAttachments,
);
router.delete(
  "/courses/:courseId/assignments/:assignmentId",
  protect,
  deleteCourseAssignment,
);
router.patch(
  "/exceptions/:id/status",
  protect,
  idempotencyMiddleware,
  manageExceptions,
);
router.post(
  "/courses/:courseId/lectures/createSchedule",
  protect,
  idempotencyMiddleware,
  createLectureSchedule,
);
router.post(
  "/courses/:courseId/assessments",
  protect,
  idempotencyMiddleware,
  createAssessment,
);
router.get(
  "/courses/:courseId/assessments",
  protect,
  fetchAllCourseAssessments,
);
router.get("/tests/:testId/analysis-data", protect, getAssessmentReport);
router.put(
  "/courses/:courseId/lectures/:lectureId/edit",
  protect,
  idempotencyMiddleware,
  editLectures,
);
router.delete(
  "/lectures/:lectureId",
  protect,
  idempotencyMiddleware,
  deleteLecture,
);
router.post(
  "/lectures/:lectureId/report",
  protect,
  idempotencyMiddleware,
  fetchLectureAttendanceReport,
);
router.get(
  "/:courseId/get-performance-analysis",
  protect,
  getCourseGradebook,
);

export default router;
