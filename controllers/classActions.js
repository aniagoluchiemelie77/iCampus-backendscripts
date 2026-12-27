import path from "path";
import { storage, db } from "../config/firebaseAdmin.js";
import { issueIdentityProof } from "../utils/attendanceSecurity.js";
import { assessProctoring } from "../utils/assessmentProctoring.js";
import {
  formatLectureClock,
  formatLectureDateTime,
  localDateKey,
  resolveLectureTime,
  toDate,
  wallClockToDate,
} from "../utils/lectureTime.js";
import { v4 as uuidv4 } from "uuid";
import {
  REMINDER_DAY_MINUTES,
  REMINDER_LATE_MINUTES,
  REMINDER_LEAD_MINUTES,
  assessmentAccessState,
  assessmentDeadline,
  assessmentSubmissionDeadline,
  assessmentReminderText,
  dueAssessmentReminders,
} from "../utils/assessmentReminders.js";
import {
  User,
  Exceptions,
  Transactions,
  Assessment,
  TestSubmission,
  Lectures,
  Course,
  Attendance,
  TaxEntries,
} from "../tableDeclarations.js";
import { createNotification } from "../services/notification.js";
import { generateTestAnalysisPDF } from "../templates/courseAssessmentTemplate.js";
import {
  generateNotificationId,
  generateExceptionId,
  generateTransactionId,
  generateLectureId,
  generateAssessmentId,
  generateAssignmentId,
  generateSubmissionId,
  generateCourseId,
} from "../utils/idGenerator.js";
import crypto from "crypto";
import { Bucket } from "@upstash/blob";
import { generateAttendancePDF } from "../templates/courseAttendanceTemplate.js";
import { GoogleGenAI } from "@google/genai";
import axios from "axios";
import { logControllerPerformance } from "../utils/eventLogger.js";
import { prepareLectureData } from "../utils/onlineClassLinkGenerator.js";
import { setImmediate } from "timers";
import {
  compareFaces,
  getReferenceImage,
  normalizeSelfieData,
} from "../utils/faceVerification.js";
import {
  gradeSubmission,
  questionProblem,
  stripAnswerKeys,
} from "../utils/assessmentGrading.js";
import {
  geminiModel,
  isGeminiQuotaError,
  isGeminiUnavailableError,
  isGeminiTransientError,
  generateGeminiContent,
  GEMINI_BUSY_MESSAGE,
} from "../utils/gemini.js";
import { detectAcademicSessionRecap } from "./academicRecapController.js";
import { recordDetectedSessions } from "../utils/academicCalendar.js";
import {
  FACE_COMPARISON_INSTRUCTIONS,
  LECTURER_COURSE_EXTRACTION_PROMPT,
  STUDENT_COURSE_EXTRACTION_PROMPT,
  buildCourseImageExtractionPrompt,
} from "../utils/aiPrompts.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const checkContentAuthorization = async (userId, course) => {
  if (course.lecturerIds && course.lecturerIds.includes(userId)) {
    return true;
  }
  return false;
};
const EXCEPTION_CATEGORIES = [
  "Medical",
  "Family Emergency",
  "Technical Issue",
  "Personal",
  "Other",
];

export const submitLectureException = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "submitLectureExceptionController";
  const action = "submitLectureException";
  const fail = (status, message, extra = {}) => {
    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "error", message),
    );
    return res.status(status).json({ success: false, message, ...extra });
  };

  try {
    const { courseId, lectureId, reasonCategory } = req.body || {};
    const reason = String(req.body?.reason || "").trim();
    const studentId = req.user?.uid || req.user?.id;
    if (!courseId || !lectureId) {
      return fail(400, "Select the lecture you will miss.");
    }
    if (!reason || reason.length > 1000) {
      return fail(400, "Give a reason of up to 1000 characters.");
    }
    const category = EXCEPTION_CATEGORIES.includes(reasonCategory)
      ? reasonCategory
      : "Other";

    const [lectureQuery, courseQuery] = await Promise.all([
      Lectures.where("id", "==", lectureId).limit(1).get(),
      Course.where("courseId", "==", courseId).limit(1).get(),
    ]);
    if (lectureQuery.empty) return fail(404, "Lecture not found.");
    const lectureData = lectureQuery.docs[0].data();
    if (lectureData.courseId && lectureData.courseId !== courseId) {
      return fail(400, "That lecture is not part of this course.");
    }
    const lectureTopic = lectureData.topicName || lectureData.title || "Lecture";
    const courseData = courseQuery.empty ? {} : courseQuery.docs[0].data();
    const courseInfo = {
      courseTitle:
        courseData.courseTitle || req.body?.courseInfo?.courseTitle || "Course",
      courseCode:
        courseData.courseCode || req.body?.courseInfo?.courseCode || "",
    };

    const now = new Date();
    const exceptionId = `${generateExceptionId(courseId, lectureId)}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;

    const outcome = await db.runTransaction(async (t) => {
      const [userSnap, duplicateSnap] = await Promise.all([
        t.get(User.where("uid", "==", studentId).limit(1)),
        t.get(
          Exceptions.where("studentId", "==", studentId)
            .where("lectureId", "==", lectureId)
            .limit(1),
        ),
      ]);
      if (userSnap.empty) return { error: [404, "User not found"] };
      if (!duplicateSnap.empty) {
        return { error: [409, "You already requested an exception for this lecture."] };
      }
      const user = userSnap.docs[0].data();

      const exception = {
        id: exceptionId,
        studentId,
        studentInfo: {
          fullname: `${user.firstname || ""} ${user.lastname || ""}`.trim(),
          matricNumber: user.matricNumber || "N/A",
        },
        courseInfo,
        courseId,
        lectureId,
        reason,
        reasonCategory: category,
        status: "pending",
        date: now.toISOString(),
        createdAt: now,
        updatedAt: now,
      };
      t.set(Exceptions.doc(exceptionId), exception);
      return { exception };
    });

    if (outcome.error) return fail(...outcome.error);

    setImmediate(async () => {
      try {
        await createNotification({
          notificationId: generateNotificationId("classroom"),
          isRead: false,
          recipientId: studentId,
          category: "classroom",
          actionType: "EXCEPTION_SUBMITTED",
          title: "Exception Submitted",
          message: `Your exception for ${courseInfo.courseTitle} was submitted to your lecturer for review.`,
          saveToDb: true,
          payload: {
            exceptionId,
            courseTitle: courseInfo.courseTitle,
            lectureTitle: lectureTopic,
          },
          sendEmail: false,
          sendPush: true,
          sendSocket: true,
        });
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error("Background task error in submitLectureException:", bgError);
      }
    });

    return res.status(200).json({
      success: true,
      message: "Exception submitted successfully",
      exception: {
        ...outcome.exception,
        createdAt: outcome.exception.createdAt.toISOString(),
        updatedAt: outcome.exception.updatedAt.toISOString(),
      },
    });
  } catch (error) {
    console.error("submitLectureException error:", error);
    return fail(500, "Could not submit the exception. Please try again.");
  }
};
export const checkTestStatus = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "checkTestStatusController";
  const action = "checkTestStatus";
  try {
    const { assessmentId } = req.params;
    const studentId = req.user?.uid || req.user?.id;
    const [assessmentQuery, submissionQuery] = await Promise.all([
      Assessment.where("id", "==", assessmentId).limit(1).get(),
      TestSubmission.where("testId", "==", assessmentId)
        .where("studentId", "==", studentId)
        .limit(1)
        .get(),
    ]);

    if (assessmentQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Assessment not found",
      );
      return res.status(404).json({ message: "Assessment not found" });
    }

    const testDoc = assessmentQuery.docs[0];
    const test = { id: testDoc.id, ...testDoc.data() };
    const hasSubmitted = !submissionQuery.empty;
    const accessState = assessmentAccessState(test);

    const courseQuery = await Course.where("courseId", "==", test.courseId)
      .limit(1)
      .get();
    const isCourseLecturer =
      !courseQuery.empty &&
      (await checkContentAuthorization(studentId, courseQuery.docs[0].data()));
    // Drafts are invisible to students.
    if (!isCourseLecturer && !test.isPublished) {
      return res.status(404).json({ message: "Assessment not found" });
    }

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });

    return res.status(200).json({
      hasSubmitted: hasSubmitted,
      accessState,
      // Answer keys never leave the server for students; grading happens
      // in submitAssessment.
      test: isCourseLecturer ? test : stripAnswerKeys(test),
    });
  } catch (error) {
    console.error("Error checking test status:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res
      .status(500)
      .json({ message: "Server error checking assessment status" });
  }
};
export const manageExceptions = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "manageExceptionsController";
  const action = "manageExceptions";
  try {
    const { id } = req.params;
    const { status } = req.body;
    const currentLecturerUid = req.user?.uid || req.user?.id;

    const exceptionQuery = await Exceptions.where("id", "==", id)
      .limit(1)
      .get();
    if (exceptionQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Lecture Exception not found",
      );
      return res.status(404).json({ message: "Lecture Exception not found" });
    }

    const exceptionDocRef = exceptionQuery.docs[0].ref;
    const exception = exceptionQuery.docs[0].data();

    if (exception.status !== "pending") {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "This exception has already been processed",
      );
      return res
        .status(400)
        .json({ message: "This exception has already been processed" });
    }

    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ message: "Status must be approved or rejected." });
    }
    const courseQuery = await Course.where("courseId", "==", exception.courseId)
      .limit(1)
      .get();
    if (
      courseQuery.empty ||
      !(await checkContentAuthorization(currentLecturerUid, courseQuery.docs[0].data()))
    ) {
      return res
        .status(403)
        .json({ message: "Only this course's lecturers can review its exceptions." });
    }

    const now = new Date();
    await db.runTransaction(async (t) => {
      const fresh = await t.get(exceptionDocRef);
      if (fresh.data()?.status !== "pending") {
        throw new Error("This exception has already been processed");
      }
      t.update(exceptionDocRef, {
        status: status,
        reviewedBy: currentLecturerUid,
        updatedAt: now,
      });
    });
    setImmediate(async () => {
      try {
        const [studentQuery, lectureQuery] = await Promise.all([
          User.where("uid", "==", exception.studentId).limit(1).get(),
          Lectures.where("id", "==", exception.lectureId).limit(1).get(),
        ]);

        let studentEmail = "";
        let studentUid = exception.studentId;
        if (!studentQuery.empty) {
          const studentData = studentQuery.docs[0].data();
          studentEmail = studentData.email;
          studentUid = studentData.uid;
        }

        let lectureTopicName = "your course";
        if (!lectureQuery.empty) {
          const lectureData = lectureQuery.docs[0].data();
          lectureTopicName =
            lectureData.topicName || lectureData.title || "your course";
        }

        await createNotification({
          notificationId: generateNotificationId("classroom"),
          recipientId: studentUid,
          isRead: false,
          category: "classroom",
          actionType: "EXCEPTION_UPDATED",
          title: `Exception ${status === "approved" ? "Approved" : "Rejected"}`,
          message: `Your lecture exception request for ${lectureTopicName} has been ${status}.`,
          recipientEmail: studentEmail,
          sendEmail: !!studentEmail,
          sendPush: true,
          sendSocket: true,
          saveToDb: true,
          payload: {
            exceptionId: id,
            status,
            courseTitle: exception.courseInfo?.courseTitle,
          },
        });
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error(
          "Background notification error in manageExceptions:",
          bgError,
        );
      }
    });

    return res.status(200).json({
      success: true,
      message: `Exception ${status} successfully.`,
    });
  } catch (error) {
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({ message: error.message });
  }
};
export const createAssessment = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createAssessmentController";
  const action = "createAssessment";
  try {
    const { courseId } = req.params;
    const {
      id,
      title,
      questions,
      duration,
      isPublished,
      totalMarks,
      status,
      scheduledStart,
      dueDate,
      assessmentType = "Test",
      endTime,
    } = req.body;

    let assessmentData;
    let shouldNotify = false;
    const now = new Date();

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Course not found",
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    // Only this course's lecturers may create or edit its assessments.
    const requesterUid = req.user?.uid || req.user?.id;
    if (!(await checkContentAuthorization(requesterUid, course))) {
      return res.status(403).json({
        message: "Only this course's lecturers can manage its assessments.",
      });
    }

    // The lecturer must supply a valid answer key for every question before
    // students can sit the test (the app checks too; this can't be skipped).
    if (isPublished) {
      if (!Array.isArray(questions) || questions.length === 0) {
        return res
          .status(400)
          .json({ message: "Add at least one question before publishing." });
      }
      const badIndex = questions.findIndex((q) => questionProblem(q));
      if (badIndex >= 0) {
        return res.status(400).json({
          message: `Question ${badIndex + 1}: ${questionProblem(questions[badIndex])}.`,
        });
      }
    }

    let assessmentId = id;
    let existingAssessment = null;

    if (id) {
      const assessmentQuery = await Assessment.where("id", "==", id)
        .limit(1)
        .get();
      if (!assessmentQuery.empty) {
        existingAssessment = {
          id: assessmentQuery.docs[0].id,
          ...assessmentQuery.docs[0].data(),
        };
      }
    }

    if (existingAssessment && existingAssessment.courseId !== courseId) {
      // An id from another course must not let a lecturer overwrite it.
      return res
        .status(403)
        .json({ message: "This assessment belongs to another course." });
    }

    if (existingAssessment) {
      if (!existingAssessment.isPublished && isPublished) {
        shouldNotify = true;
      }

      assessmentData = {
        title,
        questions,
        duration,
        totalMarks,
        isPublished,
        status,
        scheduledStart,
        dueDate,
        endTime,
        updatedAt: now,
      };

      await Assessment.doc(assessmentId).update(assessmentData);
      assessmentData = {
        id: assessmentId,
        ...existingAssessment,
        ...assessmentData,
      };
    } else {
      assessmentId = generateAssessmentId(course.courseId, assessmentType);

      assessmentData = {
        id: assessmentId,
        courseId,
        title,
        questions,
        duration,
        totalMarks,
        isPublished,
        status,
        scheduledStart,
        dueDate,
        endTime,
        createdAt: now,
        updatedAt: now,
      };

      await Assessment.doc(assessmentId).set(assessmentData);
      const existingTests = course.tests || [];
      if (!existingTests.includes(assessmentId)) {
        await courseDocRef.update({
          tests: [...existingTests, assessmentId],
          updatedAt: now,
        });
      }

      if (isPublished) shouldNotify = true;
    }
    if (
      shouldNotify &&
      course.studentsEnrolled &&
      course.studentsEnrolled.length > 0
    ) {
      setImmediate(async () => {
        try {
          const enrolledUids = course.studentsEnrolled;
          const studentChunks = [];
          for (let i = 0; i < enrolledUids.length; i += 10) {
            studentChunks.push(enrolledUids.slice(i, i + 10));
          }

          const enrolledStudentsList = [];
          for (const chunk of studentChunks) {
            const studentsQuery = await User.where("uid", "in", chunk)
              .where("usertype", "==", "student")
              .get();
            studentsQuery.forEach((doc) => {
              enrolledStudentsList.push(doc.data());
            });
          }

          const formattedDate = scheduledStart
            ? new Date(scheduledStart).toLocaleDateString()
            : "";
          const formattedTime = scheduledStart
            ? new Date(scheduledStart).toLocaleTimeString()
            : "";

          const notificationPromises = enrolledStudentsList.map((student) =>
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "TEST_CREATED",
              title: "New Assessment Posted",
              message: `A new test "${title}" has been posted for ${course.courseCode || course.title}.`,
              recipientEmail: student.email,
              sendEmail: false,
              payload: {
                userName: student.firstname,
                courseTitle: course.courseTitle || course.title,
                assessmentId,
                testTitle: title,
                dueDate,
                date: formattedDate,
                time: formattedTime,
                course,
              },
              entityId: assessmentId,
              entityType: "assessment",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );

          await Promise.all(notificationPromises);
          logControllerPerformance(
            controllerName,
            action,
            startTime,
            "success",
          );
        } catch (err) {
          console.error("Assessment Background Notification Error:", err);
        }
      });
    } else {
      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
    }

    return res.status(existingAssessment ? 200 : 200).json({
      message: isPublished ? "Assessment Published" : "Draft Synced",
      data: assessmentData,
    });
  } catch (error) {
    console.error("Assessment Error:", error);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({ message: error.message });
  }
};
export const deleteLecture = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteLectureController";
  const action = "deleteLecture";
  try {
    const { lectureId } = req.params;
    const currentUserId = req.user?.uid || req.user?.id;

    const lectureQuery = await Lectures.where("id", "==", lectureId)
      .limit(1)
      .get();
    if (lectureQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Lecture not found",
      );
      return res.status(404).json({ message: "Lecture not found" });
    }

    const lectureDocRef = lectureQuery.docs[0].ref;
    const lecture = lectureQuery.docs[0].data();

    const { courseId, topicName, date, id, hostId } = lecture;
    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Associated course not found",
      );
      return res.status(404).json({ message: "Associated course not found" });
    }

    const course = courseQuery.docs[0].data();

    const isCourseLecturer =
      course.lecturerIds && course.lecturerIds.includes(currentUserId);
    const isLectureHost = hostId === currentUserId;

    if (!isCourseLecturer && !isLectureHost) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Access denied. You do not have permissions to cancel this specific lecture slot.",
      );
      return res.status(403).json({
        success: false,
        message:
          "Access denied. You do not have permissions to cancel this specific lecture slot.",
      });
    }

    await lectureDocRef.delete();
    if (course.studentsEnrolled && course.studentsEnrolled.length > 0) {
      setImmediate(async () => {
        try {
          const enrolledUids = course.studentsEnrolled;
          const studentChunks = [];
          for (let i = 0; i < enrolledUids.length; i += 10) {
            studentChunks.push(enrolledUids.slice(i, i + 10));
          }

          const studentsList = [];
          for (const chunk of studentChunks) {
            const studentsQuery = await User.where("uid", "in", chunk)
              .where("usertype", "==", "student")
              .get();
            studentsQuery.forEach((doc) => {
              studentsList.push(doc.data());
            });
          }

          const notificationPromises = studentsList.map((student) =>
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "LECTURE_CANCELLED",
              title: "Lecture Cancelled",
              message: `The lecture "${topicName}" scheduled for ${date} has been cancelled.`,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              payload: {
                courseId: courseId,
                lectureId: id,
                course,
              },
              entityId: id,
              entityType: "lecture",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );

          await Promise.all(notificationPromises);
          logControllerPerformance(
            controllerName,
            action,
            startTime,
            "success",
          );
        } catch (err) {
          console.error("Delete Notification Background Error:", err);
        }
      });
    } else {
      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
    }

    return res.status(200).json({
      success: true,
      message: "Lecture successfully cancelled and enrolled students notified.",
    });
  } catch (error) {
    console.error("Delete Lecture Error:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    res.status(500).json({ message: "Internal server error" });
  }
};
export const fetchLectureAttendanceReport = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "fetchLectureAttendanceReportController";
  const action = "fetchLectureAttendanceReport";
  try {
    const { lectureId } = req.params;
    const { exceptions = [] } = req.body;

    const lectureQuery = await Lectures.where("id", "==", lectureId)
      .limit(1)
      .get();

    if (lectureQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Lecture record not found.",
      );
      return res.status(404).json({ message: "Lecture record not found." });
    }

    const lectureDocRef = lectureQuery.docs[0].ref;
    const lecture = lectureQuery.docs[0].data();
    const bucket = storage.bucket();
    const filePath = `attendance/${lecture.courseId}/Report-${lectureId}.pdf`;
    const file = bucket.file(filePath);

    const [courseQuery, [exists]] = await Promise.all([
      Course.where("courseId", "==", lecture.courseId).limit(1).get(),
      file.exists(),
    ]);

    const course = !courseQuery.empty ? courseQuery.docs[0].data() : null;
    let firebaseUrl = "";

    if (exists) {
      firebaseUrl = `https://storage.googleapis.com/${bucket.name}/${file.name}`;
    } else {
      const attendanceQuery = await Attendance.where(
        "lectureId",
        "==",
        lectureId,
      ).get();
      const studentUids = [];
      attendanceQuery.forEach((doc) => {
        const attData = doc.data();
        if (attData.studentId) {
          studentUids.push(attData.studentId);
        }
      });

      const presentStudents = [];
      if (studentUids.length > 0) {
        const studentChunks = [];
        for (let i = 0; i < studentUids.length; i += 10) {
          studentChunks.push(studentUids.slice(i, i + 10));
        }
        const userQueryPromises = studentChunks.map((chunk) =>
          User.where("uid", "in", chunk).get(),
        );
        const userQueryResults = await Promise.all(userQueryPromises);

        userQueryResults.forEach((usersQuery) => {
          usersQuery.forEach((doc) => {
            const userData = doc.data();
            presentStudents.push({
              firstname: userData.firstname,
              lastname: userData.lastname,
              matricNumber: userData.matricNumber,
              department: userData.department,
              uid: userData.uid,
            });
          });
        });
      }

      const pdfBuffer = await generateAttendancePDF({
        course,
        lecture,
        presentStudents,
        exceptions,
      });

      await file.save(pdfBuffer, {
        metadata: { contentType: "application/pdf" },
        public: true,
      });

      firebaseUrl = `https://storage.googleapis.com/${bucket.name}/${file.name}`;
      await lectureDocRef.update({
        pdfUrl: firebaseUrl,
        updatedAt: new Date(),
      });
    }

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });

    return res.status(200).json({
      success: true,
      message: "Attendance sheet compiled successfully!",
      pdfUrl: firebaseUrl,
    });
  } catch (error) {
    console.error("Backend PDF Engine Error:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res
      .status(500)
      .json({ message: "Internal server compilation error." });
  }
};
export const deleteCourseMaterial = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteCourseMaterialController";
  const action = "deleteCourseMaterial";
  try {
    const { courseId } = req.params;
    const { resourceId } = req.body || {};
    const currentUserId = req.user?.uid || req.user?.id;

    if (!resourceId) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Missing reference resource ID.",
      );
      return res
        .status(400)
        .json({ message: "Missing reference resource ID." });
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Course context target not found.",
      );
      return res
        .status(404)
        .json({ message: "Course context target not found." });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized =
      course.lecturerIds && course.lecturerIds.includes(currentUserId);
    if (!isAuthorized) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Action Denied. Access authorization mismatch.",
      );
      return res
        .status(403)
        .json({ message: "Action Denied. Access authorization mismatch." });
    }

    const existingResources = course.resources || [];
    const targetResource = existingResources.find(
      (res) => typeof res === "object" && res.resourceId === resourceId,
    );
    const legacyTargetUrl =
      typeof targetResource === "undefined"
        ? existingResources.find(
            (res) => typeof res === "string" && res.includes(resourceId),
          )
        : null;

    const materialUrl = targetResource?.resourceUrl || legacyTargetUrl;

    if (materialUrl && typeof materialUrl === "string") {
      try {
        const encodedFilePath = materialUrl.split("/o/")[1]?.split("?")[0];
        if (encodedFilePath) {
          const filePath = decodeURIComponent(encodedFilePath);
          const bucket = storage.bucket();
          await bucket.file(filePath).delete();
        }
      } catch (storageError) {
        console.error(
          "Firebase Storage Cleanup Failed (Link may be orphaned):",
          storageError,
        );
      }
    }
    const updatedResources = existingResources.filter((res) => {
      if (typeof res === "object" && res !== null) {
        return res.resourceId !== resourceId;
      }
      return res !== resourceId;
    });

    const now = new Date();

    await courseDocRef.update({
      resources: updatedResources,
      updatedAt: now,
    });

    const updatedCourse = {
      ...course,
      resources: updatedResources,
    };

    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", updatedCourse.department)
          .get();

        const fileName = targetResource?.resourceTitle || "Resource Document";
        const notificationPromises = [];
        studentsQuery.forEach((doc) => {
          const student = doc.data();
          notificationPromises.push(
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "MATERIAL_DELETED",
              title: "Study Material Removed",
              message: `A resource file has been removed from ${updatedCourse.courseTitle || updatedCourse.title}.`,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              payload: {
                userName: student.firstname,
                courseTitle: updatedCourse.courseTitle || updatedCourse.title,
                course: updatedCourse,
                fileName,
              },
              entityId: courseId,
              entityType: "course",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );
        });

        await Promise.all(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (err) {
        console.error(
          "Notification push routine failed during deletion: ",
          err,
        );
      }
    });

    return res.status(200).json({
      message: "Material permanently deleted",
      resources: updatedCourse.resources,
    });
  } catch (error) {
    console.error("Backend Deletion Pipeline Error: ", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({
      message: "Internal server error occurred while deleting resource.",
    });
  }
};
export const deleteCourseContent = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteCourseContentController";
  const action = "deleteCourseContent";
  try {
    const { courseId } = req.params;
    const { index, lectureId } = req.body ?? {};
    const requesterUid = req.user?.uid || req.user?.id;

    if (typeof index !== "number") {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Target element index parameter required",
        ),
      );
      return res
        .status(400)
        .json({ message: "Target element index parameter required" });
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized = await checkContentAuthorization(requesterUid, course);
    if (!isAuthorized) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized Access",
        ),
      );
      return res.status(403).json({ message: "Unauthorized Access" });
    }

    const courseContents = course.courseContents || [];
    if (index < 0 || index >= courseContents.length) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Target position index out of array bounds",
        ),
      );
      return res
        .status(400)
        .json({ message: "Target position index out of array bounds" });
    }

    const updatedContents = [...courseContents];
    const removedTopic = updatedContents.splice(index, 1)[0];
    const now = new Date();

    await courseDocRef.update({
      courseContents: updatedContents,
      updatedAt: now,
    });

    const updatedCourse = { ...course, courseContents: updatedContents };

    res.status(200).json({
      message: "Topic removed successfully",
      updatedContents: updatedCourse.courseContents,
    });

    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", updatedCourse.department)
          .get();

        const notificationPromises = studentsQuery.docs.map((doc) => {
          const student = doc.data();
          return createNotification({
            notificationId: generateNotificationId("classroom"),
            recipientId: student.uid,
            isRead: false,
            category: "classroom",
            actionType: "CONTENT_DELETION",
            title: "Syllabus Content Removed",
            message: `"${removedTopic}" was removed from the course plan of ${updatedCourse.courseCode}.`,
            recipientEmail: student.email,
            sendEmail: false,
            sendPush: false,
            sendSocket: true,
            saveToDb: true,
            payload: {
              userName: student.firstname,
              courseId: updatedCourse.courseId,
              removedTopic,
              course: updatedCourse,
              courseTitle: updatedCourse.courseTitle || updatedCourse.title,
            },
          });
        });

        await Promise.allSettled(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error(
          "Background Notification Error (Delete Content):",
          bgError.message,
        );
      }
    });
  } catch (error) {
    console.error("Delete Content Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ message: "Server error processing array removal operation" });
    }
  }
};
export const deleteCourseAssignment = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteCourseAssignmentController";
  const action = "deleteCourseAssignment";

  try {
    const { courseId, assignmentId } = req.params;
    const requesterUid = req.user?.uid || req.user?.id;

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();

    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const assignments = course.assignments || [];
    const targetAssignment = assignments.find(
      (asg) => asg.assignmentId === assignmentId,
    );

    if (!targetAssignment) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Target assignment not found within this course profile",
        ),
      );
      return res.status(404).json({
        message: "Target assignment not found within this course profile",
      });
    }

    const isAuthorized = await checkContentAuthorization(requesterUid, course);

    if (!isAuthorized) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized Access",
        ),
      );
      return res.status(403).json({ message: "Unauthorized Access" });
    }

    const updatedAssignments = assignments.filter(
      (asg) => asg.assignmentId !== assignmentId,
    );
    const now = new Date();

    const updatedCourse = {
      ...course,
      assignments: updatedAssignments,
    };
    const [studentsQuery] = await Promise.all([
      User.where("usertype", "==", "student")
        .where("department", "==", updatedCourse.department)
        .get(),
      courseDocRef.update({
        assignments: updatedAssignments,
        updatedAt: now,
      }),
    ]);

    const students = studentsQuery.docs.map((doc) => doc.data());

    if (students.length > 0) {
      const chunks = [];
      for (let i = 0; i < students.length; i += 30) {
        chunks.push(students.slice(i, i + 30));
      }

      Promise.all(
        chunks.map(async (chunk) => {
          const chunkPromises = chunk.map((student) =>
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "ASSIGNMENT_REMOVED",
              title: "Assignment Cancelled",
              message: `The assignment "${targetAssignment.title}" has been removed by the instructor.`,
              recipientEmail: student.email,
              sendEmail: false,
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
              payload: {
                userName: student.firstname,
                course: updatedCourse,
                assignmentId,
                title: targetAssignment.title,
                courseTitle: updatedCourse.courseTitle || updatedCourse.title,
              },
              entityId: assignmentId,
              entityType: "assignment",
            }),
          );
          await Promise.all(chunkPromises);
        }),
      ).catch((err) => console.error("Wipe notification thread failed:", err));
    }

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      message: "Assignment deleted successfully",
      assignments: updatedCourse.assignments,
    });
  } catch (error) {
    console.error("Delete Assignment Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({ message: error.message });
  }
};
const inferIsCancelled = (submission) => {
  if (!submission) return false;
  if (submission.isCancelled === true || submission.status === "cancelled") {
    return true;
  }
  if (submission.verificationStatus === "Impersonation_Detected") {
    return true;
  }
  return (
    submission.isFlagged === true &&
    Number(submission.score) === 0 &&
    (submission.verificationStatus === "Skipped_No_Avatar" ||
      submission.verificationStatus === "Unverified_Camera_Failure")
  );
};

const isSafeStorageVideoUrl = (url) => {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "storage.googleapis.com" ||
        parsed.hostname.endsWith(".storage.googleapis.com"))
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
};

const buildAssessmentReportData = async (test, testId) => {
  const [courseQuery, submissionsSnapshot, enrolledStudentsQuery] =
    await Promise.all([
      Course.where("courseId", "==", test.courseId).limit(1).get(),
      TestSubmission.where("testId", "==", testId).get(),
      User.where("enrolledCourses", "array-contains", test.courseId).get(),
    ]);

  const course = courseQuery.empty ? null : courseQuery.docs[0].data();

  const submissions = [];
  submissionsSnapshot.forEach((doc) => {
    const data = doc.data();
    const isCancelled = inferIsCancelled(data);
    submissions.push({
      id: data.id || doc.id,
      ...data,
      isCancelled,
      proctoringVideoUrl:
        data.proctoringVideoUrl || data.proctoringData?.proctoringVideoUrl || null,
    });
  });

  const enrolledStudents = [];
  enrolledStudentsQuery.forEach((doc) => enrolledStudents.push(doc.data()));

  const submittedIds = new Set(submissions.map((s) => s.studentId));
  const absentees = enrolledStudents
    .filter((student) => !submittedIds.has(student.uid))
    .map((student) => ({
      uid: student.uid,
      matricNumber: student.matricNumber || "N/A",
      studentName:
        (student.firstname && student.lastname
          ? `${student.firstname} ${student.lastname}`
          : null) ||
        student.name ||
        "Unknown Student",
    }));

  const flaggedSubmissions = submissions.filter(
    (s) =>
      s.isFlagged === true ||
      s.isCancelled === true ||
      (s.verificationStatus && s.verificationStatus !== "Verified"),
  );
  const cancelledSubmissions = flaggedSubmissions.filter((s) => s.isCancelled);

  const passMark = (Number(test.totalMarks) || 0) / 2;
  const sortedSubmissions = [...submissions].sort(
    (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0),
  );
  const topPerformers = sortedSubmissions.slice(0, 3);
  const passedCount = submissions.filter(
    (s) => !s.isCancelled && (Number(s.score) || 0) >= passMark,
  ).length;
  const failedCount = Math.max(0, submissions.length - passedCount);
  const passRate =
    submissions.length > 0
      ? ((passedCount / submissions.length) * 100).toFixed(1)
      : "0";

  return {
    course,
    test,
    submissions,
    absentees,
    flaggedSubmissions,
    cancelledSubmissions,
    analytics: {
      totalEnrolled: enrolledStudents.length,
      submittedCount: submissions.length,
      missedCount: absentees.length,
      flaggedCount: flaggedSubmissions.length,
      cancelledCount: cancelledSubmissions.length,
      topPerformers,
      passedCount,
      failedCount,
      passRate,
    },
  };
};

export const getAssessmentReport = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "getAssessmentReportController";
  const action = "getAssessmentReport";
  try {
    const token = req.headers.authorization?.split(" ")[1] || req.query.token;
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    const { testId } = req.params;
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
    const testQuery = await Assessment.where("id", "==", testId).limit(1).get();
    if (testQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Assessment not found",
        ),
      );
      return res.status(404).json({ error: "Assessment not found" });
    }

    const test = testQuery.docs[0].data();
    const isPastDue = new Date() > new Date(test.dueDate);
    if (!isPastDue) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Analysis is only available after the due date.",
        ),
      );
      return res
        .status(403)
        .json({ error: "Analysis is only available after the due date." });
    }

    const bucket = storage.bucket();
    const filePath = `assessments/${test.courseId}/Analysis-${testId}-v2.pdf`;
    const file = bucket.file(filePath);
    const [exists] = await file.exists();

    const reportData = await buildAssessmentReportData(test, testId);

    if (!exists || forceRefresh) {
      const pdfBuffer = await generateTestAnalysisPDF(reportData);
      await file.save(pdfBuffer, {
        metadata: { contentType: "application/pdf" },
        public: true,
      });
    }

    const firebaseUrl = `https://storage.googleapis.com/${bucket.name}/${file.name}`;
    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      success: true,
      downloadUrl: firebaseUrl,
      assessmentAnalytics: reportData,
    });
  } catch (error) {
    console.error("PDF Handler Exception Error: ", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({
      error: "Error generating or processing assessment analysis report",
    });
  }
};

export const uploadAssessmentProctoringVideo = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "uploadAssessmentProctoringVideoController";
  const action = "uploadAssessmentProctoringVideo";
  try {
    const currentUserId = req.user?.uid || req.user?.id;
    const { testId, courseId } = req.body || {};
    if (!currentUserId || !req.file) {
      return res.status(400).json({
        success: false,
        message: "A proctoring video file is required.",
      });
    }
    const safeCourse = String(courseId || "general").replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeTest = String(testId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeUser = String(currentUserId).replace(/[^a-zA-Z0-9_-]/g, "_");
    const originalExt = path.extname(req.file.originalname || "").toLowerCase();
    const ext = [".mp4", ".mov", ".webm"].includes(originalExt)
      ? originalExt
      : req.file.mimetype === "video/webm"
        ? ".webm"
        : req.file.mimetype === "video/quicktime"
          ? ".mov"
          : ".mp4";
    const contentType =
      ext === ".webm"
        ? "video/webm"
        : ext === ".mov"
          ? "video/quicktime"
          : "video/mp4";

    const bucket = storage.bucket();
    const filePath = `assessments/${safeCourse}/proctoring/${safeTest}/${safeUser}-${Date.now()}${ext}`;
    const file = bucket.file(filePath);
    await file.save(req.file.buffer, {
      metadata: { contentType },
      public: true,
    });
    const videoUrl = `https://storage.googleapis.com/${bucket.name}/${file.name}`;
    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      success: true,
      videoUrl,
    });
  } catch (error) {
    console.error("Proctoring Video Upload Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({
      success: false,
      message: "Could not upload proctoring video.",
    });
  }
};
export const submitAssessment = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "submitAssessmentController";
  const action = "submitAssessment";

  try {
    const { testId, answers, proctoringData } = req.body;
    const currentUserId = req.user?.uid || req.user?.id;

    if (!testId || !answers) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing required submission data.",
        ),
      );
      return res
        .status(400)
        .json({ message: "Missing required submission data." });
    }

    // Grade from the stored answer key. Any score or isCorrect the app sends
    // is ignored. Done before the transaction: AI grading is slow and
    // transactions may retry.
    const storedTestQuery = await Assessment.where("id", "==", testId)
      .limit(1)
      .get();
    if (storedTestQuery.empty) {
      return res.status(404).json({ message: "Assessment not found." });
    }
    const storedTest = storedTestQuery.docs[0].data();
    if (!storedTest.isPublished) {
      return res.status(403).json({ message: "This assessment is not open." });
    }
    if (assessmentAccessState(storedTest) !== "open") {
      return res.status(410).json({
        message:
          assessmentAccessState(storedTest) === "closed"
            ? "The assessment deadline has passed. Submissions are closed."
            : "The assessment is no longer available to start.",
      });
    }
    const submittedStart = req.body.startTime
      ? new Date(req.body.startTime)
      : null;
    if (
      req.body.startTime &&
      (!submittedStart || !Number.isFinite(submittedStart.getTime()))
    ) {
      return res.status(400).json({
        message: "The assessment start time is invalid.",
      });
    }
    if (
      submittedStart &&
      Number.isFinite(submittedStart.getTime()) &&
      (submittedStart.getTime() > Date.now() + 60 * 1000 ||
        (assessmentSubmissionDeadline(storedTest, submittedStart) &&
          new Date() >
            assessmentSubmissionDeadline(storedTest, submittedStart)))
    ) {
      return res.status(410).json({
        message: "The assessment time limit has expired.",
      });
    }
    const grading = await gradeSubmission(storedTest, answers, { ai });

    const result = await db.runTransaction(async (transaction) => {
      const [existingSubmissionQuery, userQuery, testQuery] = await Promise.all(
        [
          transaction.get(
            TestSubmission.where("testId", "==", testId)
              .where("studentId", "==", currentUserId)
              .limit(1),
          ),
          transaction.get(User.where("uid", "==", currentUserId).limit(1)),
          transaction.get(Assessment.where("id", "==", testId).limit(1)),
        ],
      );

      if (!existingSubmissionQuery.empty) {
        return { error: "already_submitted" };
      }

      const studentUser = userQuery.empty ? null : userQuery.docs[0].data();
      const userDocRef = userQuery.empty ? null : userQuery.docs[0].ref;
      const test = testQuery.empty ? null : testQuery.docs[0].data();
      if (!test || assessmentAccessState(test, new Date()) !== "open") {
        return { error: "assessment_window_closed" };
      }
      const startTime = req.body.startTime
        ? new Date(req.body.startTime)
        : null;
      const submissionDeadline =
        startTime && Number.isFinite(startTime.getTime())
          ? assessmentSubmissionDeadline(test, startTime)
          : null;
      if (
        submissionDeadline &&
        new Date() > submissionDeadline
      ) {
        return { error: "assessment_time_expired" };
      }

      const rawSelfieStatus = proctoringData?.entrySelfieUrl || "";
      const proctoring = assessProctoring(proctoringData);
      const {
        identityBlocked,
        isFlagged,
        flagReasons,
        identityMismatches,
        multipleFaceCount,
        lookAwayCount,
        totalStrikes,
        tabSwitchCount,
        verificationStatus,
      } = proctoring;
      const clip = (list, max) =>
        Array.isArray(list) ? list.slice(0, max) : [];

      const matricNumber = studentUser?.matricNumber || "N/A";
      const customSubmissionId = generateSubmissionId(testId, matricNumber);

      const proctoringVideoUrl = isSafeStorageVideoUrl(
        proctoringData?.proctoringVideoUrl,
      );
      const cancellationReason = identityBlocked
        ? flagReasons.join("; ") || "Biometric or proctoring verification failed."
        : null;

      const newSubmissionData = {
        id: customSubmissionId,
        verificationStatus,
        // Whitelisted: spreading req.body let the app write any field,
        // including its own score.
        testId,
        studentName: String(req.body.studentName || "").slice(0, 200),
        matricNumber,
        status: identityBlocked ? "cancelled" : "submitted",
        isCancelled: identityBlocked,
        cancellationReason,
        submittedAt: new Date(),
        startTime: req.body.startTime || null,
        answers: grading.gradedAnswers,
        totalPossibleScore: grading.total,
        studentId: currentUserId,
        isFlagged: isFlagged,
        flagReasons,
        score: identityBlocked ? 0 : grading.score,
        proctoringVideoUrl,
        proctoringData: {
          deviceId: proctoringData?.deviceId || "Unknown",
          entrySelfieUrl: rawSelfieStatus,
          liveness: proctoringData?.liveness || null,
          tabSwitchCount,
          totalStrikes,
          // Metadata only (no images); capped to keep documents small.
          interruptions: clip(proctoringData?.interruptions, 50),
          snapshots: clip(proctoringData?.snapshots, 30),
          identityMismatches,
          multipleFaceCount,
          lookAwayCount,
          proctoringVideoUrl,
        },
        createdAt: new Date(),
      };

      const newSubRef = TestSubmission.doc();
      transaction.set(newSubRef, newSubmissionData);

      if (!identityBlocked && userDocRef && studentUser) {
        const completedTests = studentUser.completedTests || [];
        const updatedCompletedTests = completedTests.includes(testId)
          ? completedTests
          : [...completedTests, testId];
        const currentProgress = studentUser.overallProgress || 0;
        const updatedProgress = currentProgress + 5;

        transaction.update(userDocRef, {
          completedTests: updatedCompletedTests,
          overallProgress: updatedProgress,
          updatedAt: new Date(),
        });
      }

      return {
        success: true,
        identityBlocked,
        isFlagged,
        flagReasons,
        verificationStatus,
        proctoringVideoUrl,
        customSubmissionId,
        test,
      };
    });

    if (result.error === "already_submitted") {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "You have already submitted this test.",
        ),
      );
      return res
        .status(403)
        .json({ message: "You have already submitted this test." });
    }
    if (result.error === "assessment_window_closed") {
      return res.status(410).json({
        message: "The assessment deadline has passed. Submissions are closed.",
      });
    }
    if (result.error === "assessment_time_expired") {
      return res.status(410).json({
        message: "The assessment time limit has expired.",
      });
    }

    const {
      identityBlocked,
      isFlagged,
      flagReasons,
      verificationStatus,
      proctoringVideoUrl,
      customSubmissionId,
      test,
    } = result;
    // Classmates may still be sitting the test, so correct answers are only
    // shown once its window has closed; before that, just right/wrong.
    const windowEnd = new Date(
      storedTest.endTime?.toDate?.() ?? storedTest.endTime ?? 0,
    ).getTime();
    const revealAnswers = windowEnd > 0 && Date.now() > windowEnd;
    res.status(200).json({
      success: !identityBlocked,
      message: identityBlocked
        ? `Submission cancelled: ${flagReasons.join("; ") || "proctoring verification failed."}`
        : "Test submitted and graded successfully.",
      submissionId: customSubmissionId,
      flagged: isFlagged,
      isCancelled: identityBlocked,
      flagReasons,
      verificationStatus,
      proctoringVideoUrl,
      result: {
        score: identityBlocked ? 0 : grading.score,
        total: grading.total,
        correct: identityBlocked ? 0 : grading.correct,
        answersRevealed: revealAnswers,
        flagReasons,
        isCancelled: identityBlocked,
        verificationStatus,
        proctoringVideoUrl,
        answers: grading.gradedAnswers.map(
          ({ correctAnswer, aiScore, ...a }) =>
            revealAnswers ? { ...a, correctAnswer } : a,
        ),
      },
    });
    setImmediate(async () => {
      try {
        await createNotification({
          notificationId: generateNotificationId("classroom"),
          recipientId: currentUserId,
          isRead: false,
          recipientEmail: req.user?.email,
          sendEmail: !!req.user?.email,
          category: "academic",
          actionType: identityBlocked ? "TEST_FRAUD_BLOCKED" : "TEST_SUBMITTED",
          title: identityBlocked
            ? "Submission Cancelled!"
            : "Assessment Submitted!",
          message: identityBlocked
            ? `Your submission for "${test?.title || "the assessment"}" was cancelled. Reason(s): ${flagReasons.join("; ") || "proctoring verification failed"}.`
            : `Your submission for "${test?.title || "the assessment"}" has been received successfully.`,
          payload: {
            userName: req.user?.firstname,
            testId,
            submissionId: customSubmissionId,
            isFlagged,
            actionEnforced: identityBlocked ? "SCORE_NULLIFIED" : "RECORDED",
            title: test?.title,
          },
          entityId: testId,
          entityType: "assessment",
          sendPush: true,
          sendSocket: true,
          saveToDb: true,
        });

        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error(
          "Background Notification/Telemetry Dispatch Failure:",
          bgError.message,
        );
      }
    });
  } catch (error) {
    console.error("Submission Error Engine Exception:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ message: "Internal Server Error", error: error.message });
    }
  }
};
export const editLectures = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "editLecturesController";
  const action = "editLectures";
  try {
    const { lectureId, courseId } = req.params;
    // The app sends `{ payload: {...} }`; older callers send the fields flat.
    // Reading only req.body made every edit a silent "No updates detected".
    const body = req.body?.payload ?? req.body ?? {};
    const {
      newDate,
      newStartTime,
      newStartAt,
      topicName,
      lectureType,
      location,
    } = body;
    const requesterUid = req.user?.uid || req.user?.id;
    const [lectureQuery, courseQuery] = await Promise.all([
      Lectures.where("id", "==", lectureId).limit(1).get(),
      Course.where("courseId", "==", courseId).limit(1).get(),
    ]);

    if (lectureQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Lecture not found",
        ),
      );
      return res.status(404).json({ message: "Lecture not found" });
    }

    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Associated course not found",
        ),
      );
      return res.status(404).json({ message: "Associated course not found" });
    }

    const lectureDocRef = lectureQuery.docs[0].ref;
    const originalLecture = lectureQuery.docs[0].data();
    const course = courseQuery.docs[0].data();

    const lecturerIds = course.lecturerIds || [];
    const isCourseLecturer = lecturerIds.includes(requesterUid);
    const isLectureHost = originalLecture.hostId === requesterUid;

    if (!isCourseLecturer && !isLectureHost) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Access denied",
        ),
      );
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }

    const changes = [];
    let updatedStatus = originalLecture.status;
    let primaryActionType = "LECTURE_UPDATED";

    // Work out the requested start as a real instant: prefer the ISO the app
    // now sends, else "YYYY-MM-DD" + "HH:mm" in the lecture time zone.
    const originalStart = resolveLectureTime(originalLecture, "start");
    const originalEnd = resolveLectureTime(originalLecture, "end");
    const requestedStart =
      toDate(newStartAt) ||
      (newStartTime
        ? wallClockToDate(newDate || originalLecture.date, newStartTime)
        : null);
    const isScheduleChanged =
      !!requestedStart &&
      (!originalStart ||
        Math.abs(requestedStart.getTime() - originalStart.getTime()) >
          30 * 1000);
    const isDateChanged =
      isScheduleChanged &&
      (!originalStart ||
        localDateKey(requestedStart) !== localDateKey(originalStart));
    const isTimeChanged = isScheduleChanged && !isDateChanged;

    if (isDateChanged || isTimeChanged) {
      changes.push("schedule");
      updatedStatus = "postponed";
      primaryActionType = "LECTURE_POSTPONED";
    }

    const isLocationChanged =
      location !== undefined && location !== originalLecture.location;
    if (isLocationChanged) {
      changes.push("venue");
      if (primaryActionType === "LECTURE_UPDATED") {
        primaryActionType = "LECTURE_VENUE_CHANGE";
      }
    }

    const isTypeChanged =
      lectureType && lectureType !== originalLecture.lectureType;
    if (isTypeChanged) {
      changes.push("delivery format");
      if (primaryActionType === "LECTURE_UPDATED") {
        primaryActionType = "LECTURE_TYPE_CHANGE";
      }
    }

    const isTopicChanged = topicName && topicName !== originalLecture.topicName;
    if (isTopicChanged) {
      changes.push("topic");
    }

    if (changes.length === 0) {
      return res.status(200).json({
        message: "No updates detected",
        updatedLecture: originalLecture,
      });
    }

    const resolvedLectureType = lectureType || originalLecture.lectureType;
    const updatePayload = {
      topicName: topicName || originalLecture.topicName,
      lectureType: resolvedLectureType,
      location:
        resolvedLectureType === "Physical"
          ? (location ?? originalLecture.location ?? null)
          : null,
      status: updatedStatus,
      updatedAt: new Date(),
    };
    if (isScheduleChanged) {
      // Keep the original duration (default 1 hour).
      const durationMs =
        originalStart && originalEnd && originalEnd > originalStart
          ? originalEnd.getTime() - originalStart.getTime()
          : 60 * 60 * 1000;
      const endAt = new Date(requestedStart.getTime() + durationMs);
      Object.assign(updatePayload, {
        date: localDateKey(requestedStart),
        startTime: requestedStart.toISOString(),
        endTime: endAt.toISOString(),
        startAt: requestedStart,
        endAt,
        // The new time deserves its own reminder.
        reminderSentAt: null,
        reminderClaimedAt: null,
      });
    }
    const scheduleLabel = isScheduleChanged
      ? formatLectureDateTime(requestedStart)
      : null;

    await lectureDocRef.update(updatePayload);

    const updatedLecture = {
      ...originalLecture,
      ...updatePayload,
    };

    const studentsQuery = await User.where("usertype", "==", "student")
      .where("department", "==", course.department)
      .get();

    const changeListString = changes.join(", ");
    res.status(200).json({
      message: `Lecture modified successfully. Notification sent with type: ${primaryActionType}`,
      updatedLecture,
    });
    setImmediate(async () => {
      try {
        const notificationPromises = [];

        studentsQuery.forEach((doc) => {
          const student = doc.data();
          let updateDetailsMessage = `The details for your lecture "${updatePayload.topicName}" have been updated (${changeListString}).`;
          if (isDateChanged || isTimeChanged) {
            updateDetailsMessage = `The lecture "${updatePayload.topicName}" has been rescheduled to ${scheduleLabel}.`;
          } else if (
            isLocationChanged &&
            updatePayload.lectureType === "Physical"
          ) {
            updateDetailsMessage = `The venue for "${updatePayload.topicName}" has been updated to ${updatePayload.location}.`;
          } else if (isTypeChanged) {
            updateDetailsMessage = `The delivery format for "${updatePayload.topicName}" has changed to ${updatePayload.lectureType}.`;
          }

          notificationPromises.push(
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              category: "classroom",
              actionType: primaryActionType,
              title: `Lecture Update: ${course.courseId || course.courseCode}`,
              message: updateDetailsMessage,
              payload: {
                userName: student.firstname || student.firstName,
                topicName: updatePayload.topicName,
                newDate: updatePayload.date,
                newTime: updatePayload.startTime,
                lectureType: updatePayload.lectureType,
                location: updatePayload.location,
                courseId: courseId,
                lectureId: lectureId,
                changedAttributes: changes,
                course,
              },
              entityId: lectureId,
              entityType: "lecture",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );
        });

        await Promise.all(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgErr) {
        console.error("Background Edit Lecture Error:", bgErr);
      }
    });
  } catch (error) {
    console.error("Update Handler Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent) {
      return res.status(500).json({ message: "Internal Server Error" });
    }
  }
};
export const submitOnlineClassAttendance = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "submitOnlineClassAttendanceController";
  const action = "submitOnlineClassAttendance";
  try {
    const { lectureId, courseId, status } = req.body;
    const studentId = req.user?.uid || req.user?.id;

    if (!lectureId || !courseId || !status) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing required online attendance parameters.",
        ),
      );
      return res
        .status(400)
        .json({ error: "Missing required online attendance parameters." });
    }

    const lectureQuery = await Lectures.where("id", "==", lectureId)
      .limit(1)
      .get();
    if (lectureQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Lecture not found.",
        ),
      );
      return res.status(404).json({ error: "Lecture not found." });
    }

    const lecture = lectureQuery.docs[0].data();
    // The lecture's own course, never the client's value: some callers sent
    // the populated course object, which the gradebook could never match.
    const lectureCourseId =
      typeof lecture.courseId === "string"
        ? lecture.courseId
        : String(courseId);
    const gracePeriod = 60 * 60 * 1000;
    const currentTime = new Date();
    // resolveLectureTime handles repeat-week copies and "HH:mm" times; the raw
    // `endTime` is week 1's for every repeat, which closed later weeks early.
    const lectureEnd =
      resolveLectureTime(lecture, "end") ||
      resolveLectureTime(lecture, "start");
    const expiryTime = lectureEnd
      ? lectureEnd.getTime() + gracePeriod
      : Infinity;

    if (currentTime.getTime() > expiryTime) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Submission window closed",
        ),
      );
      return res.status(403).json({ error: "Submission window closed" });
    }

    const safeStatus = status === "Present" ? "Present" : "Absent";
    let notEnrolled = false;
    await db.runTransaction(async (transaction) => {
      // Firestore transactions need every read before any write. The old code
      // wrote the attendance row first and then read course/user, so the
      // transaction always threw and online attendance was never saved.
      const [attendanceQuery, courseQuery, userQuery] = await Promise.all([
        transaction.get(
          Attendance.where("studentId", "==", studentId)
            .where("lectureId", "==", lectureId)
            .limit(1),
        ),
        transaction.get(
          Course.where("courseId", "==", lectureCourseId).limit(1),
        ),
        transaction.get(User.where("uid", "==", studentId).limit(1)),
      ]);

      if (
        !courseQuery.empty &&
        !(courseQuery.docs[0].data().studentsEnrolled || []).includes(studentId)
      ) {
        notEnrolled = true;
        return;
      }

      const existingRecord = attendanceQuery.empty
        ? null
        : attendanceQuery.docs[0].data();
      const attendanceDocRef = attendanceQuery.empty
        ? Attendance.doc()
        : attendanceQuery.docs[0].ref;

      // Never downgrade an earlier "Present" (e.g. a reconnect) to "Absent".
      const finalStatus =
        existingRecord?.status === "Present" ? "Present" : safeStatus;
      const attendanceData = {
        studentId,
        lectureId,
        courseId: lectureCourseId,
        status: finalStatus,
        mode: "online",
        checkData: [],
        timestamp: currentTime,
        updatedAt: currentTime,
      };

      if (attendanceQuery.empty) {
        attendanceData.createdAt = currentTime;
      }

      transaction.set(attendanceDocRef, attendanceData, { merge: true });

      const wasNotPresentBefore =
        !existingRecord || existingRecord.status !== "Present";
      if (finalStatus === "Present" && wasNotPresentBefore) {
        if (!courseQuery.empty) {
          const courseDocRef = courseQuery.docs[0].ref;
          const courseData = courseQuery.docs[0].data();
          const studentsArray = courseData.students || [];

          let studentFoundInCourse = false;
          const updatedStudents = studentsArray.map((student) => {
            if (student.id === studentId || student.uid === studentId) {
              studentFoundInCourse = true;
              return {
                ...student,
                classesAttended: (student.classesAttended || 0) + 1,
              };
            }
            return student;
          });

          if (studentFoundInCourse) {
            transaction.update(courseDocRef, {
              students: updatedStudents,
              updatedAt: currentTime,
            });
          }
        }

        if (!userQuery.empty) {
          const userDocRef = userQuery.docs[0].ref;
          const userData = userQuery.docs[0].data();
          const monthlyStats = userData.monthlyStats || {};
          const currentSessions = monthlyStats.libraryUsageSessions || 0;

          transaction.update(userDocRef, {
            "monthlyStats.libraryUsageSessions": currentSessions + 1,
            updatedAt: currentTime,
          });
        }
      }
    });
    if (notEnrolled) {
      return res
        .status(403)
        .json({ error: "You are not enrolled in this course." });
    }
    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      success: true,
      message: "Attendance recorded successfully at end of class session.",
    });
  } catch (err) {
    console.error("iCampus Backend Error:", err.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        err.message,
      ),
    );
    return res
      .status(500)
      .json({ error: "Internal server error during attendance sync." });
  }
};
export const createCourseAssignment = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createCourseAssignmentController";
  const action = "createCourseAssignment";

  try {
    const { courseId } = req.params;
    const {
      title,
      dueDate,
      submissionMethod,
      submissionInfo,
      fileUrl,
      fileUrls,
      lectureId,
    } = req.body ?? {};
    const requesterUid = req.user?.uid || req.user?.id;

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();

    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized = await checkContentAuthorization(requesterUid, course);

    if (!isAuthorized) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized Access",
        ),
      );
      return res.status(403).json({
        message: "Unauthorized Access",
      });
    }

    const assignmentId = generateAssignmentId(courseId);
    const lecturerName =
      `${req.user?.firstname || ""} ${req.user?.lastname || ""}`.trim() ||
      req.user?.username ||
      "Your lecturer";
    const suppliedAttachments = Array.isArray(req.body?.attachments)
      ? req.body.attachments
      : [];
    const normalizedFileUrls = Array.isArray(fileUrls)
      ? fileUrls.filter((url) => typeof url === "string" && url.trim())
      : typeof fileUrl === "string" && fileUrl.trim()
        ? [fileUrl.trim()]
        : [];
    const attachmentMetadata = (
      suppliedAttachments.length
        ? suppliedAttachments
        : normalizedFileUrls.map((url) => ({
            url,
            type: /\.(png|jpe?g|webp|gif|heic)$/i.test(url) ? "image" : "file",
            fileName: "Assignment attachment",
          }))
    )
      .filter(
        (attachment) =>
          typeof attachment?.url === "string" && attachment.url.trim(),
      )
      .map((attachment) => ({
        url: attachment.url.trim(),
        type: attachment.type === "image" ? "image" : "file",
        fileName:
          typeof attachment.fileName === "string" && attachment.fileName.trim()
            ? attachment.fileName.trim()
            : "Assignment attachment",
        mimeType:
          typeof attachment.mimeType === "string"
            ? attachment.mimeType
            : undefined,
        size: typeof attachment.size === "number" ? attachment.size : undefined,
      }));
    const uploadedAt = new Date();
    const newAssignment = {
      assignmentId,
      title,
      dueDate: new Date(dueDate),
      submissionMethod,
      ...(typeof lectureId === "string" && lectureId.trim()
        ? { lectureId: lectureId.trim() }
        : {}),
      courseId,
      submissionInfo:
        typeof submissionInfo === "string" ? submissionInfo.trim() : "",
      fileUrl:
        typeof fileUrl === "string" && fileUrl.trim() ? fileUrl.trim() : null,
      fileUrls: Array.isArray(fileUrls)
        ? fileUrls.filter((url) => typeof url === "string" && url.trim())
        : typeof fileUrl === "string" && fileUrl.trim()
          ? [fileUrl.trim()]
          : [],
      attachments: attachmentMetadata,
      uploadedAt,
      uploadedBy: lecturerName,
      uploadedById: requesterUid,
      submissions: [],
    };

    const existingAssignments = course.assignments || [];
    const updatedAssignments = [...existingAssignments, newAssignment];
    const now = uploadedAt;
    const formattedDate = new Date(dueDate).toLocaleDateString();
    const [studentsQuery] = await Promise.all([
      User.where("usertype", "==", "student")
        .where("department", "==", course.department)
        .get(),
      courseDocRef.update({
        assignments: updatedAssignments,
        updatedAt: now,
      }),
    ]);

    const students = studentsQuery.docs.map((doc) => doc.data());

    if (students.length > 0) {
      const chunks = [];
      for (let i = 0; i < students.length; i += 30) {
        chunks.push(students.slice(i, i + 30));
      }
      Promise.all(
        chunks.map(async (chunk) => {
          const chunkPromises = chunk.map((student) =>
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "ASSIGNMENT_CREATED",
              title: "New Assignment",
              message: `New assignment uploaded for ${course.courseTitle || course.title}: "${title}". Due: ${formattedDate}`,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              payload: {
                userName: student.firstname,
                course: { ...course, assignments: updatedAssignments },
                assignmentId,
                assignmentTitle: title,
                dueDate: formattedDate,
                lecturerName,
                uploadedAt: now.toISOString(),
                attachments: attachmentMetadata,
              },
              entityId: assignmentId,
              entityType: "assignment",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );
          await Promise.all(chunkPromises);
        }),
      ).catch((err) =>
        console.error("Assignment Notification Dispatch Failure:", err),
      );
    }

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json(updatedAssignments);
  } catch (error) {
    console.error("Create Assignment Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({ message: error.message });
  }
};

export const uploadAssignmentAttachments = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "uploadAssignmentAttachmentsController";
  const action = "uploadAssignmentAttachments";
  let bucket;
  const uploadedPaths = [];

  try {
    const { courseId } = req.params;
    const files = Array.isArray(req.files) ? req.files : [];
    const requesterUid = req.user?.uid || req.user?.id;

    if (files.length === 0) {
      return res.status(400).json({
        message: "At least one assignment attachment is required.",
      });
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      return res.status(404).json({ message: "Course not found." });
    }

    const course = courseQuery.docs[0].data();
    const isAuthorized = await checkContentAuthorization(requesterUid, course);
    if (!isAuthorized) {
      return res.status(403).json({ message: "Unauthorized Access" });
    }

    bucket = Bucket.fromEnv();
    const attachments = [];
    for (const file of files) {
      const safeFileName = (file.originalname || "assignment-attachment")
        .replace(/[^\w.-]/g, "_")
        .slice(-160);
      const storagePath = `assignment-attachments/${crypto.randomUUID()}-${safeFileName}`;
      uploadedPaths.push(storagePath);
      const blob = await bucket.put(storagePath, file.buffer, {
        contentType: file.mimetype,
      });
      if (!blob.url) {
        throw new Error(
          "The Upstash Blob bucket must be public to serve assignment attachments.",
        );
      }

      attachments.push({
        url: blob.url,
        name: file.originalname || safeFileName,
        mimeType: file.mimetype || "application/octet-stream",
        size: file.size || 0,
        storagePath,
      });
    }

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      success: true,
      attachments,
      urls: attachments.map((attachment) => attachment.url),
    });
  } catch (error) {
    if (bucket && uploadedPaths.length > 0) {
      await Promise.allSettled(
        uploadedPaths.map((storagePath) => bucket.del(storagePath)),
      );
    }
    const errorMessage =
      error instanceof Error ? error.message : "Unknown upload error";
    console.error("Assignment Attachment Upload Error:", errorMessage);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        errorMessage,
      ),
    );
    return res.status(500).json({
      message:
        errorMessage ===
        "The Upstash Blob bucket must be public to serve assignment attachments."
          ? errorMessage
          : "Could not upload assignment attachments.",
    });
  }
};
export const uploadCourseDetailsManually = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "uploadCourseDetailsManuallyController";
  const action = "uploadCourseDetailsManually";
  try {
    const { courseTitle, courseCode, credits, semester, session } = req.body;
    const uid = req.user?.uid || req.user?.id;
    const usertype = req.user?.usertype;
    const schoolName = req.user?.schoolName;
    const department = req.user?.department;

    if (!courseTitle || !courseCode) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course Title or Code is required.",
        ),
      );
      return res
        .status(400)
        .json({ message: "Course Title or Code is required." });
    }

    const trimmedCode = courseCode.trim();
    const trimmedTitle = courseTitle.trim();
    const now = new Date();
    let courseDocRef = null;
    let courseData = null;
    let assignedCourseId = null;
    const [codeQuery, titleQuery] = await Promise.all([
      Course.where("schoolName", "==", schoolName)
        .where("courseCode", "==", trimmedCode)
        .limit(1)
        .get(),
      Course.where("schoolName", "==", schoolName)
        .where("courseTitle", "==", trimmedTitle)
        .limit(1)
        .get(),
    ]);

    if (!codeQuery.empty) {
      courseDocRef = codeQuery.docs[0].ref;
      courseData = codeQuery.docs[0].data();
      assignedCourseId = courseData.courseId;
    } else if (!titleQuery.empty) {
      courseDocRef = titleQuery.docs[0].ref;
      courseData = titleQuery.docs[0].data();
      assignedCourseId = courseData.courseId;
    }

    if (courseDocRef && courseData) {
      assignedCourseId = courseData.courseId;
      // Back-fill older courses so they count in school analytics.
      if (!courseData.schoolCode && req.user?.schoolCode) {
        await courseDocRef.update({ schoolCode: req.user.schoolCode });
      }
      if (usertype === "lecturer") {
        const lecturerIds = courseData.lecturerIds || [];
        if (!lecturerIds.includes(uid)) {
          await courseDocRef.update({
            lecturerIds: [...lecturerIds, uid],
            updatedAt: now,
          });
        }
      } else {
        const studentsEnrolled = courseData.studentsEnrolled || [];
        if (!studentsEnrolled.includes(uid)) {
          await courseDocRef.update({
            studentsEnrolled: [...studentsEnrolled, uid],
            updatedAt: now,
          });
        }
      }
    } else {
      assignedCourseId = generateCourseId(trimmedTitle, trimmedCode);
      courseDocRef = Course.doc();

      const newCourseData = {
        courseId: assignedCourseId,
        courseCode: trimmedCode,
        courseTitle: trimmedTitle,
        credits: parseInt(credits, 10) || 0,
        semester: semester || null,
        session: session || null,
        schoolName: schoolName || null,
        // School analytics are scoped by schoolCode; manual courses used to
        // be saved without it and never showed up for the school's admins.
        schoolCode: req.user?.schoolCode || null,
        department: department || "General",
        isActive: true,
        lecturerIds: usertype === "lecturer" ? [uid] : [],
        studentsEnrolled: usertype !== "lecturer" ? [uid] : [],
        createdAt: now,
        updatedAt: now,
      };

      await courseDocRef.set(newCourseData);
    }

    const userQuery = await User.where("uid", "==", uid).limit(1).get();
    if (!userQuery.empty) {
      const userDocRef = userQuery.docs[0].ref;
      const userData = userQuery.docs[0].data();
      const userFieldToUpdate =
        usertype === "lecturer" ? "coursesTaught" : "coursesEnrolled";

      const existingArray = userData[userFieldToUpdate] || [];
      if (!existingArray.includes(assignedCourseId)) {
        await userDocRef.update({
          [userFieldToUpdate]: [...existingArray, assignedCourseId],
          updatedAt: now,
        });
      }
    }

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      message:
        courseDocRef && courseData
          ? "You have been added to this existing course curriculum successfully."
          : "New course catalog entry generated and linked to your profile successfully.",
      courseId: assignedCourseId,
    });
  } catch (error) {
    console.error("Manual Course Creation Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({ message: "Internal Server Error" });
  }
};
export const handleUpcomingLectureRemindersCron = async () => {
  const startTime = Date.now();
  const controllerName = "handleUpcomingLectureRemindersCronController";
  const action = "handleUpcomingLectureRemindersCron";
  try {
    // Remind once, as soon as a lecture is within the lead window. The old
    // version matched `startTime == "HH:mm"` for the exact minute 45 minutes
    // ahead, but lectures store startTime as an ISO instant.
    const leadTimeMinutes = 45;
    const now = new Date();
    // `date` is the lecturer's local day; yesterday..tomorrow (UTC) covers it.
    const dateKeys = [-1, 0, 1].map((offset) =>
      new Date(now.getTime() + offset * 86400000).toISOString().slice(0, 10),
    );
    const reminderDeadline = new Date(now.getTime() + leadTimeMinutes * 60000);
    const [datedLectures, timedLectures] = await Promise.all([
      Lectures.where("date", "in", dateKeys).get(),
      Lectures.where("startAt", ">=", now)
        .where("startAt", "<=", reminderDeadline)
        .get(),
    ]);
    const lectureDocsById = new Map();
    [...datedLectures.docs, ...timedLectures.docs].forEach((doc) =>
      lectureDocsById.set(doc.id, doc),
    );
    const lectureDocs = [...lectureDocsById.values()];

    const dueLectures = [];
    lectureDocs.forEach((doc) => {
      const lecture = doc.data();
      // Rescheduled lectures are "postponed" but still happen.
      if (!["scheduled", "postponed"].includes(lecture.status)) return;
      if (lecture.reminderSentAt) return;
      const startsAt = resolveLectureTime(lecture, "start");
      if (!startsAt) return;
      const minutesAway = (startsAt.getTime() - now.getTime()) / 60000;
      if (minutesAway >= -15 && minutesAway <= leadTimeMinutes) {
        dueLectures.push({ doc, lecture, startsAt, minutesAway });
      }
    });
    if (dueLectures.length === 0) return;

    for (const { doc: lectureDoc, startsAt, minutesAway } of dueLectures) {
      // A lease prevents concurrent workers from sending while allowing retry
      // if a worker exits before the reminder is persisted.
      const claimTime = new Date();
      const claimed = await db.runTransaction(async (t) => {
        const fresh = await t.get(lectureDoc.ref);
        if (!fresh.exists) return null;
        const current = fresh.data();
        if (current.reminderSentAt) return null;
        const existingClaim = toDate(current.reminderClaimedAt);
        if (
          existingClaim &&
          claimTime.getTime() - existingClaim.getTime() < 2 * 60000
        ) {
          return null;
        }
        const freshStart = resolveLectureTime(current, "start");
        if (
          !["scheduled", "postponed"].includes(current.status) ||
          !freshStart ||
          freshStart.getTime() < claimTime.getTime() - 15 * 60000 ||
          freshStart.getTime() - claimTime.getTime() > leadTimeMinutes * 60000
        ) {
          return null;
        }
        t.update(lectureDoc.ref, { reminderClaimedAt: claimTime });
        return fresh.data();
      });
      if (!claimed) continue;
      const lecture = claimed;
      const finishClaim = async (sent) =>
        db.runTransaction(async (t) => {
          const fresh = await t.get(lectureDoc.ref);
          if (!fresh.exists) return;
          const currentClaim = toDate(fresh.data().reminderClaimedAt);
          if (!currentClaim || currentClaim.getTime() !== claimTime.getTime()) {
            return;
          }
          t.update(lectureDoc.ref, {
            reminderSentAt: sent ? new Date() : null,
            reminderClaimedAt: null,
          });
        });
      const courseId = lecture.courseId;
      const courseQuery = await Course.where("courseId", "==", courseId)
        .limit(1)
        .get();
      if (courseQuery.empty) {
        console.log(
          `[CRON_ENGINE] Skipping session ${lecture.id || lectureDoc.id}: Course context not found for courseId ${courseId}.`,
        );
        await finishClaim(false);
        continue;
      }

      const courseData = courseQuery.docs[0].data();
      // Students plus the lecturer hosting it.
      const studentUids = [
        ...new Set(
          [...(courseData.studentsEnrolled || []), lecture.hostId].filter(
            Boolean,
          ),
        ),
      ];

      if (studentUids.length === 0) {
        console.log(
          `[CRON_ENGINE] Skipping session ${lecture.id || lectureDoc.id}: No student enrollments detected.`,
        );
        await finishClaim(false);
        continue;
      }
      const minutesLeft = Math.max(0, Math.round(minutesAway));
      const startMessage =
        minutesLeft === 0
          ? "is starting now"
          : `starts in ${minutesLeft} minutes`;
      const clock = formatLectureClock(startsAt);
      const where =
        lecture.lectureType === "Physical"
          ? `at ${lecture.location || "the usual venue"}`
          : "online on iCampus";

      const batchSize = 30;
      const enrolledStudents = [];
      const userQueryPromises = [];
      for (let i = 0; i < studentUids.length; i += batchSize) {
        const batchIds = studentUids.slice(i, i + batchSize);
        userQueryPromises.push(User.where("uid", "in", batchIds).get());
      }

      const userQuerySnapshots = await Promise.all(userQueryPromises);
      userQuerySnapshots.forEach((userQuery) => {
        userQuery.forEach((doc) => {
          const userData = doc.data();
          enrolledStudents.push({
            uid: userData.uid,
            firstname: userData.firstname,
            email: userData.email,
            isHost: userData.uid === lecture.hostId,
          });
        });
      });

      const notificationIdFor = (studentId) =>
        `lecture-reminder-${encodeURIComponent(
          lecture.id || lectureDoc.id,
        )}-${startsAt.getTime()}-${encodeURIComponent(studentId)}`;
      const notificationPromises = enrolledStudents.map(async (student) => {
        try {
          return await createNotification({
            notificationId: notificationIdFor(student.uid),
            recipientId: student.uid,
            isRead: false,
            recipientEmail: student.email,
            sendEmail: false,
            category: "classroom",
            actionType: "LECTURE_REMINDER",
            title: `Class Starting Soon: ${courseData.courseCode}`,
            message: student.isHost
              ? `You're teaching "${lecture.topicName}" ${startMessage} (${clock}), ${where}.`
              : `Your ${lecture.lectureType || "live"} lecture on "${lecture.topicName}" ${startMessage} (${clock}), ${where}.`,
            payload: {
              courseId: lecture.courseId,
              lectureId: lecture.id || lectureDoc.id,
              topicName: lecture.topicName,
              startTime: startsAt.toISOString(),
              endTime: resolveLectureTime(lecture, "end")?.toISOString(),
              date: lecture.date,
              courseCode: courseData.courseCode,
              location: lecture.location,
              lectureType: lecture.lectureType || "Physical",
              userName: student.firstname || "Student",
              isLecturer: student.isHost,
            },
            entityId: student.uid,
            entityType: "user",
            sendPush: true,
            sendSocket: true,
            saveToDb: true,
          });
        } catch (err) {
          console.error(
            `[CRON_NOTIFICATION_ERR] Failed for recipient ${student.uid}:`,
            err.message,
          );
          return undefined;
        }
      });

      const notificationResults = await Promise.all(notificationPromises);
      if (
        notificationResults.length === 0 ||
        notificationResults.includes(undefined)
      ) {
        console.error(
          `[CRON_NOTIFICATION_ERR] Reminder delivery incomplete for ${lecture.id || lectureDoc.id}; it will be retried.`,
        );
        await finishClaim(false);
        continue;
      }
      await finishClaim(true);

      setImmediate(() =>
        logControllerPerformance(controllerName, action, startTime, "success"),
      );
      console.log(
        `[CRON_SUCCESS] Dispatched reminders for ${courseData.courseCode} - "${lecture.topicName}" to ${enrolledStudents.length} students.`,
      );
    }
  } catch (error) {
    // A missing Firestore index shows up here with a link to create it.
    console.error(
      "[CRON_CRITICAL_EXCEPTION] Failed executing automated reminder cycles:",
      error.message,
    );
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
  }
};
export const handleUpcomingAssessmentRemindersCron = async () => {
  const startTime = Date.now();
  const controllerName = "handleUpcomingAssessmentRemindersCronController";
  const action = "handleUpcomingAssessmentRemindersCron";
  try {
    const now = new Date();
    const startWindow = new Date(now.getTime() - REMINDER_LATE_MINUTES * 60000);
    const reminderDeadline = new Date(
      now.getTime() + REMINDER_DAY_MINUTES * 60000,
    );
    // Assessments may store schedule fields as ISO strings or Firestore Timestamps.
    const [
      stringStartAssessments,
      timestampStartAssessments,
      stringDueAssessments,
      timestampDueAssessments,
      stringEndAssessments,
      timestampEndAssessments,
    ] = await Promise.all([
      Assessment.where("scheduledStart", ">=", startWindow.toISOString())
        .where("scheduledStart", "<=", reminderDeadline.toISOString())
        .get(),
      Assessment.where("scheduledStart", ">=", startWindow)
        .where("scheduledStart", "<=", reminderDeadline)
        .get(),
      Assessment.where("dueDate", ">=", now.toISOString())
        .where("dueDate", "<=", reminderDeadline.toISOString())
        .get(),
      Assessment.where("dueDate", ">=", now)
        .where("dueDate", "<=", reminderDeadline)
        .get(),
      Assessment.where("endTime", ">=", now.toISOString())
        .where("endTime", "<=", reminderDeadline.toISOString())
        .get(),
      Assessment.where("endTime", ">=", now)
        .where("endTime", "<=", reminderDeadline)
        .get(),
    ]);

    const assessmentDocsById = new Map();
    [
      ...stringStartAssessments.docs,
      ...timestampStartAssessments.docs,
      ...stringDueAssessments.docs,
      ...timestampDueAssessments.docs,
      ...stringEndAssessments.docs,
      ...timestampEndAssessments.docs,
    ].forEach((doc) => assessmentDocsById.set(doc.id, doc));

    for (const assessmentDoc of assessmentDocsById.values()) {
      const assessment = assessmentDoc.data();
      for (const { kind, target } of dueAssessmentReminders(assessment, now)) {
        const targetIso = target.toISOString();
        const claimedAt = new Date();
        const claimed = await db.runTransaction(async (transaction) => {
          const freshSnapshot = await transaction.get(assessmentDoc.ref);
          if (!freshSnapshot.exists) return false;

          const current = freshSnapshot.data();
          // Re-check: the lecturer may have just moved or unpublished it.
          const stillDue = dueAssessmentReminders(current, claimedAt).some(
            (reminder) =>
              reminder.kind === kind &&
              reminder.target.getTime() === target.getTime(),
          );
          const sentForField = `${kind}ReminderSentFor`;
          const claimedAtField = `${kind}ReminderClaimedAt`;
          const existingClaim = toDate(current[claimedAtField]);

          if (
            !stillDue ||
            current[sentForField] === targetIso ||
            (existingClaim &&
              claimedAt.getTime() - existingClaim.getTime() < 2 * 60000)
          ) {
            return false;
          }

          transaction.update(assessmentDoc.ref, {
            [claimedAtField]: claimedAt,
          });
          return true;
        });
        if (!claimed) continue;

        const finishClaim = (sent) =>
          db.runTransaction(async (transaction) => {
            const freshSnapshot = await transaction.get(assessmentDoc.ref);
            if (!freshSnapshot.exists) return;
            const current = freshSnapshot.data();
            const claimedAtField = `${kind}ReminderClaimedAt`;
            const currentClaim = toDate(current[claimedAtField]);
            if (
              !currentClaim ||
              currentClaim.getTime() !== claimedAt.getTime()
            ) {
              return;
            }

            const update = { [claimedAtField]: null };
            if (sent) {
              update[`${kind}ReminderSentFor`] = targetIso;
              update[`${kind}ReminderSentAt`] = new Date();
            }
            transaction.update(assessmentDoc.ref, update);
          });

        const courseId = assessment.courseId;
        const courseQuery = await Course.where("courseId", "==", courseId)
          .limit(1)
          .get();
        if (courseQuery.empty) {
          console.error(
            `[ASSESSMENT_REMINDER] Course not found for assessment ${assessmentDoc.id} (${courseId}).`,
          );
          await finishClaim(false);
          continue;
        }

        const course = courseQuery.docs[0].data();
        const studentUids = [
          ...new Set((course.studentsEnrolled || []).filter(Boolean)),
        ];
        if (studentUids.length === 0) {
          await finishClaim(true);
          continue;
        }

        const studentBatches = [];
        for (let i = 0; i < studentUids.length; i += 10) {
          studentBatches.push(studentUids.slice(i, i + 10));
        }
        const studentSnapshots = await Promise.all(
          studentBatches.map((batch) =>
            User.where("uid", "in", batch)
              .where("usertype", "==", "student")
              .get(),
          ),
        );
        const assessmentId = assessment.id || assessmentDoc.id;
        // Once it is open, only nudge students who still have to submit.
        const submittedUids = new Set(
          kind === "start"
            ? []
            : (
                await TestSubmission.where("testId", "==", assessmentId).get()
              ).docs.map((submission) => submission.data().studentId),
        );
        const students = studentSnapshots
          .flatMap((snapshot) =>
            snapshot.docs.map((studentDoc) => studentDoc.data()),
          )
          .filter((student) => !submittedUids.has(student.uid));
        if (students.length === 0) {
          await finishClaim(true);
          continue;
        }

        const testTitle = assessment.title || "Assessment";
        const courseLabel =
          course.courseCode || course.courseTitle || "your course";
        const { title, message } = assessmentReminderText({
          kind,
          target,
          deadline: assessmentDeadline(assessment),
          now,
          testTitle,
          courseLabel,
        });

        const notificationResults = await Promise.all(
          students.map(async (student) => {
            try {
              return await createNotification({
                notificationId: `assessment-reminder-${kind}-${encodeURIComponent(
                  assessmentId,
                )}-${target.getTime()}-${encodeURIComponent(student.uid)}`,
                recipientId: student.uid,
                isRead: false,
                recipientEmail: student.email,
                sendEmail: false,
                category: "classroom",
                actionType: "ASSESSMENT_REMINDER",
                title,
                message,
                payload: {
                  courseId,
                  assessmentId,
                  testTitle,
                  reminderType: kind,
                  scheduledStart: toDate(
                    assessment.scheduledStart,
                  )?.toISOString(),
                  dueDate: assessmentDeadline(assessment)?.toISOString(),
                  course: {
                    courseId,
                    courseTitle: course.courseTitle || course.title,
                    courseCode: course.courseCode,
                  },
                },
                entityId: assessmentId,
                entityType: "assessment",
                sendPush: true,
                sendSocket: true,
                saveToDb: true,
              });
            } catch (error) {
              console.error(
                `[ASSESSMENT_REMINDER] Failed for recipient ${student.uid}:`,
                error.message,
              );
              return undefined;
            }
          }),
        );

        if (notificationResults.includes(undefined)) {
          console.error(
            `[ASSESSMENT_REMINDER] Delivery incomplete for ${assessmentId} (${kind}); it will be retried.`,
          );
          await finishClaim(false);
          continue;
        }

        await finishClaim(true);
        console.log(
          `[ASSESSMENT_REMINDER] Sent ${kind} reminder for "${testTitle}" to ${students.length} enrolled students.`,
        );
      }
    }

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
  } catch (error) {
    console.error(
      "[ASSESSMENT_REMINDER] Failed executing assessment reminder cycle:",
      error.message,
    );
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
  }
};
export const getCourseGradebook = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "getCourseGradebookController";
  const action = "getCourseGradebook";
  const { courseId } = req.params;

  try {
    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseData = courseQuery.docs[0].data();
    const requesterUid = req.user?.uid || req.user?.id;
    // Grades are private to the course's lecturers (this was open to any
    // signed-in user).
    if (!(courseData.lecturerIds || []).includes(requesterUid)) {
      return res.status(403).json({
        success: false,
        message: "Only this course's lecturers can view its gradebook.",
      });
    }
    const studentsEnrolled = courseData.studentsEnrolled || [];
    const emptySummary = {
      studentCount: studentsEnrolled.length,
      lecturesHeld: 0,
      testsCount: 0,
      totalTestMarks: 0,
    };

    if (studentsEnrolled.length === 0) {
      setImmediate(() =>
        logControllerPerformance(controllerName, action, startTime, "success"),
      );
      return res
        .status(200)
        .json({ success: true, data: [], summary: emptySummary });
    }

    const batchSize = 30;
    const now = Date.now();

    // Published tests for this course. `course.tests` stores plain ids, and
    // the old `tests.map((t) => t.id)` turned them all into undefined, so no
    // test score was ever counted.
    const [assessmentsSnap, lecturesSnap] = await Promise.all([
      Assessment.where("courseId", "==", courseId).get(),
      Lectures.where("courseId", "==", courseId).get(),
    ]);
    const tests = assessmentsSnap.docs
      .map((doc) => ({ id: doc.data().id || doc.id, ...doc.data() }))
      .filter((t) => t.isPublished !== false);
    const testIds = tests.map((t) => t.id);
    const totalTestMarks = tests.reduce(
      (sum, t) => sum + (Number(t.totalMarks) || 0),
      0,
    );

    // Lectures that have actually taken place (not cancelled, already started).
    const heldLectureIds = new Set(
      lecturesSnap.docs
        .map((doc) => doc.data())
        .filter((l) => {
          if (l.status === "cancelled") return false;
          if (l.status === "completed" || l.isTaught) return true;
          const start = resolveLectureTime(l, "start");
          return !!start && start.getTime() <= now;
        })
        .map((l) => l.id),
    );
    const lecturesHeld = heldLectureIds.size;

    const userPromises = [];
    for (let i = 0; i < studentsEnrolled.length; i += batchSize) {
      userPromises.push(
        User.where("uid", "in", studentsEnrolled.slice(i, i + batchSize)).get(),
      );
    }
    const subPromises = [];
    for (let i = 0; i < testIds.length; i += batchSize) {
      subPromises.push(
        TestSubmission.where(
          "testId",
          "in",
          testIds.slice(i, i + batchSize),
        ).get(),
      );
    }

    const [
      userSnapshots,
      attendanceSnapshot,
      subSnapshots,
      exceptionsSnapshot,
    ] = await Promise.all([
      Promise.all(userPromises),
      Attendance.where("courseId", "==", courseId).get(),
      Promise.all(subPromises),
      Exceptions.where("courseId", "==", courseId).get(),
    ]);

    const studentsMap = new Map();
    userSnapshots.forEach((snap) =>
      snap.forEach((doc) => {
        const uData = doc.data();
        studentsMap.set(uData.uid, uData);
      }),
    );

    const groupBy = (snapshots, key = "studentId") => {
      const map = new Map();
      snapshots.forEach((snap) =>
        snap.forEach((doc) => {
          const row = doc.data();
          const id = row[key];
          if (!map.has(id)) map.set(id, []);
          map.get(id).push(row);
        }),
      );
      return map;
    };
    const attendanceByStudent = groupBy([attendanceSnapshot]);
    const submissionsByStudent = groupBy(subSnapshots);
    const exceptionsByStudent = groupBy([exceptionsSnapshot]);
    const round1 = (n) => Math.round(n * 10) / 10;

    const gradebookData = studentsEnrolled.map((studentId) => {
      const student = studentsMap.get(studentId) || {
        uid: studentId,
        firstname: "",
        lastname: "",
        matricNumber: "N/A",
      };
      const studentName =
        student.firstname && student.lastname
          ? `${student.firstname} ${student.lastname}`
          : student.name || "Unknown Student";

      const attendanceRecords = attendanceByStudent.get(studentId) || [];
      const testSubmissions = submissionsByStudent.get(studentId) || [];
      const exceptions = exceptionsByStudent.get(studentId) || [];

      // Count each lecture once: present, or excused by an approved exception.
      const presentLectures = new Set(
        attendanceRecords
          .filter(
            (r) => r.status === "Present" && heldLectureIds.has(r.lectureId),
          )
          .map((r) => r.lectureId),
      );
      const excusedLectures = new Set(
        exceptions
          .filter(
            (e) =>
              e.status === "approved" &&
              heldLectureIds.has(e.lectureId) &&
              !presentLectures.has(e.lectureId),
          )
          .map((e) => e.lectureId),
      );
      const presentCount = presentLectures.size;
      const excusedCount = excusedLectures.size;
      const eligibleLectures = Math.max(lecturesHeld - excusedCount, 0);
      const attendancePct =
        lecturesHeld > 0
          ? round1(
              eligibleLectures > 0
                ? Math.min(100, (presentCount / eligibleLectures) * 100)
                : 100,
            )
          : null;

      // One submission per test (the server enforces this); flagged
      // impersonation submissions already carry a score of 0.
      const testScore = testSubmissions.reduce(
        (sum, s) => sum + (Number(s.score) || 0),
        0,
      );
      const testPct = totalTestMarks
        ? round1(Math.min(100, (testScore / totalTestMarks) * 100))
        : null;

      return {
        _id: student.uid || studentId,
        studentName,
        matricNumber: student.matricNumber || "N/A",
        presentCount,
        excusedCount,
        attendancePct,
        testScore: round1(testScore),
        testPct,
        testsTaken: testSubmissions.length,
        flaggedTests: testSubmissions.filter((s) => s.isFlagged).length,
        // Older fields kept for existing clients.
        attendanceCount: attendanceRecords.length,
        attendanceSum: presentCount + excusedCount,
        testScores: testSubmissions.map((s) => Number(s.score) || 0),
        testSum: round1(testScore),
        exceptions,
      };
    });

    setImmediate(() =>
      logControllerPerformance(controllerName, action, startTime, "success"),
    );
    return res.status(200).json({
      success: true,
      data: gradebookData,
      summary: {
        studentCount: studentsEnrolled.length,
        lecturesHeld,
        testsCount: tests.length,
        totalTestMarks,
      },
    });
  } catch (error) {
    console.error("Gradebook Engine Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    return res.status(500).json({ message: error.message });
  }
};
export const compareStudentFacesWithGemini = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "compareStudentFacesWithGeminiController";
  const action = "compareStudentFacesWithGemini";
  const timings = {};
  const mark = (step, since) => {
    timings[step] = Date.now() - since;
  };
  const logTimings = (outcome, extra = {}) =>
    console.log(
      `[FACE_VERIFY] ${outcome} total=${Date.now() - startTime}ms`,
      JSON.stringify({ ...timings, ...extra }),
    );
  // Visible in browser/devtools and logs: "ref;dur=12, ai;dur=1400".
  const setServerTiming = () =>
    res.set(
      "Server-Timing",
      Object.entries(timings)
        .map(([k, v]) => `${k};dur=${v}`)
        .join(", "),
    );

  try {
    const { selfieBase64 } = req.body || {};
    // The reference photo comes from the student's own record, never from
    // the request: otherwise a student could send their own selfie's URL
    // as the "official" photo and always pass.
    const referenceUrl = req.user?.schoolAvatarUrl;
    if (!selfieBase64) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Verification parameters are missing.",
      );
      return res.status(400).json({
        verified: false,
        message: "Verification parameters are missing.",
      });
    }
    if (!referenceUrl) {
      return res.status(409).json({
        verified: false,
        message:
          "Your school has no official photo on file for you, so your face can't be checked.",
      });
    }

    // Clients may send a data URI; Gemini expects raw base64.
    const selfieData = normalizeSelfieData(selfieBase64);
    if (!selfieData) {
      return res.status(400).json({
        verified: false,
        message: "The selfie image is invalid.",
      });
    }

    let reference;
    const refStart = Date.now();
    try {
      reference = await getReferenceImage(referenceUrl);
    } catch (fetchError) {
      mark("ref", refStart);
      logTimings("ref_failed");
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          `Reference image fetch failed: ${fetchError.message}`,
        ),
      );
      // 502, not 403: an unreachable profile picture is not evidence of impersonation.
      return res.status(502).json({
        verified: false,
        message: "Could not load your profile picture for comparison.",
      });
    }
    mark("ref", refStart);
    const aiStart = Date.now();
    const {
      result: validationResult,
      model,
      attempts,
    } = await compareFaces(ai, [
      FACE_COMPARISON_INSTRUCTIONS,
      { inlineData: { data: selfieData, mimeType: "image/jpeg" } },
      {
        inlineData: { data: reference.data, mimeType: reference.mimeType },
      },
    ]);
    mark("ai", aiStart);
    setServerTiming();
    logTimings(validationResult.verified ? "verified" : "mismatch", {
      model,
      attempts,
      refCacheHit: reference.cacheHit,
      selfieKb: Math.round((selfieData.length * 3) / 4 / 1024),
    });

    const attention = {
      faceCount: Number.isInteger(validationResult.faceCount)
        ? validationResult.faceCount
        : null,
      lookingAtScreen:
        typeof validationResult.lookingAtScreen === "boolean"
          ? validationResult.lookingAtScreen
          : null,
      suspicious: validationResult.suspicious || null,
    };

    if (validationResult.verified === true) {
      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
      // Signed, 5-minute proof the attendance socket event must carry.
      const { attendance, lectureId, liveness } = req.body || {};
      if (attendance === true && !lectureId) {
        return res.status(400).json({
          verified: false,
          message: "The lecture context is missing.",
        });
      }
      const attendanceProof = issueIdentityProof({
        uid: req.user.uid,
        lectureId: typeof lectureId === "string" ? lectureId : null,
        method: "selfie",
        liveness: liveness === "passed" ? "passed" : "unavailable",
      });
      return res.status(200).json({
        verified: true,
        message: "Identity confirmed successfully.",
        similarity: 1.0,
        attendanceProof,
        ...attention,
      });
    }
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        validationResult.reason || "Facial signature mismatch.",
      ),
    );
    return res.status(403).json({
      verified: false,
      similarity: 0,
      message: validationResult.reason || "Facial signature mismatch.",
      ...attention,
    });
  } catch (error) {
    logTimings("error", { error: error.message });
    console.error("Gemini Multi-Modal verification exception:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (isGeminiTransientError(error)) {
      return res.status(503).json({
        verified: false,
        message: "AI capacity is temporarily unavailable. Please retry.",
      });
    }
    return res.status(500).json({
      verified: false,
      message: "Internal server processing failure.",
    });
  }
};
// ---- course-form extraction helpers ------------------------------------------
// "GET311", "get 311" and "GET-311" are the same course: store "GET 311".
const normalizeCourseCode = (code) => {
  const compact = String(code || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const match = compact.match(/^([A-Z]+)(\d+[A-Z]?)$/);
  return match ? `${match[1]} ${match[2]}` : compact;
};
// The app filters by "First" / "Second".
const normalizeSemester = (value) => {
  const s = String(value || "").toLowerCase();
  if (/(^|\b)(1|1st|first|harmattan)/.test(s)) return "First";
  if (/(^|\b)(2|2nd|second|rain)/.test(s)) return "Second";
  return value ? String(value) : null;
};
// "2024-2025", "2024 / 2025" -> "2024/2025".
const normalizeSession = (value) => {
  const match = String(value || "").match(/(\d{4})\D+(\d{4})/);
  return match
    ? `${match[1]}/${match[2]}`
    : value
      ? String(value).trim()
      : null;
};
const normalizeExtractedCourses = (rawCourses, fallback = {}) => {
  if (!Array.isArray(rawCourses)) return [];
  const seen = new Set();
  return rawCourses
    .map((c) => ({
      ...c,
      courseCode: normalizeCourseCode(c?.courseCode),
      courseTitle: String(c?.courseTitle || "").trim(),
      semester: normalizeSemester(c?.semester || fallback.semester),
      session: normalizeSession(c?.session || fallback.session),
      credits: Number.parseInt(c?.credits, 10) || 0,
    }))
    .filter((c) => {
      // Skip unreadable rows and courses repeated across page breaks.
      if (!c.courseCode || !c.courseTitle) return false;
      const key = `${c.courseCode}|${c.semester}|${c.session}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};
// Exact last name, lecturers only, preferring the same school. Ambiguous
// matches are skipped rather than attaching the wrong person.
const findLecturerUidByLastName = async (lastName, schoolName) => {
  const snap = await User.where("lastname", "==", lastName)
    .where("usertype", "==", "lecturer")
    .limit(5)
    .get();
  const candidates = snap.docs.map((d) => d.data());
  const sameSchool = schoolName
    ? candidates.filter((c) => c.schoolName === schoolName)
    : [];
  if (sameSchool.length === 1) return sameSchool[0].uid;
  if (candidates.length === 1) return candidates[0].uid;
  return null;
};

export const uploadCourseDetails = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "uploadCourseDetailsController";
  const action = "uploadCourseDetails";
  try {
    if (!req.files || req.files.length === 0) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "No files uploaded",
        ),
      );
      return res.status(400).json({ message: "No files uploaded" });
    }
    const uploadedFile = req.files[0];
    const base64Data = uploadedFile.buffer.toString("base64");
    // Photos of the form (gallery/camera) must not be labelled as PDFs. When
    // the client sends a generic type, go by the file extension instead.
    const extensionMime = {
      ".pdf": "application/pdf",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".png": "image/png",
      ".webp": "image/webp",
      ".heic": "image/heic",
      ".heif": "image/heif",
    };
    const extension = (uploadedFile.originalname || "")
      .toLowerCase()
      .match(/\.[a-z0-9]+$/)?.[0];
    const fileMimeType =
      /^(application\/pdf|image\/(jpeg|png|webp|heic|heif))$/i.test(
        uploadedFile.mimetype || "",
      )
        ? uploadedFile.mimetype.toLowerCase()
        : extensionMime[extension] || "application/pdf";
    const requesterUid = req.user?.uid || req.user?.id;
    const userType = req.user?.usertype;

    if (userType !== "student" && userType !== "lecturer") {
      return res.status(403).json({
        message: "Only students and lecturers can upload course forms.",
      });
    }
    if (userType === "student" && !req.user?.matricNumber) {
      return res.status(400).json({
        message:
          "Add your matric number to your profile before uploading your course form.",
      });
    }

    const prompt =
      userType === "lecturer"
        ? LECTURER_COURSE_EXTRACTION_PROMPT
        : STUDENT_COURSE_EXTRACTION_PROMPT;

    const result = await generateGeminiContent(ai, {
      model: geminiModel(),
      config: {
        responseMimeType: "application/json",
        temperature: 0.1,
        thinkingConfig: { thinkingBudget: 0 },
      },
      contents: [
        prompt,
        {
          inlineData: {
            data: base64Data,
            mimeType: fileMimeType,
          },
        },
      ],
    });

    let extraction;
    try {
      // @google/genai exposes `result.text`; `result.response.text()` does not
      // exist and made every extraction fail as "invalid JSON".
      const rawText = (result.text || "").replace(/```json|```/g, "").trim();
      // Tolerate stray prose around the object.
      const start = rawText.indexOf("{");
      const end = rawText.lastIndexOf("}");
      extraction = JSON.parse(
        start !== -1 && end > start ? rawText.slice(start, end + 1) : rawText,
      );
      if (!extraction || typeof extraction !== "object") {
        throw new Error("Extraction is not an object");
      }
    } catch (e) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "AI returned invalid JSON structure.",
        ),
      );
      return res
        .status(422)
        .json({ message: "AI returned invalid JSON structure." });
    }

    const { studentInfo, departmentInfo } = extraction;
    const courses = normalizeExtractedCourses(extraction.courses, {
      session: departmentInfo?.session,
      semester: departmentInfo?.semester,
    });

    if (!courses || courses.length === 0) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Failed to extract structured course records.",
        ),
      );
      return res
        .status(422)
        .json({ message: "Failed to extract structured course records." });
    }

    if (userType === "student") {
      if (!studentInfo) {
        return res
          .status(422)
          .json({ message: "Missing student info block in document." });
      }
      const submittedMatric = studentInfo.matricNo
        ?.replace(/[^a-zA-Z0-9]/g, "")
        .toLowerCase();
      const userMatric = req.user?.matricNumber
        ?.replace(/[^a-zA-Z0-9]/g, "")
        .toLowerCase();

      if (!submittedMatric || submittedMatric !== userMatric) {
        setImmediate(() =>
          logControllerPerformance(
            controllerName,
            action,
            startTime,
            "error",
            "Document verification failed. Matric Number mismatch.",
          ),
        );
        return res.status(403).json({
          message: "Document verification failed. Matric Number mismatch.",
        });
      }
    }

    const now = new Date();
    const schoolName =
      req.user?.schoolName ||
      studentInfo?.schoolName ||
      departmentInfo?.schoolName ||
      null;

    const processedCourseIds = await Promise.all(
      courses.map(async (courseData) => {
        // Match the same course code in the same term (and school, when known).
        // The old title-prefix match ("Physics" also matched "Physics II") and
        // ignored school and session, and `Courses` was never defined.
        const sameCodeQuery = await Course.where(
          "courseCode",
          "==",
          courseData.courseCode,
        ).get();
        const existingDoc = sameCodeQuery.docs.find((doc) => {
          const d = doc.data();
          return (
            d.session === courseData.session &&
            d.semester === courseData.semester &&
            (!schoolName || !d.schoolName || d.schoolName === schoolName)
          );
        });

        let courseDocRef;
        let courseId;

        if (existingDoc) {
          const doc = existingDoc;
          courseDocRef = doc.ref;
          const existingData = doc.data();
          courseId = existingData.courseId;

          if (userType === "student") {
            const studentsEnrolled = existingData.studentsEnrolled || [];
            if (!studentsEnrolled.includes(requesterUid)) {
              await courseDocRef.update({
                studentsEnrolled: [...studentsEnrolled, requesterUid],
                updatedAt: now,
              });
            }
          } else if (userType === "lecturer") {
            const extractedLecturerNames = courseData.lecturers || [];
            const resolvedLecturerIds = new Set(existingData.lecturerIds || []);
            resolvedLecturerIds.add(requesterUid);

            const matchedLecturerIds = await Promise.all(
              extractedLecturerNames.map(async (rawName) => {
                const sanitizedName = rawName
                  .replace(/(dr\.|engr\.|mr\.|mrs\.|prof\.)/gi, "")
                  .trim();
                const nameParts = sanitizedName.split(" ");
                const lastName = nameParts[nameParts.length - 1];
                return lastName
                  ? findLecturerUidByLastName(lastName, schoolName)
                  : null;
              }),
            );
            matchedLecturerIds.forEach((uid) => {
              if (uid) resolvedLecturerIds.add(uid);
            });

            await courseDocRef.update({
              lecturerIds: Array.from(resolvedLecturerIds),
              updatedAt: now,
            });
          }
        } else {
          courseId = generateCourseId(
            courseData.courseTitle,
            courseData.courseCode,
          );
          courseDocRef = Course.doc();

          let initialLecturerIds = [];
          if (userType === "lecturer") {
            const resolvedSet = new Set([requesterUid]);
            const extractedLecturerNames = courseData.lecturers || [];

            const matchedLecturerIds = await Promise.all(
              extractedLecturerNames.map(async (rawName) => {
                const sanitizedName = rawName
                  .replace(/(dr\.|engr\.|mr\.|mrs\.|prof\.)/gi, "")
                  .trim();
                const nameParts = sanitizedName.split(" ");
                const lastName = nameParts[nameParts.length - 1];
                return lastName
                  ? findLecturerUidByLastName(lastName, schoolName)
                  : null;
              }),
            );
            matchedLecturerIds.forEach((uid) => {
              if (uid) resolvedSet.add(uid);
            });
            initialLecturerIds = Array.from(resolvedSet);
          }

          // Firestore rejects `undefined` values, so every optional field
          // falls back to null.
          const newCourseData = {
            ...courseData,
            courseId,
            schoolName,
            schoolCode: req.user?.schoolCode || studentInfo?.schoolCode || null,
            department:
              studentInfo?.department ||
              departmentInfo?.department ||
              req.user?.department ||
              null,
            level: courseData.level || studentInfo?.level || "",
            studentsEnrolled: userType === "student" ? [requesterUid] : [],
            lecturerIds: initialLecturerIds,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          };

          await courseDocRef.set(newCourseData);
        }
        return courseId;
      }),
    );

    const userQuery = await User.where("uid", "==", requesterUid)
      .limit(1)
      .get();

    if (!userQuery.empty) {
      const userDocRef = userQuery.docs[0].ref;
      const userData = userQuery.docs[0].data();

      if (userType === "student") {
        const existingEnrolled =
          userData.enrolledCourses || userData.coursesEnrolled || [];
        const updatedEnrolled = Array.from(
          new Set([...existingEnrolled, ...processedCourseIds]),
        );
        await userDocRef.update({
          enrolledCourses: updatedEnrolled,
          ...(studentInfo?.level
            ? { current_level: String(studentInfo.level).trim() }
            : {}),
          updatedAt: now,
        });
      } else if (userType === "lecturer") {
        const existingTeaching = userData.coursesTeaching || [];
        const updatedTeaching = Array.from(
          new Set([...existingTeaching, ...processedCourseIds]),
        );
        await userDocRef.update({
          coursesTeaching: updatedTeaching,
          updatedAt: now,
        });
      }
    }

    const firstCourse = courses[0] || {};
    const targetLevel =
      userType === "student" ? studentInfo?.level : "Departmental";
    const documentType =
      userType === "student" ? "course registration" : "course allocation";
    // The app reads `courses` (semester/session) to switch its filters to the
    // uploaded term; without it every success looked like "no courses found".
    res.status(200).json({
      message: `Processed ${courses.length} courses successfully.`,
      coursesCount: courses.length,
      courses: courses.map((c, i) => ({
        courseId: processedCourseIds[i],
        courseCode: c.courseCode,
        courseTitle: c.courseTitle,
        semester: c.semester,
        session: c.session,
        credits: c.credits,
      })),
    });
    setImmediate(async () => {
      try {
        await detectAcademicSessionRecap({
          requesterUid,
          requesterEmail: req.user?.email,
          role: userType,
          sessions: extractedSessions,
          newLevel: studentInfo?.level,
        });
      } catch (error) {
        console.error(
          "Failed to detect academic session recap:",
          error.message,
        );
      }
    });
    const extractedSessions = [
      ...new Set(
        courses
          .map((course) => String(course.session || "").trim())
          .filter(Boolean),
      ),
    ];
    // The form's session is only a report: one misread or out-of-date form
    // must not move the whole school. The institution rep confirms a new
    // session once enough people report it (utils/academicCalendar.js).
    const extractedSchoolCode = req.user?.schoolCode || null;
    if (extractedSchoolCode && extractedSessions.length) {
      setImmediate(async () => {
        try {
          await recordDetectedSessions({
            schoolCode: extractedSchoolCode,
            labels: extractedSessions,
            uid: requesterUid,
            role: userType,
          });
        } catch (error) {
          console.error(
            "Failed to record detected academic session:",
            error.message,
          );
        }
      });
    }
    setImmediate(async () => {
      try {
        await createNotification({
          notificationId: generateNotificationId("classroom"),
          recipientId: requesterUid,
          isRead: false,
          recipientEmail: req.user?.email,
          sendEmail: !!req.user?.email,
          category: "academic",
          actionType: "COURSES_EXTRACTED",
          title:
            userType === "student"
              ? "Course Registration Synced"
              : "Course Allocation Synced",
          message: `Successfully processed ${courses.length} courses from ${documentType} document.`,
          payload: {
            userName:
              req.user?.firstname ||
              (userType === "student" ? studentInfo?.studentName : "Lecturer"),
            courseCount: courses.length,
            level: targetLevel,
            semester: firstCourse.semester
              ? firstCourse.semester.toLowerCase()
              : "unknown",
            session: firstCourse.session || departmentInfo?.session || "",
          },
          entityId: requesterUid,
          entityType: "user",
          sendPush: true,
          sendSocket: true,
          saveToDb: true,
        });

        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (err) {
        console.error("Background Notification Dispatch Error:", err);
      }
    });
  } catch (error) {
    console.error("Extraction Route Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent && isGeminiQuotaError(error)) {
      return res.status(429).json({ message: GEMINI_BUSY_MESSAGE });
    }
    if (!res.headersSent && isGeminiUnavailableError(error)) {
      return res.status(503).json({
        message: "AI capacity is temporarily unavailable. Please retry.",
      });
    }
    if (!res.headersSent) {
      return res.status(500).json({
        message: "We couldn't process that document. Please try again.",
      });
    }
  }
};

//Tested and trusted using jest
export const createCourseContent = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createCourseContentController";
  const action = "createCourseContent";
  try {
    const { courseId } = req.params;
    const { topic, lectureId } = req.body;
    const requesterUid = req.user?.uid || req.user?.id;

    if (!topic || typeof topic !== "string") {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid or missing topic content",
        ),
      );
      return res
        .status(400)
        .json({ message: "Invalid or missing topic content" });
    }
    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized = await checkContentAuthorization(requesterUid, course);
    if (!isAuthorized) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized Access",
        ),
      );
      return res.status(403).json({ message: "Unauthorized Access" });
    }

    const existingContents = course.courseContents || [];
    const updatedContents = [...existingContents, topic];
    const now = new Date();
    await courseDocRef.update({
      courseContents: updatedContents,
      updatedAt: now,
    });
    res.status(200).json({
      message: "Topic added successfully",
      updatedContents: updatedContents,
    });
    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", course.department)
          .get();

        const notificationPromises = studentsQuery.docs.map((doc) => {
          const student = doc.data();
          return createNotification({
            notificationId: generateNotificationId("classroom"),
            recipientId: student.uid,
            isRead: false,
            category: "classroom",
            actionType: "CONTENT_ADDED",
            title: "New Topic Added",
            message: `A new topic "${topic}" was added to ${course.courseCode}.`,
            recipientEmail: student.email,
            sendEmail: !!student.email,
            payload: {
              userName: student.firstname,
              courseId: course.courseId,
              topic,
              courseTitle: course.courseTitle || course.title,
            },
            sendPush: false,
            sendSocket: true,
            saveToDb: true,
          });
        });

        await Promise.allSettled(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error(
          "Background Notification Error (Create Content):",
          bgError.message,
        );
      }
    });
  } catch (error) {
    console.error("Add Content Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ message: "Server error processing your request" });
    }
  }
};
export const extractCourseContentFromImage = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "extractCourseContentFromImageController";
  const action = "extractCourseContentFromImage";
  const fail = (status, message) => {
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        message,
      ),
    );
    return res.status(status).json({ message });
  };
  try {
    const { courseId } = req.params;
    const requesterUid = req.user?.uid || req.user?.id;
    if (!req.file?.buffer) {
      return fail(400, "Select an image to extract content from.");
    }
    if (!req.file.mimetype?.startsWith("image/")) {
      return fail(
        415,
        "Only image files can be used to extract course content.",
      );
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      return fail(404, "Course not found.");
    }
    const course = courseQuery.docs[0].data();
    if (!(await checkContentAuthorization(requesterUid, course))) {
      return fail(403, "Unauthorized Access");
    }

    const existingTopics = Array.isArray(course.courseContents)
      ? course.courseContents
          .filter((topic) => typeof topic === "string")
          .slice(0, 8)
          .map((topic) => topic.slice(0, 120))
          .join("; ")
      : "";
    const courseContext = [
      course.courseTitle && `Course title: ${course.courseTitle}`,
      course.courseCode && `Course code: ${course.courseCode}`,
      course.department && `Department: ${course.department}`,
      course.niche && `Subject area: ${course.niche}`,
      course.description && `Description: ${course.description}`,
      existingTopics && `Existing course topics: ${existingTopics}`,
    ]
      .filter(Boolean)
      .join("\n");
    const prompt = buildCourseImageExtractionPrompt(courseContext);

    const response = await generateGeminiContent(ai, {
      model: geminiModel(),
      config: {
        responseMimeType: "application/json",
        temperature: 0.1,
        thinkingConfig: { thinkingBudget: 0 },
      },
      contents: [
        prompt,
        {
          inlineData: {
            data: req.file.buffer.toString("base64"),
            mimeType: req.file.mimetype,
          },
        },
      ],
    });
    const output = response.text?.replace(/```json|```/g, "").trim();
    if (!output) {
      return fail(
        502,
        "The content extractor returned no result. Please try again.",
      );
    }

    let extracted;
    try {
      extracted = JSON.parse(output);
    } catch {
      return fail(
        502,
        "The content extractor returned an invalid result. Please try again.",
      );
    }
    if (
      !extracted ||
      typeof extracted !== "object" ||
      Array.isArray(extracted)
    ) {
      return fail(
        502,
        "The content extractor returned an invalid result. Please try again.",
      );
    }
    if (extracted.isRelevant !== true) {
      const reason =
        typeof extracted.reason === "string"
          ? extracted.reason.trim().slice(0, 240)
          : "";
      return fail(
        422,
        reason ||
          "This image does not appear to contain content related to the selected course.",
      );
    }
    const content = String(extracted.content || "").trim();
    if (!content || content.length > 6000) {
      return fail(
        422,
        "No readable course content could be extracted from this image.",
      );
    }

    logControllerPerformance(controllerName, action, startTime, "success");
    return res.status(200).json({ content });
  } catch (error) {
    console.error("Course Content Image Extraction Error:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    if (isGeminiUnavailableError(error)) {
      return res.status(503).json({
        message: "AI capacity is temporarily unavailable. Please retry.",
      });
    }
    return res
      .status(500)
      .json({ message: "Unable to extract course content right now." });
  }
};
export const createLectureSchedule = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createLectureScheduleController";
  const action = "createLectureSchedule";
  try {
    const preparedData = prepareLectureData(req.body);
    const {
      date,
      startTime: lectureStartTime,
      endTime,
      location,
      courseId,
      topicName,
      lectureType,
    } = preparedData;

    const lecturerUid = req.user?.uid || req.user?.id;
    const { repeatWeeks: _ignoredRepeatWeeks, ...finalPayload } = req.body;
    const datesToCheck = [];

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Course not found",
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDoc = courseQuery.docs[0];
    const courseDetails = courseDoc.data();

    if (
      !courseDetails.lecturerIds ||
      !courseDetails.lecturerIds.includes(lecturerUid)
    ) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized: You are not an instructor for this course.",
      );
      return res.status(403).json({
        message: "Unauthorized: You are not an instructor for this course.",
      });
    }

    datesToCheck.push(new Date(date).toISOString().split("T")[0]);

    const existingLecturesQuery = await Lectures.where(
      "date",
      "in",
      datesToCheck,
    )
      .where("startTime", "<", endTime)
      .where("endTime", ">", lectureStartTime)
      .get();

    let conflict = null;
    existingLecturesQuery.forEach((doc) => {
      const lec = doc.data();
      const isPhysicalConflict =
        lectureType === "Physical" &&
        location &&
        lec.lectureType === "Physical" &&
        lec.location === location;
      const isCourseConflict = lec.courseId === courseId;
      const isDepartmentConflict =
        lec.department === courseDetails.department &&
        lec.level === courseDetails.level;

      if (isPhysicalConflict || isCourseConflict || isDepartmentConflict) {
        conflict = lec;
      }
    });

    if (conflict) {
      logControllerPerformance(
        controllerName,
        action,
        lectureStartTime,
        "error",
        `Conflict detected on ${conflict.date}! A lecture (${conflict.topicName || "Class"}) conflicts with this time slot.`,
      );
      return res.status(409).json({
        message: `Conflict detected on ${conflict.date}! A lecture (${conflict.topicName || "Class"}) conflicts with this time slot.`,
      });
    }

    const now = new Date();
    const batch = db.batch();
    const createdLecturesList = [];
    const firstStart = resolveLectureTime(
      { date: datesToCheck[0], startTime: lectureStartTime },
      "start",
    );
    const firstEnd = resolveLectureTime(
      { date: datesToCheck[0], endTime },
      "end",
    );

    datesToCheck.forEach((d) => {
      const lectureId = generateLectureId(courseId, lectureType);
      const lectureRef = Lectures.doc(lectureId);
      const startAt = firstStart;
      const endAt = firstEnd;
      const newLectureData = {
        ...finalPayload,
        ...(startAt && { startTime: startAt.toISOString(), startAt }),
        ...(endAt && { endTime: endAt.toISOString(), endAt }),
        reminderSentAt: null,
        reminderClaimedAt: null,
        id: lectureId,
        date: d,
        department: courseDetails.department,
        hostId: lecturerUid,
        status: "scheduled",
        isTaught: false,
        attendance: [],
        createdAt: now,
        updatedAt: now,
      };
      batch.set(lectureRef, newLectureData);
      createdLecturesList.push(newLectureData);
    });

    await batch.commit();
    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", courseDetails.department)
          .get();

        const notificationPromises = [];
        studentsQuery.forEach((doc) => {
          const student = doc.data();
          notificationPromises.push(
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "academic",
              actionType: "LECTURE_SCHEDULED",
              title: "New Lecture Scheduled",
              message: `A new ${lectureType} session for ${topicName} has been set.`,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              payload: {
                userName: student.firstname,
                topicName: topicName,
                courseId: courseId,
                lectureId: createdLecturesList[0].id,
                lectureType: lectureType,
                location: location,
                time: lectureStartTime,
                date: datesToCheck[0],
              },
              entityId: createdLecturesList[0].id,
              entityType: "lecture",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );
        });

        await Promise.all(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgErr) {
        console.error("Background schedule notification error:", bgErr);
      }
    });

    return res.status(200).json({
      message: "Lectures scheduled successfully",
      count: createdLecturesList.length,
      lecture: createdLecturesList[0],
    });
  } catch (error) {
    console.error(error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({ message: "Internal Server Error" });
  }
};
export const uploadCourseMaterial = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "uploadCourseMaterialController";
  const action = "uploadCourseMaterial";
  let bucket;
  let uploadedPath;
  try {
    const { courseId } = req.params;
    const file = req.file;
    const currentUserId = req.user?.uid || req.user?.id;

    if (!file?.buffer) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Missing course material file.",
      );
      return res
        .status(400)
        .json({ message: "A course material file is required." });
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Course context not found.",
      );
      return res.status(404).json({ message: "Course context not found." });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized =
      Array.isArray(course.lecturerIds) &&
      course.lecturerIds.includes(currentUserId);
    if (!isAuthorized) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized. You are not a lecturer for this course.",
      );
      return res.status(403).json({
        message: "Unauthorized. You are not a lecturer for this course.",
      });
    }

    const safeFileName = (file.originalname || "course-material")
      .replace(/[^\w.-]/g, "_")
      .slice(-160);
    const resourceTitle =
      typeof req.body?.resourceTitle === "string"
        ? req.body.resourceTitle.trim().slice(0, 200)
        : "";
    const storagePath = `course-materials/${crypto.randomUUID()}-${safeFileName}`;
    bucket = Bucket.fromEnv();
    uploadedPath = storagePath;
    const blob = await bucket.put(storagePath, file.buffer, {
      contentType: file.mimetype,
    });
    if (!blob.url) {
      try {
        await bucket.del(storagePath);
        uploadedPath = null;
      } catch (cleanupError) {
        console.error(
          "Could not remove material uploaded to a private Upstash Blob bucket:",
          cleanupError,
        );
      }
      throw new Error(
        "The Upstash Blob bucket must be public to serve course materials.",
      );
    }
    const resourceUrl = blob.url;
    const lecturerName =
      `${req.user?.firstname || ""} ${req.user?.lastname || ""}`.trim() ||
      req.user?.username ||
      "Your lecturer";

    const uploadedAt = new Date();
    const newResource = {
      resourceId: `res_${uuidv4()}`,
      resourceTitle: resourceTitle || file.originalname || "Untitled Document",
      resourceUrl,
      resourceSize: file.size || 0,
      resourceMimetype: file.mimetype || "application/octet-stream",
      uploadedAt,
      uploadedBy: lecturerName,
      uploadedById: currentUserId,
      storagePath,
    };

    const existingResources = course.resources || [];
    const normalizedExisting = existingResources.map((res, index) => {
      if (typeof res === "string") {
        return {
          resourceId: `legacy_${index}`,
          resourceTitle: res.split("/").pop() || "General Reference",
          resourceUrl: res,
          resourceSize: 0,
          resourceMimetype: "application/pdf",
        };
      }
      return res;
    });

    const updatedResources = [...normalizedExisting, newResource];
    const now = uploadedAt;

    await courseDocRef.update({
      resources: updatedResources,
      updatedAt: now,
    });
    uploadedPath = null;

    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", course.department)
          .get();

        const fileName = newResource.resourceTitle;
        const notificationPromises = [];
        studentsQuery.forEach((doc) => {
          const student = doc.data();
          notificationPromises.push(
            createNotification({
              notificationId: generateNotificationId("classroom"),
              recipientId: student.uid,
              isRead: false,
              category: "classroom",
              actionType: "MATERIAL_UPLOADED",
              title: "New Study Material",
              message: `A new resource file has been uploaded for ${course.courseTitle || course.title}.`,
              recipientEmail: student.email,
              sendEmail: !!student.email,
              payload: {
                userName: student.firstname,
                courseTitle: course.courseTitle || course.title,
                course,
                fileName,
                lecturerName,
                uploadedAt: now.toISOString(),
                attachments: [
                  {
                    url: resourceUrl,
                    type: file.mimetype?.startsWith("image/")
                      ? "image"
                      : "file",
                    fileName,
                    mimeType: file.mimetype || "application/octet-stream",
                    size: file.size || 0,
                  },
                ],
              },
              entityId: courseId,
              entityType: "course",
              sendPush: true,
              sendSocket: true,
              saveToDb: true,
            }),
          );
        });

        await Promise.all(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (err) {
        console.error("Notification dispatch routine failed: ", err);
      }
    });

    return res.status(200).json({
      message: "Material added successfully",
      resource: newResource,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown upload error";
    if (bucket && uploadedPath) {
      try {
        await bucket.del(uploadedPath);
      } catch (cleanupError) {
        console.error(
          "Could not clean up failed course material upload:",
          cleanupError,
        );
      }
    }
    console.error("Backend Upload Sync Error:", errorMessage);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({
      message:
        errorMessage ===
        "The Upstash Blob bucket must be public to serve course materials."
          ? errorMessage
          : "Server error during upload synchronization.",
    });
  }
};
export const editCourseContent = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "editCourseContentController";
  const action = "editCourseContent";
  try {
    const { courseId } = req.params;
    const { index, updatedTopic, lectureId } = req.body;
    const requesterUid = req.user?.uid || req.user?.id;

    if (typeof index !== "number" || !updatedTopic) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing required update body fields",
        ),
      );
      return res
        .status(400)
        .json({ message: "Missing required update body fields" });
    }

    const courseQuery = await Course.where("courseId", "==", courseId)
      .limit(1)
      .get();
    if (courseQuery.empty) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Course not found",
        ),
      );
      return res.status(404).json({ message: "Course not found" });
    }

    const courseDocRef = courseQuery.docs[0].ref;
    const course = courseQuery.docs[0].data();

    const isAuthorized = await checkContentAuthorization(requesterUid, course);
    if (!isAuthorized) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized Access",
        ),
      );
      return res.status(403).json({ message: "Unauthorized Access" });
    }

    const courseContents = course.courseContents || [];
    if (index < 0 || index >= courseContents.length) {
      setImmediate(() =>
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Target topic position index out of bounds",
        ),
      );
      return res
        .status(400)
        .json({ message: "Target topic position index out of bounds" });
    }

    const updatedContents = [...courseContents];
    updatedContents[index] = updatedTopic;
    const now = new Date();

    await courseDocRef.update({
      courseContents: updatedContents,
      updatedAt: now,
    });

    const updatedCourse = { ...course, courseContents: updatedContents };
    res.status(200).json({
      message: "Topic updated successfully",
      updatedContents: updatedCourse.courseContents,
    });

    setImmediate(async () => {
      try {
        const studentsQuery = await User.where("usertype", "==", "student")
          .where("department", "==", updatedCourse.department)
          .get();

        const notificationPromises = studentsQuery.docs.map((doc) => {
          const student = doc.data();
          return createNotification({
            notificationId: generateNotificationId("classroom"),
            recipientId: student.uid,
            isRead: false,
            category: "classroom",
            actionType: "CONTENT_MUTATED",
            title: "Course Syllabus Updated",
            message: `A topic in ${updatedCourse.courseCode} has been edited to "${updatedTopic}".`,
            recipientEmail: student.email,
            sendEmail: false,
            sendPush: false,
            sendSocket: true,
            saveToDb: true,
            payload: {
              userName: student.firstname,
              course: updatedCourse,
              updatedTopic,
              courseTitle: updatedCourse.courseTitle || updatedCourse.title,
            },
          });
        });

        await Promise.allSettled(notificationPromises);
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgError) {
        console.error(
          "Background Notification Error (Edit Content):",
          bgError.message,
        );
      }
    });
  } catch (error) {
    console.error("Edit Content Error:", error.message);
    setImmediate(() =>
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      ),
    );
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ message: "Server error updating curriculum topic" });
    }
  }
};