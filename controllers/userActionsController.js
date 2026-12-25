import {
  buildPreferencesPatch,
  legacyCleanupArgs,
  normalizePreferences,
} from "../utils/preferences.js";
import {
  Reviews,
  User,
  Admin,
  DeletedUser,
  userPrefs,
  Posts,
  UserBankOrCardDetails,
  ITag,
  Follow,
  Course,
  PhoneNumberVerification,
  Notification,
  SupportTicket,
  Lectures,
  DropOffStation,
  PostReposters,
  Comments,
  UserSessions,
} from "../tableDeclarations.js";
import {
  notificationGroupKey,
  isNotificationUnread,
} from "../utils/notificationGrouping.js";
import twilio from "twilio";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import { createNotification } from "../services/notification.js";
import { addFlag } from "../utils/flagger.js";
import { setImmediate } from "timers";
import {
  generateNotificationId,
  generateTicketId,
  generateStationId,
} from "../utils/idGenerator.js";
import axiosRetry from "axios-retry";
import axios from "axios";
import { GoogleGenAI } from "@google/genai";
import { notifyAdmins } from "../services/adminNotification.js";
import { getPriorityReposter } from "../utils/reposterPriorityChecker.js";
import { logControllerPerformance } from "../utils/eventLogger.js";
import { prepareLectureData } from "../utils/onlineClassLinkGenerator.js";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../config/firebaseAdmin.js";
import { embedPostWithAuthorDetails } from "../utils/reposterPriorityChecker.js";
import { prepareChatHistory } from "../utils/chatFormatter.js";
import { canViewPost, enrichPosts } from "../utils/postPipeline.js";
import { buildChatSystemInstruction } from "../utils/aiPrompts.js";
import {
  geminiModel,
  geminiChatModels,
  isGeminiQuotaError,
  isGeminiUnavailableError,
  withGeminiRetry,
  GEMINI_BUSY_MESSAGE,
} from "../utils/gemini.js";
import {
  normalizeUsername,
  validateUsername,
  isUsernameAvailable,
  suggestUsernames,
  changeUsername,
  releaseUsername,
} from "../utils/username.js";
import dotenv from "dotenv";
dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
axiosRetry(axios, { retries: 3 });

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
// Downloads an image/PDF the user shared and returns it as a Gemini inline
// part, or null if it is unreachable, too large or not a supported type.
const fetchAttachmentPart = async (url) => {
  try {
    if (!/^https:\/\//i.test(url)) return null;
    const response = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 20000,
      maxContentLength: MAX_ATTACHMENT_BYTES,
      "axios-retry": { retries: 1 },
    });
    const headerType = String(response.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const mimeType =
      headerType.startsWith("image/") || headerType === "application/pdf"
        ? headerType
        : /\.pdf(\?|$)/i.test(url)
          ? "application/pdf"
          : null;
    if (!mimeType) return null;
    return {
      inlineData: {
        data: Buffer.from(response.data).toString("base64"),
        mimeType,
      },
    };
  } catch (error) {
    console.error("Attachment fetch failed:", error.message);
    return null;
  }
};

const FAQ_DATA = [
  {
    id: "acad-1",
    question: "What are Lecture Exceptions and how do they work?",
    answer:
      "Lecture Exceptions are formal absence permits that students can request by providing a valid reason to be excused from a specific lecture on a specified date. Once submitted, the request goes directly to the lecturer for review and pending acceptance.",
  },
  {
    id: "test-1",
    question: "How do online Tests work?",
    answer:
      "Tests are created by lecturers with strict start and end times. To begin, you must take a selfie which the AI matches against your official institutional record. During the test, the front camera constantly monitors for outside cheating motions. Glancing away from the screen is capped at 5 seconds; exceeding this triggers an on-screen warning and increments your warning count. Your final score is calculated and displayed immediately after the test concludes.",
  },
  {
    id: "iap-1",
    question: "How do physical product purchases and home delivery work?",
    answer:
      "When purchasing a physical item for home delivery, you provide your delivery address and phone number during checkout. Once your package arrives, the seller will scan a unique QR code generated on your phone. This scan verifies that you received the item, minimizes fraud, and releases the payment to the seller.",
  },
  {
    id: "acad-2",
    question: "Are Lecture Exception requests free?",
    answer:
      "Lecture exception requests are free. You can submit a request for an upcoming lecture, and your lecturer will review it.",
  },
  {
    id: "test-2",
    question: "What actions will trigger an automatic test submission?",
    answer:
      "An automatic test submission and completion will be triggered instantly if you minimize the application or exit the test screen. Additionally, there is a strict cap on cheating warnings; if your warning count reaches or exceeds this threshold, the system will lock you out and automatically submit your test.",
  },
  {
    id: "iap-2",
    question: "How does the drop-off station delivery option work?",
    answer:
      "If you choose to receive your purchased product at a selected drop-off location during checkout, the seller will be notified immediately to drop the product at your selected locatio. Once it arrives, you will be notified, then head to the station, and the agent scans the generated order QR code from your device to confirm pickup. This instantly dispatches payment to both the seller and the agent (their cut).",
  },
  {
    id: "acad-3",
    question: "How are Lecture Exception requests reviewed?",
    answer:
      "After you submit a free request for an upcoming lecture, it is sent to the lecturer for review. You can check the request status in My Lecture Exceptions.",
  },
  {
    id: "acad-4",
    question:
      "What are the different lecture formats supported for attendance?",
    answer:
      "iCampus supports two distinct types of lecture formats:\n1. Online sessions\n2. Physical classroom sessions",
  },
  {
    id: "iap-4",
    question:
      "Why can’t I see my sales earnings in my primary wallet immediately?",
    answer:
      "All earnings from sales or agent commissions are securely held in your Sales Hub payout balance. To access and withdraw these funds, you must meet one security criteria: your identity must be verified.",
  },
  {
    id: "acad-5",
    question:
      "How does physical class attendance tracking work via BLE (Bluetooth Low Energy)?",
    answer:
      "While physical attendance can be managed manually outside the app, the system features automated BLE tracking. The lecturer acts as the Bluetooth host. Students in close proximity simply turn on their Bluetooth and snap a quick verification selfie. The application then automatically compiles and processes the secure attendance list for the lecturer.",
  },
  {
    id: "iap-5",
    question: "Who needs to undergo identity verification for payouts?",
    answer:
      'Students and lecturers are automatically verified by the platform system. However, if your account is registered as an "Enterprise" or "Other" user tier, you must complete a persona verification check before you can access your Sales Hub payouts.',
  },
  {
    id: "iap-7",
    question: "What happens if an order is cancelled?",
    answer:
      "If an order gets cancelled, the cancellation reason will be immediately updated and displayed to the sellers and the buyer will be refunded.",
  },
];

/**
 * Permanently deletes an account and everything tied to it (prefs, cards,
 * iTags, follows, posts, comments, reposts, course memberships). Shared by
 * self-deletion and admin deletion. Returns the deleted user, or null if
 * there was no such account.
 */
export const purgeUserAccount = async (userUid, { reason, deletedBy } = {}) => {
    const [
      userQuery,
      prefsQuery,
      bankCardsQuery,
      itagQuery,
      followsAsFollower,
      followsAsFollowing,
      enrolledCoursesQuery,
      lecturerCoursesQuery,
      postsQuery,
      postRepostersQuery,
      commentsQuery,
      repostsAsUserQuery,
    ] = await Promise.all([
      User.where("uid", "==", userUid).limit(1).get(),
      userPrefs.where("userId", "==", userUid).get(),
      UserBankOrCardDetails.where("userId", "==", userUid).get(),
      ITag.where("userId", "==", userUid).get(),
      Follow.where("followerId", "==", userUid).get(),
      Follow.where("followingId", "==", userUid).get(),
      Course.where("studentsEnrolled", "array-contains", userUid).get(),
      Course.where("lecturerIds", "array-contains", userUid).get(),
      Posts.where("originalAuthor", "==", userUid).get(),
      PostReposters.where("uid", "==", userUid).get(),
      Comments.where("userId", "==", userUid).get(),
      PostReposters.where("userId", "==", userUid).get(),
    ]);

    if (userQuery.empty) return null;

    const userDoc = userQuery.docs[0];
    const user = userDoc.data();
    const createdAtDate = user.createdAt?.toDate
      ? user.createdAt.toDate()
      : new Date(user.createdAt || Date.now());
    const accountAgeDays = Math.floor(
      (Date.now() - createdAtDate.getTime()) / (1000 * 60 * 60 * 24),
    );

    const operations = [];
    operations.push({
      type: "set",
      ref: DeletedUser.doc(),
      data: {
        uid: userUid,
        reason: reason || "N/A",
        deletedBy: deletedBy || "self",
        accountAgeDays,
        tierAtDeletion: user.tier || "standard",
        finalBalance: user.balance || 0,
        deletedAt: new Date(),
      },
    });
    operations.push({ type: "delete", ref: userDoc.ref });
    // Free the username so it can be claimed again.
    releaseUsername(user.username, userUid).catch((err) =>
      console.error("Username release failed:", err.message),
    );

    const collectDeletes = (snapshot) => {
      snapshot.forEach((doc) =>
        operations.push({ type: "delete", ref: doc.ref }),
      );
    };

    collectDeletes(prefsQuery);
    collectDeletes(bankCardsQuery);
    collectDeletes(itagQuery);
    collectDeletes(followsAsFollower);
    collectDeletes(followsAsFollowing);
    collectDeletes(postsQuery);
    collectDeletes(postRepostersQuery);
    collectDeletes(commentsQuery);
    collectDeletes(repostsAsUserQuery);

    enrolledCoursesQuery.forEach((doc) => {
      const currentList = doc.data().studentsEnrolled || [];
      operations.push({
        type: "update",
        ref: doc.ref,
        data: { studentsEnrolled: currentList.filter((id) => id !== userUid) },
      });
    });

    lecturerCoursesQuery.forEach((doc) => {
      const currentList = doc.data().lecturerIds || [];
      operations.push({
        type: "update",
        ref: doc.ref,
        data: { lecturerIds: currentList.filter((id) => id !== userUid) },
      });
    });
    const CHUNK_SIZE = 450;
    const batchPromises = [];
    for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
      const chunk = operations.slice(i, i + CHUNK_SIZE);
      const batch = db.batch();

      chunk.forEach((op) => {
        if (op.type === "set") batch.set(op.ref, op.data);
        else if (op.type === "delete") batch.delete(op.ref);
        else if (op.type === "update") batch.update(op.ref, op.data);
      });

      batchPromises.push(batch.commit());
    }

    await Promise.all(batchPromises);
    return user;
};

export const deleteAccount = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteAccountController";
  const action = "deleteAccount";

  try {
    const userUid = req.user?.id || req.user?.uid;
    const { reason } = req.body;

    if (!userUid) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ status: false, message: "Unauthorized user context." });
    }
    const purged = await purgeUserAccount(userUid, { reason });
    if (!purged) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res.status(404).json({ status: false, message: "User not found" });
    }
    res
      .status(200)
      .json({ status: true, message: "Account deleted successfully." });
    setImmediate(async () => {
      try {
        await notifyAdmins(
          { role: ["super_admin", "support"] },
          {
            notificationId: generateNotificationId("profile"),
            category: "profile",
            message: `User ${userUid} has permanently deleted their account. Reason provided: ${reason || "None"}.`,
            actionType: "ACCOUNT_DELETION_ADMIN_ALERT",
            title: "User Account Deletion",
            payload: { userUid, reason },
            senderId: "system",
          },
          false,
        );
        logControllerPerformance(controllerName, action, startTime, "success");
      } catch (bgErr) {
        console.error(
          "Background deletion cleanup logging/alerts failed:",
          bgErr,
        );
      }
    });
  } catch (error) {
    console.error("Account Deletion Cleanup Failed:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res
      .status(500)
      .json({ status: false, message: "Error during account deletion." });
  }
};
export const verifyPhoneNumberOTP = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "verifyPhoneNumberController";
  const action = "verifyPhoneNumber";
  const { phoneNumber, codeInput } = req.body;

  try {
    const hashedInput = crypto
      .createHash("sha256")
      .update(String(codeInput || ""))
      .digest("hex");

    const [verificationQuery, userQuery] = await Promise.all([
      PhoneNumberVerification.where("phoneNumber", "==", phoneNumber)
        .where("code", "==", hashedInput)
        .limit(1)
        .get(),
      User.where("uid", "==", req.user.id).limit(1).get(),
    ]);

    if (verificationQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid or expired code",
        );
      });
      return res.status(400).json({ message: "Invalid or expired code" });
    }

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res.status(404).json({ message: "User not found" });
    }

    const verificationDoc = verificationQuery.docs[0];
    const userDoc = userQuery.docs[0];
    const userData = userDoc.data();
    const phoneNumbers = userData.phoneNumbers || [];

    let phoneFound = false;
    const updatedPhoneNumbers = phoneNumbers.map((phone) => {
      if (phone.number === phoneNumber) {
        phoneFound = true;
        return { ...phone, isVerified: true };
      }
      return phone;
    });

    if (!phoneFound) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Phone number not registered to user",
        );
      });
      return res
        .status(404)
        .json({ message: "Phone number not found in user records" });
    }
    await Promise.all([
      userDoc.ref.update({
        phoneNumbers: updatedPhoneNumbers,
        updatedAt: new Date(),
      }),
      verificationDoc.ref.delete(),
    ]);
    res.status(200).json({
      success: true,
      message: "Phone verified!",
      phoneNumbers: updatedPhoneNumbers,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in verifyPhoneNumberOTP:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    res
      .status(500)
      .json({ message: "Internal server error during phone verification" });
  }
};
export const deleteRecoveryEmail = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deleteRecoveryEmailController";
  const action = "deleteRecoveryEmail";
  const { emailToDelete } = req.body || {};
  const userUid = req.user?.uid || req.user?.id;

  if (!userUid) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
    });
    return res
      .status(401)
      .json({ success: false, message: "Unauthorized user context." });
  }

  if (!emailToDelete || typeof emailToDelete !== "string") {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Invalid or missing email to delete",
      );
    });
    return res.status(400).json({
      success: false,
      message: "Please provide a valid recovery email to delete.",
    });
  }

  try {
    const userQuery = await User.where("uid", "==", userUid).limit(1).get();

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const userDoc = userQuery.docs[0];
    const userData = userDoc.data();
    const recoveryEmails = userData.recoveryEmails || [];
    const targetEmailLower = emailToDelete.trim().toLowerCase();

    const initialLength = recoveryEmails.length;
    const updatedRecoveryEmails = recoveryEmails.filter(
      (rec) => rec.email.toLowerCase() !== targetEmailLower,
    );

    if (updatedRecoveryEmails.length === initialLength) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Recovery email not found in records",
        );
      });
      return res.status(404).json({
        success: false,
        message: "Recovery email not found in records.",
      });
    }

    await userDoc.ref.update({
      recoveryEmails: updatedRecoveryEmails,
      updatedAt: new Date(),
    });
    res.status(200).json({
      success: true,
      message: "Recovery email deleted successfully.",
      recoveryEmails: updatedRecoveryEmails,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in deleteRecoveryEmail:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: "Internal server error during recovery email deletion",
    });
  }
};
export const deletePhoneNumber = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "deletePhoneNumberController";
  const action = "deletePhoneNumber";

  try {
    const { phoneNumber } = req.body;
    const userUid = req.user?.uid || req.user?.id;

    if (!userUid) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    if (!phoneNumber || typeof phoneNumber !== "string") {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Phone number is required",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "Phone number is required" });
    }

    const userQuery = await User.where("uid", "==", userUid).limit(1).get();

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const userDoc = userQuery.docs[0];
    const userData = userDoc.data();
    const phoneNumbers = userData.phoneNumbers || [];
    const targetPhone = phoneNumber.trim();

    const initialLength = phoneNumbers.length;
    const updatedPhoneNumbers = phoneNumbers.filter(
      (phone) => phone.number !== targetPhone,
    );

    if (updatedPhoneNumbers.length === initialLength) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Phone number not found in records",
        );
      });
      return res.status(404).json({
        success: false,
        message: "Phone number not found in user records.",
      });
    }

    await userDoc.ref.update({
      phoneNumbers: updatedPhoneNumbers,
      updatedAt: new Date(),
    });
    res.status(200).json({
      success: true,
      message: "Phone number deleted successfully",
      phoneNumbers: updatedPhoneNumbers,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Delete phone error:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
export const revokeLoggedInDeviceSession = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "revokeLoggedInDeviceController";
  const action = "revokeLoggedInDevice";
  const userId = req.user?.uid || req.user?.id;
  const { sessionId, deviceIdToRevoke, fcmToken } = req.body || {};

  if (!userId) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
    });
    return res
      .status(401)
      .json({ success: false, error: "Unauthorized user context." });
  }

  if (!sessionId && !deviceIdToRevoke) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Device ID to revoke is required",
      );
    });
    return res
      .status(400)
      .json({ success: false, error: "Device ID to revoke is required." });
  }

  try {
    const userQuery = await User.where("uid", "==", userId).limit(1).get();
    if (userQuery.empty) {
      const cause = "User not found";
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          cause,
        );
      });
      return res.status(404).json({ success: false, error: "User not found" });
    }

    const userDoc = userQuery.docs[0];
    const user = userDoc.data();

    // Logging out on this phone: stop this account's pushes reaching it, so
    // the next person to sign in here doesn't get them.
    if (fcmToken && user.fcmToken === fcmToken) {
      await userDoc.ref.update({ fcmToken: null, updatedAt: new Date() });
    }

    const sessionsSnapshot = await UserSessions.where(
      "userId",
      "==",
      userId,
    ).get();
    const revoked = sessionsSnapshot.docs.filter((doc) =>
      sessionId
        ? doc.id === sessionId
        : doc.data().deviceId === deviceIdToRevoke,
    );

    // Cancel the refresh tokens first: that is what signs the device out.
    // Admin-console sessions are listed here too, but their tokens live on
    // the admin record.
    const tokens = revoked.map((doc) => doc.data().refreshToken).filter(Boolean);
    const isAdminToken = (token) => jwt.decode(token)?.role === "admin";
    const userTokens = tokens.filter((token) => !isAdminToken(token));
    const adminTokens = tokens.filter(isAdminToken);
    if (userTokens.length > 0) {
      await userDoc.ref.update({
        refreshTokens: FieldValue.arrayRemove(...userTokens),
        updatedAt: new Date(),
      });
    }
    if (adminTokens.length > 0) {
      const adminDoc = await Admin.doc(userId).get();
      if (adminDoc.exists) {
        await adminDoc.ref.update({
          refreshTokens: FieldValue.arrayRemove(...adminTokens),
        });
      }
    }
    await Promise.all(revoked.map((doc) => doc.ref.delete()));

    // Only for removals from Linked Devices (which send a sessionId): a normal
    // logout also lands here and must not raise a security alert.
    if (sessionId && revoked.length > 0) {
      addFlag(userId, "SESSION_REVOKED").catch((err) =>
        console.error("Session revoke flag error:", err),
      );
    }

    // No match means the session is already gone, which is what was asked for.
    res
      .status(200)
      .json({ success: true, message: "Device logged out successfully" });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in revokeLoggedInDeviceSession:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res
      .status(500)
      .json({ success: false, error: "Could not revoke session" });
  }
};
export const createPersonaVerifyInquiry = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createPersonaVerifyInquiryController";
  const action = "createPersonaVerifyInquiry";

  try {
    const userId = req.user?.id || req.user?.uid;
    const { userType } = req.body || {};

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    const INDIVIDUAL_TEMPLATE_ID = process.env.INDIVIDUAL_TEMPLATE_ID;
    const ENTERPRISE_TEMPLATE_ID = process.env.ENTERPRISE_TEMPLATE_ID;
    const PERSONA_API_KEY = process.env.PERSONA_API_KEY;

    if (
      !INDIVIDUAL_TEMPLATE_ID ||
      !ENTERPRISE_TEMPLATE_ID ||
      !PERSONA_API_KEY
    ) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing Persona configuration keys",
        );
      });
      return res.status(500).json({
        success: false,
        error: "Server configuration error for verification.",
      });
    }

    const selectedTemplate =
      userType === "enterprise"
        ? ENTERPRISE_TEMPLATE_ID
        : INDIVIDUAL_TEMPLATE_ID;

    const personaEnvironment =
      process.env.PERSONA_ENV ||
      (process.env.NODE_ENV === "production" ? "production" : "sandbox");

    const response = await axios.post(
      "https://withpersona.com/api/v1/inquiries",
      {
        data: {
          attributes: {
            "template-id": selectedTemplate,
            "reference-id": userId,
            environment: personaEnvironment,
          },
        },
      },
      {
        timeout: 10000,
        headers: {
          Authorization: `Bearer ${PERSONA_API_KEY}`,
          Accept: "application/json",
          "Persona-Version": "2023-01-05",
          "Content-Type": "application/json",
        },
      },
    );

    const inquiryId = response.data?.data?.id;

    if (!inquiryId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid response from Persona API",
        );
      });
      return res.status(502).json({
        success: false,
        error: "Failed to retrieve inquiry ID from verification provider.",
      });
    }

    res.status(200).json({ success: true, inquiryId });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Persona API Error:", error.response?.data || error.message);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      error: "Failed to initialize verification session",
      details: error.response?.data?.errors || error.message,
    });
  }
};
export const createQuickMeeting = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "createQuickMeetingController";
  const action = "createQuickMeeting";

  try {
    const hostId = req.user?.uid || req.user?.id;

    if (!hostId) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user identifier",
      );
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user identifier" });
    }

    const allowExternalGuests = req.body?.allowExternalGuests === true;
    const meetingId = crypto.randomUUID();
    const guestInviteToken = allowExternalGuests
      ? crypto.randomBytes(32).toString("hex")
      : null;
    const preparedData = prepareLectureData({
      ...req.body,
      lectureType: "Online",
      courseId: null,
      lectureId: meetingId,
      guestInviteToken,
    });
    const {
      date,
      startTime: meetingStartTime,
      endTime,
      topicName,
      lectureType = "Online",
      location = "",
    } = preparedData;

    if (!date || !meetingStartTime || !endTime || !topicName) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required meeting fields." });
    }
    const invitationLink = location;
    const storedLocation = allowExternalGuests
      ? location.split("?")[0]
      : location;

    const lecturesQuery = await Lectures.where("hostId", "==", hostId)
      .where("date", "==", date)
      .get();

    let conflict = null;
    lecturesQuery.forEach((doc) => {
      const data = doc.data();
      if (data.startTime < endTime && data.endTime > meetingStartTime) {
        conflict = data;
      }
    });

    if (conflict) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Conflict detected",
      );
      return res.status(409).json({
        success: false,
        message: `Conflict detected! You are already scheduled for "${conflict.topicName}" at this time.`,
      });
    }

    const newMeeting = {
      id: meetingId,
      hostId,
      topicName,
      date,
      startTime: meetingStartTime,
      endTime,
      lectureType,
      location: storedLocation,
      status: "scheduled",
      isTaught: false,
      attendance: [],
      courseId: null,
      allowExternalGuests,
      guestInviteTokenHash: guestInviteToken
        ? crypto.createHash("sha256").update(guestInviteToken).digest("hex")
        : null,
      department: null,
      level: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const [_, userQuery] = await Promise.all([
      Lectures.doc(meetingId).set(newMeeting),
      User.where("uid", "==", hostId).limit(1).get(),
    ]);
    const responseBody = {
      success: true,
      message: "Meeting scheduled successfully",
      meeting: {
        id: newMeeting.id,
        hostId: newMeeting.hostId,
        topicName: newMeeting.topicName,
        date: newMeeting.date,
        startTime: newMeeting.startTime,
        endTime: newMeeting.endTime,
        lectureType: newMeeting.lectureType,
        location: invitationLink,
        status: newMeeting.status,
        courseId: null,
        allowExternalGuests: newMeeting.allowExternalGuests,
      },
    };

    res.status(200).json(responseBody);
    setImmediate(async () => {
      const backgroundTasks = [];
      const readableDate = new Date(date).toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
      });
      const notificationMessage = allowExternalGuests
        ? `Your online class session '${topicName}' is set for ${readableDate} at ${meetingStartTime}. Copy the guest invitation link from the scheduling confirmation to share it.`
        : `Your online class session '${topicName}' is set for ${readableDate} at ${meetingStartTime}. Click here to join: ${location}`;

      if (typeof createNotification === "function") {
        backgroundTasks.push(
          createNotification({
            notificationId:
              typeof generateNotificationId === "function"
                ? generateNotificationId("classroom")
                : `NOTIF-${Date.now()}`,
            recipientId: hostId,
            isRead: false,
            category: "classroom",
            actionType: "CLASS_SCHEDULED",
            title: "Class Scheduled",
            message: notificationMessage,
            payload: {
              topicName,
              lectureId: meetingId,
              location: storedLocation,
              time: meetingStartTime,
              date: readableDate,
            },
            entityId: meetingId,
            entityType: "lecture",
            sendPush: true,
            sendSocket: true,
            saveToDb: true,
          }).catch((err) => console.error("Meeting notification error:", err)),
        );
      }

      if (!userQuery.empty) {
        const userDoc = userQuery.docs[0];
        const userData = userDoc.data();
        const monthlyStats = userData.monthlyStats || {};
        const minutesActive = (monthlyStats.minutesActive || 0) + 15;
        const aiQueries = (monthlyStats.aiQueries || 0) + 2;

        backgroundTasks.push(
          userDoc.ref
            .update({
              "monthlyStats.minutesActive": minutesActive,
              "monthlyStats.aiQueries": aiQueries,
              updatedAt: new Date(),
            })
            .catch((err) => console.error("User stats update error:", err)),
        );
      }

      if (typeof logControllerPerformance === "function") {
        backgroundTasks.push(
          Promise.resolve().then(() =>
            logControllerPerformance(
              controllerName,
              action,
              startTime,
              "success",
            ),
          ),
        );
      }

      await Promise.all(backgroundTasks);
    });
  } catch (error) {
    console.error("Quick Meeting Error:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res
      .status(500)
      .json({ success: false, message: "Internal Server Error" });
  }
};
export const saveFcmToken = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "saveFcmTokenController";
  const action = "saveFcmToken";

  try {
    const { uid, fcmToken } = req.body || {};
    const requesterUid = req.user?.uid || req.user?.id;
    if (!uid || !fcmToken) {
      if (typeof logControllerPerformance === "function") {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing uid or fcmToken",
        );
      }
      return res.status(400).json({
        success: false,
        error: "User ID and FCM token are required.",
      });
    }

    // Optional: Ensure users can only update their own token unless they are admins
    if (requesterUid && requesterUid !== uid) {
      return res.status(403).json({
        success: false,
        error: "Unauthorized to update token for another user.",
      });
    }
    const userQuery = await User.where("uid", "==", uid).limit(1).get();

    if (userQuery.empty) {
      return res.status(404).json({
        success: false,
        error: "User not found.",
      });
    }

    const userDocRef = userQuery.docs[0].ref;
    const now = new Date();

    await userDocRef.update({
      fcmToken: fcmToken,
      updatedAt: now,
    });

    // An FCM token identifies a device, and a device is signed in to one
    // account at a time. If another account still holds this token (it
    // logged out here, or the app was reinstalled), pushes meant for it
    // would land on this user's phone, e.g. "Ada liked your post" shown to
    // Ada herself. Take the token away from everyone else.
    try {
      const [userHolders, adminHolders] = await Promise.all([
        User.where("fcmToken", "==", fcmToken).get(),
        Admin.where("fcmToken", "==", fcmToken).get(),
      ]);
      const stale = [...userHolders.docs, ...adminHolders.docs].filter(
        (doc) => doc.ref.path !== userDocRef.path,
      );
      if (stale.length) {
        const batch = db.batch();
        stale.forEach((doc) =>
          batch.update(doc.ref, { fcmToken: null, updatedAt: now }),
        );
        await batch.commit();
        console.log(
          `[FCM] Detached token from ${stale.length} previous account(s) on this device.`,
        );
      }
    } catch (detachError) {
      // The new owner's token is saved; a failed cleanup must not fail login.
      console.error("[FCM] Could not detach token from old accounts:", detachError.message);
    }

    if (typeof logControllerPerformance === "function") {
      logControllerPerformance(controllerName, action, startTime, "success");
    }

    return res.status(200).json({
      success: true,
      message: "FCM token saved successfully.",
    });
  } catch (error) {
    console.error("Save FCM Token Error:", error.message);
    if (typeof logControllerPerformance === "function") {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    }
    return res.status(500).json({
      success: false,
      error: "Failed to save notification token.",
    });
  }
};
export const aiChat = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "aiChatController";
  const action = "aiChat";

  try {
    const { message, context = {}, history = [] } = req.body || {};
    const uid = req.user?.uid || req.user?.id;

    if (!uid) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
      return res
        .status(401)
        .json({ success: false, error: "Unauthorized user context." });
    }

    if (
      !message ||
      typeof message !== "string" ||
      message.trim().length === 0
    ) {
      return res
        .status(400)
        .json({ success: false, error: "Message content is required." });
    }

    const { type = "general", data = {} } = context;
    const systemInstruction = buildChatSystemInstruction(type, data);
    const formattedHistory = prepareChatHistory(history);

    // Attachments (images/PDFs uploaded from the app) arrive as a URL in the
    // context; they used to be ignored, so the model answered blind.
    const messageParts = [{ text: message }];
    if (data.attachmentUrl) {
      const attachment = await fetchAttachmentPart(data.attachmentUrl);
      if (!attachment) {
        return res.status(422).json({
          success: false,
          error:
            "Could not read that attachment. Send an image or PDF under 15MB.",
        });
      }
      messageParts.push(attachment);
    }

    const result = await withGeminiRetry(async (attempt) => {
      const models = geminiChatModels();
      const chat = ai.chats.create({
        model: models[attempt % models.length],
        history: formattedHistory,
        config: {
          systemInstruction: systemInstruction,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });
      return chat.sendMessage({ message: messageParts });
    });
    const replyText = result.text;

    if (!replyText) {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "AI Engine returned empty chat response.",
      );
      return res.status(500).json({
        success: false,
        error: "AI Engine returned empty chat response.",
      });
    }
    let finalReply;
    let aiResponse;
    const ticketRefId =
      typeof generateTicketId === "function"
        ? generateTicketId(uid)
        : `TKT-${Date.now()}`;
    let createdTicketId = null;

    try {
      const cleanedJsonText = replyText
        .replace(/^```json\s*([\s\S]*?)\s*```$/, "$1")
        .trim();
      aiResponse = JSON.parse(cleanedJsonText);
    } catch (e) {
      aiResponse = { reply: replyText, requiresEscalation: false };
    }

    let newTicket = null;
    if (aiResponse.requiresEscalation) {
      newTicket = {
        userId: uid,
        originalMessage: message,
        status: "open",
        ticketRefId,
        summary: aiResponse.suggestedSummary || "AI could not resolve query",
        category: aiResponse.suggestedCategory || "other",
        severity: aiResponse.suggestedSeverity || "medium",
        thread: [{ sender: "user", message: message }],
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      if (typeof SupportTicket !== "undefined" && SupportTicket.add) {
        await SupportTicket.add(newTicket);
      }
      createdTicketId = ticketRefId;
      finalReply =
        (aiResponse.reply || replyText) + `\n\nTicket ID: ${ticketRefId}`;
    } else {
      finalReply = aiResponse.reply || replyText;
    }

    res
      .status(200)
      .json({ success: true, reply: finalReply, ticketId: createdTicketId });

    setImmediate(() => {
      const backgroundTasks = [];

      if (aiResponse.requiresEscalation && typeof notifyAdmins === "function") {
        backgroundTasks.push(
          notifyAdmins(
            { role: ["support", "super_admin"] },
            {
              notificationId:
                typeof generateNotificationId === "function"
                  ? generateNotificationId("system")
                  : `NOTIF-${Date.now()}`,
              actionType: "AI_SUPPORT_ESCALATION",
              payload: {
                ticketId: ticketRefId,
                userUid: uid,
                summary: newTicket.summary,
              },
              senderId: "system",
            },
            false,
          ).catch((err) =>
            console.error("Admin escalation notification failed:", err),
          ),
        );
      }

      if (typeof logControllerPerformance === "function") {
        backgroundTasks.push(
          Promise.resolve().then(() =>
            logControllerPerformance(
              controllerName,
              action,
              startTime,
              "success",
            ),
          ),
        );
      }

      Promise.all(backgroundTasks);
    });
  } catch (error) {
    console.error("AI Chat Error:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    if (isGeminiQuotaError(error)) {
      return res.status(429).json({ success: false, error: GEMINI_BUSY_MESSAGE });
    }
    if (isGeminiUnavailableError(error)) {
      return res.status(503).json({
        success: false,
        error: "AI service capacity is temporarily unavailable. Please retry.",
      });
    }
    return res
      .status(500)
      .json({ success: false, error: "Failed to fetch response" });
  }
};

//Tested and trusted using jest
export const searchPosts = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "searchPostsController";
  const action = "searchPosts";

  try {
    const searchQuery = req.query.q;
    const userId = req.user?.id || req.user?.uid;

    if (
      !searchQuery ||
      typeof searchQuery !== "string" ||
      searchQuery.trim().length < 2
    ) {
      logControllerPerformance(controllerName, action, startTime, "success");
      return res.status(200).json({ success: true, count: 0, posts: [] });
    }

    const searchTerm = searchQuery.toLowerCase().trim();
    const postsSnapshot = await Posts.orderBy("createdAt", "desc")
      .limit(100)
      .get();
    const candidates = postsSnapshot.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .filter((post) => canViewPost(post, req.user));

    // Comment text only for the candidate posts (comments store `text`).
    const commentMatches = new Set();
    await Promise.all(
      candidates.map(async (post) => {
        const postId = post.postId || post.id;
        const snap = await Comments.where("postId", "==", postId).get();
        if (
          snap.docs.some((doc) =>
            String(doc.data().text ?? doc.data().comment ?? "")
              .toLowerCase()
              .includes(searchTerm),
          )
        ) {
          commentMatches.add(postId);
        }
      }),
    );

    const matched = candidates
      .filter((data) => {
        const haystack = [
          data.content,
          data.jobMetadata?.title,
          data.jobMetadata?.company,
          data.eventMetadata?.title,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return (
          haystack.includes(searchTerm) ||
          commentMatches.has(data.postId || data.id)
        );
      })
      .slice(0, 40);

    const formattedPosts = await enrichPosts(matched, userId);

    res.status(200).json({
      success: true,
      count: formattedPosts.length,
      posts: formattedPosts,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Database match compilation exception:", error.message);
    logControllerPerformance(
      controllerName,
      action,
      startTime,
      "error",
      error.message,
    );
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve posts matching search parameter.",
    });
  }
};
export const createReviewController = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "ReviewController";
  const action = "createReview";

  try {
    let reviewerId = req.user?.uid || req.user?.id;
    if (!reviewerId) {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith("Bearer ")
        ? authHeader.split(" ")[1]
        : req.body?.token;

      if (token) {
        try {
          const decoded = jwt.verify(token, process.env.JWT_SECRET);
          reviewerId = decoded.id || decoded.uid;
        } catch (err) {
          setImmediate(() => {
            logControllerPerformance(
              controllerName,
              action,
              startTime,
              "error",
              "Invalid or expired authentication token",
            );
          });
          return res.status(401).json({
            success: false,
            message: "Expired or invalid authentication token.",
          });
        }
      }
    }

    if (!reviewerId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthenticated review submission",
        );
      });
      return res.status(401).json({
        success: false,
        message: "Authentication required to submit a review.",
      });
    }

    const {
      targetId,
      targetType,
      orderId,
      rating,
      comment,
      mediaUrls,
      attributes,
    } = req.body;

    if (!targetId || !targetType || rating === undefined || rating === null) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing required tracking metrics",
        );
      });
      return res.status(400).json({
        success: false,
        message: "Missing required fields: targetId, targetType, and rating.",
      });
    }

    const numericRating = Number(rating);
    if (isNaN(numericRating) || numericRating < 1 || numericRating > 5) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid rating score",
        );
      });
      return res.status(400).json({
        success: false,
        message: "Rating must be a valid number between 1 and 5.",
      });
    }

    let parsedMediaUrls = [];
    if (mediaUrls) {
      try {
        parsedMediaUrls =
          typeof mediaUrls === "string" ? JSON.parse(mediaUrls) : mediaUrls;
        if (!Array.isArray(parsedMediaUrls))
          parsedMediaUrls = [parsedMediaUrls];
      } catch (e) {
        parsedMediaUrls = [mediaUrls];
      }
    }

    // Firestore rejects `undefined` field values, so only keep the
    // attributes the reviewer actually rated (a lecturer review, for
    // example, only sends `clarity`).
    const parsedAttributes = {};

    if (attributes) {
      try {
        const rawAttrs =
          typeof attributes === "string" ? JSON.parse(attributes) : attributes;
        for (const key of ["accuracy", "deliverySpeed", "clarity"]) {
          const value = Number(rawAttrs?.[key]);
          if (Number.isFinite(value) && value >= 1 && value <= 5) {
            parsedAttributes[key] = value;
          }
        }
      } catch (e) {
        console.error("Could not parse review attributes:", e);
      }
    }

    parsedMediaUrls = parsedMediaUrls.filter(
      (url) => typeof url === "string" && url.length > 0,
    );

    const newReviewDocRef = Reviews.doc();
    const reviewData = {
      reviewId: newReviewDocRef.id,
      reviewerId,
      targetId,
      targetType,
      orderId: orderId || null,
      rating: numericRating,
      comment: comment ? comment.trim() : "",
      mediaUrls: parsedMediaUrls,
      attributes: parsedAttributes,
      createdAt: new Date(),
    };

    await newReviewDocRef.set(reviewData);

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });

    return res.status(200).json({
      success: true,
      message: "Review posted.",
      reviewId: newReviewDocRef.id,
    });
  } catch (error) {
    console.error(
      "Global crash layer hit in createReviewController:",
      error.message,
    );
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: "We couldn't save your review right now. Please try again.",
    });
  }
};
export const toggleTheme = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "toggleThemeController";
  const action = "toggleTheme";

  try {
    console.log("Inside try block...");
    const { theme } = req.body || {};
    console.log("Theme: ", theme);
    const sanitizedTheme =
      typeof theme === "string" ? theme.trim().toLowerCase() : "";

    if (!["light", "dark", "system"].includes(sanitizedTheme)) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid choice schema profile allocation assignment.",
        );
      });
      return res.status(400).json({
        success: false,
        message: "Invalid choice schema profile allocation assignment.",
      });
    }
    const userId = req.user?.uid || req.user?.id;
    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }
    const collectionRef = userPrefs;
    if (!collectionRef) {
      throw new Error("UserPrefs collection reference is not defined.");
    }

    const prefQuery = await collectionRef
      .where("userId", "==", userId)
      .limit(1)
      .get();

    const preferenceData = {
      theme: sanitizedTheme,
      updatedAt: new Date(),
    };
    if (prefQuery.empty) {
      preferenceData.createdAt = new Date();
      await collectionRef.add({
        userId,
        ...preferenceData,
      });
    } else {
      await prefQuery.docs[0].ref.update(preferenceData);
    }

    res.status(200).json({
      success: true,
      message: "Theme synchronization configurations stored successfully.",
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Preferences Update Engine System Fault:", error.message);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
};
export const createNewPasswordInApp = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "InAppPasswordCreationController";
  const action = "createPasswordInApp";
  const { newPassword } = req.body;

  try {
    const userId = req.user?.uid || req.user?.id;
    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    if (!newPassword || newPassword.length < 6) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Invalid password format",
        );
      });
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters long.",
      });
    }
    const [querySnapshot, hashedPassword] = await Promise.all([
      User.where("uid", "==", userId).limit(1).get(),
      bcrypt.hash(newPassword, 10),
    ]);

    if (querySnapshot.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const userDocRef = querySnapshot.docs[0].ref;
    const user = querySnapshot.docs[0].data();

    const now = new Date();
    const formattedTime = `${now.toLocaleDateString()} at ${now.toLocaleTimeString()}`;

    const passwordUpdatePromise = userDocRef.update({
      password: hashedPassword,
      updatedAt: now,
    });

    const notificationPromise = createNotification({
      notificationId: generateNotificationId("auth"),
      recipientId: user.uid,
      isRead: false,
      recipientEmail: user.email,
      recoveryEmails: user.recoveryEmails,
      category: "auth",
      actionType: "PASSWORD_CHANGED",
      title: "Password Changed",
      message: `Your password was successfully updated on ${formattedTime}.`,
      payload: {
        userName: user.firstname || "User",
        time: formattedTime,
      },
      sendEmailFlag: true,
      sendEmail: true,
      sendPush: true,
      sendSocket: true,
      saveToDb: true,
    }).catch((err) => console.error("Notification dispatch failed:", err));

    await Promise.all([passwordUpdatePromise, notificationPromise]);

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });

    return res
      .status(200)
      .json({ success: true, message: "Password updated successfully" });
  } catch (error) {
    console.error("Error in createNewPasswordInApp:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res
      .status(500)
      .json({ success: false, message: "Could not update password" });
  }
};
export const updateEmails = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "updateEmailController";
  const action = "updateEmail";
  const { email, type } = req.body;
  const userUid = req.user?.uid || req.user?.id;

  if (!userUid) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
    });
    return res
      .status(401)
      .json({ message: "Unauthorized user context.", success: false });
  }

  if (type !== "primary" && type !== "secondary") {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Invalid update type",
      );
    });
    return res
      .status(400)
      .json({ message: "Invalid update type", success: false });
  }

  if (!email || typeof email !== "string" || !email.includes("@")) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Invalid email format",
      );
    });
    return res.status(400).json({
      message: "Please provide a valid email address.",
      success: false,
    });
  }

  try {
    const userQuery = await User.where("uid", "==", userUid).limit(1).get();

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ message: "User not found", success: false });
    }

    const userDoc = userQuery.docs[0];
    const userData = userDoc.data();
    const sanitizedEmail = email.trim().toLowerCase();

    if (type === "primary") {
      await userDoc.ref.update({
        email: sanitizedEmail,
        updatedAt: new Date(),
      });
    } else if (type === "secondary") {
      const recoveryEmails = userData.recoveryEmails || [];
      const emailExists = recoveryEmails.some(
        (rec) => rec.email.toLowerCase() === sanitizedEmail,
      );

      if (!emailExists) {
        recoveryEmails.push({
          email: sanitizedEmail,
          isVerified: true,
          addedAt: new Date(),
        });

        await userDoc.ref.update({
          recoveryEmails: recoveryEmails,
          updatedAt: new Date(),
        });
      }
    }
    res.status(200).json({
      message: `${type === "primary" ? "Primary" : "Recovery"} email updated successfully.`,
      success: true,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in updateEmails:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      message: "Internal server error during email update",
      success: false,
    });
  }
};
export const patchUserPreferences = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "updateUserPreferencesController";
  const action = "updateUserPreferences";
  const userId = req.user?.uid || req.user?.id;
  const updateData = req.body;

  if (!userId) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
    });
    return res
      .status(401)
      .json({ success: false, error: "Unauthorized user context." });
  }

  if (
    !updateData ||
    typeof updateData !== "object" ||
    Array.isArray(updateData)
  ) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Invalid update payload",
      );
    });
    return res
      .status(400)
      .json({ success: false, error: "Valid update payload is required." });
  }

  try {
    const prefsQuery = await userPrefs
      .where("userId", "==", userId)
      .limit(1)
      .get();

    let prefDocRef;
    let existingData = {};

    if (prefsQuery.empty) {
      // Same id signup uses, so every reader finds it.
      prefDocRef = userPrefs.doc(userId);
      existingData = { userId, createdAt: new Date() };
    } else {
      prefDocRef = prefsQuery.docs[0].ref;
      existingData = prefsQuery.docs[0].data();
    }

    const patch = buildPreferencesPatch(updateData);
    if (!patch) {
      return res
        .status(400)
        .json({ success: false, error: "No valid preference fields to update." });
    }

    // Write the full normalized sections (not dotted keys: set() would store
    // "notifications.x" as a literal top-level field, which is why toggles
    // reverted after reopening the screen).
    const current = normalizePreferences(existingData);
    const next = {
      ...current,
      ...patch,
      notifications: { ...current.notifications, ...(patch.notifications || {}) },
      channels: { ...current.channels, ...(patch.channels || {}) },
      userId,
      updatedAt: new Date(),
    };
    delete next.id;
    await prefDocRef.set(next, { merge: true });
    const cleanup = legacyCleanupArgs(existingData);
    if (cleanup.length) await prefDocRef.update(...cleanup);

    const updatedPrefs = { id: prefDocRef.id, ...next };
    res.status(200).json({
      success: true,
      message: "Preferences updated successfully",
      preferences: updatedPrefs,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in patchUserPreferences:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res
      .status(500)
      .json({ success: false, error: "Server error updating preferences" });
  }
};
export const sendPhoneNumberOTP = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "sendOtpToMobileController";
  const action = "sendOtpToMobile";
  const { phoneNumber, channel = "whatsapp" } = req.body;

  if (!phoneNumber) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Phone number is required",
      );
    });
    return res
      .status(400)
      .json({ success: false, message: "Phone number is required." });
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!accountSid || !authToken) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Twilio credentials missing",
      );
    });
    return res
      .status(500)
      .json({ success: false, message: "SMS/WhatsApp service misconfigured." });
  }

  const client = twilio(accountSid, authToken);
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  const hashedCode = crypto.createHash("sha256").update(otpCode).digest("hex");

  try {
    const existingQuery = await PhoneNumberVerification.where(
      "phoneNumber",
      "==",
      phoneNumber,
    )
      .limit(1)
      .get();

    const verificationData = {
      phoneNumber,
      code: hashedCode,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      updatedAt: new Date(),
    };

    if (existingQuery.empty) {
      await PhoneNumberVerification.add({
        ...verificationData,
        createdAt: new Date(),
      });
    } else {
      await existingQuery.docs[0].ref.update(verificationData);
    }

    const isWhatsApp = channel.toLowerCase() === "whatsapp";
    const fromAddress = isWhatsApp
      ? `whatsapp:${process.env.TWILIO_WHATSAPP_NUMBER}`
      : process.env.TWILIO_PHONE_NUMBER;
    const toAddress = isWhatsApp ? `whatsapp:${phoneNumber}` : phoneNumber;

    await client.messages.create({
      from: fromAddress,
      contentSid: process.env.TWILIO_CONTENT_SID,
      contentVariables: JSON.stringify({ 1: otpCode }),
      to: toAddress,
    });
    res.status(200).json({ success: true, message: `OTP sent to ${channel}` });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Twilio Error:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to send verification message",
    });
  }
};
export const toggleFollowingUsers = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "toggleFollowingController";
  const action = "toggleFollowing";

  try {
    const followerId = req.user?.uid || req.user?.id;
    const { followingId } = req.body;

    if (!followerId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    if (!followingId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing target followingId",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "Missing target followingId" });
    }

    if (followerId === followingId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "You cannot follow yourself",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "You cannot follow yourself" });
    }

    const [followQuery, targetUserQuery] = await Promise.all([
      Follow.where("followerId", "==", followerId)
        .where("followingId", "==", followingId)
        .limit(1)
        .get(),
      User.where("uid", "==", followingId).limit(1).get(),
    ]);

    const targetUserData = !targetUserQuery.empty
      ? targetUserQuery.docs[0].data()
      : null;
    const targetFirstName = targetUserData?.firstname || "User";

    if (!followQuery.empty) {
      await followQuery.docs[0].ref.delete();

      res.status(200).json({
        success: true,
        action: "unfollowed",
        message: `Unfollowed ${targetFirstName} successfully`,
      });

      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
      return;
    } else {
      const [, followerUserQuery] = await Promise.all([
        Follow.add({
          followerId,
          followingId,
          createdAt: new Date(),
        }),
        User.where("uid", "==", followerId).limit(1).get(),
      ]);

      const followerUserData = !followerUserQuery.empty
        ? followerUserQuery.docs[0].data()
        : null;
      const followerName = followerUserData?.firstname || "Someone";

      createNotification({
        notificationId: generateNotificationId("social"),
        recipientId: followingId,
        category: "social",
        isRead: false,
        actionType: "NEW_FOLLOWER",
        title: "New Follower",
        message: `${followerName} started following you`,
        payload: {
          followerId,
          firstname: followerName,
        },
        sendPush: true,
        sendSocket: true,
        saveToDb: true,
      }).catch((err) => console.error("Follow Notification Error:", err));

      res.status(200).json({
        success: true,
        action: "followed",
        message: `Followed ${targetFirstName} successfully`,
      });

      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
      return;
    }
  } catch (error) {
    console.error("Follow Toggle Error:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
/** GET /users/username-availability?username=ada_o — live check while typing. */
export const checkUsernameAvailability = async (req, res) => {
  try {
    const userId = req.user?.uid || req.user?.id;
    const requested = normalizeUsername(req.query?.username);
    const problem = validateUsername(requested);
    if (problem) {
      return res
        .status(200)
        .json({ success: true, username: requested, available: false, message: problem });
    }
    if (requested === normalizeUsername(req.user?.username)) {
      return res.status(200).json({
        success: true,
        username: requested,
        available: true,
        isCurrent: true,
        message: "This is your current username.",
      });
    }
    const available = await isUsernameAvailable(requested, userId);
    return res.status(200).json({
      success: true,
      username: requested,
      available,
      message: available ? `@${requested} is available.` : `@${requested} is already taken.`,
      suggestions: available ? [] : await suggestUsernames(requested, userId),
    });
  } catch (error) {
    console.error("checkUsernameAvailability error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not check that username right now." });
  }
};
export const updateUserProfile = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "updateUserProfileController";
  const action = "updateUserProfile";

  try {
    const userId = req.user?.id || req.user?.uid;
    const updates = req.body || {};

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    const allowedUpdates = [
      "bio",
      "skills",
      "username",
      "headline",
      "jobTitle",
      "website",
      "alternateEmails",
      "firstname",
      "lastname",
      "email",
      "profilePic",
      "organizationName",
      "department",
    ];

    const filteredUpdates = Object.keys(updates)
      .filter((key) => allowedUpdates.includes(key))
      .reduce((obj, key) => {
        obj[key] = updates[key];
        return obj;
      }, {});

    const userQuery = await User.where("uid", "==", userId).limit(1).get();

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const userDoc = userQuery.docs[0];
    const existingUserData = userDoc.data();
    const updateTimestamp = new Date();

    // Verified identities come from the school/organisation; the app shows
    // these fields locked, so the server must refuse them too.
    if (existingUserData.isVerified) {
      for (const locked of [
        "firstname",
        "lastname",
        "department",
        "email",
        "organizationName",
        "website",
      ]) {
        if (
          filteredUpdates[locked] !== undefined &&
          filteredUpdates[locked] !== existingUserData[locked]
        ) {
          return res.status(403).json({
            success: false,
            field: locked,
            message: "Verified details can't be edited.",
          });
        }
        delete filteredUpdates[locked];
      }
    }

    if (typeof filteredUpdates.email === "string") {
      const email = filteredUpdates.email.trim().toLowerCase();
      if (email !== String(existingUserData.email || "").toLowerCase()) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({
            success: false,
            field: "email",
            message: "Enter a valid email address.",
          });
        }
        const emailOwner = await User.where("email", "==", email).limit(1).get();
        if (!emailOwner.empty && emailOwner.docs[0].id !== userDoc.id) {
          return res.status(409).json({
            success: false,
            field: "email",
            message: "Another account already uses this email.",
          });
        }
      }
      filteredUpdates.email = email;
    }

    // Usernames are unique: changed in a transaction against the
    // `usernames` reservations, never with a plain field write.
    let newUsername = null;
    if (filteredUpdates.username !== undefined) {
      const requested = normalizeUsername(filteredUpdates.username);
      delete filteredUpdates.username;
      if (requested !== normalizeUsername(existingUserData.username)) {
        const problem = validateUsername(requested);
        if (problem) {
          return res
            .status(400)
            .json({ success: false, field: "username", message: problem });
        }
        try {
          newUsername = await changeUsername({
            uid: existingUserData.uid || userId,
            userDocRef: userDoc.ref,
            newName: requested,
          });
        } catch (err) {
          if (err?.code !== "USERNAME_TAKEN") throw err;
          return res.status(409).json({
            success: false,
            field: "username",
            message: err.message,
            suggestions: await suggestUsernames(requested, userId),
          });
        }
      }
    }

    const payload = {
      ...filteredUpdates,
      ...(newUsername ? { username: newUsername } : {}),
      updatedAt: updateTimestamp,
    };

    // username was already written by the transaction above.
    await userDoc.ref.set(
      { ...filteredUpdates, updatedAt: updateTimestamp },
      { merge: true },
    );

    const mergedUserData = {
      ...existingUserData,
      ...payload,
    };

    const {
      resetPinOTP,
      resetPinOTPExpires,
      iCashPin,
      password,
      refreshTokens,
      ...sanitizedUser
    } = mergedUserData;

    const updatedUser = { id: userDoc.id, ...sanitizedUser };

    res.status(200).json({
      success: true,
      data: updatedUser,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error updating user profile:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server Error" });
  }
};
export const checkAccountState = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "checkAccountStateController";
  const action = "checkAccountState";

  try {
    const userId = req.user?.uid || req.user?.id;

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    const userQuery = await User.where("uid", "==", userId).limit(1).get();

    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const user = userQuery.docs[0].data();

    res.status(200).json({
      success: true,
      user: {
        uid: user.uid,
        isSuspended: user.isSuspended || false,
      },
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Check Account State Error:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
export const markNotificationAsRead = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "markNotificationAsReadController";
  const action = "markNotificationAsRead";

  try {
    const { id } = req.params;
    const userId = req.user?.uid || req.user?.id;

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    if (!id) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Notification ID required",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "Notification ID is required." });
    }

    const notificationQuery = await Notification.where(
      "notificationId",
      "==",
      id,
    )
      .where("recipientId", "==", userId)
      .limit(1)
      .get();

    if (notificationQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Notification not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "Notification not found" });
    }

    const notificationDoc = notificationQuery.docs[0];
    const existingData = notificationDoc.data();
    const updateTimestamp = new Date();

    await notificationDoc.ref.update({
      isRead: true,
      updatedAt: updateTimestamp,
    });

    // The list shows this notification as the face of its group, so clear the
    // rest of the group too; otherwise it stays in the Unread tab.
    const groupKey = notificationGroupKey(existingData);
    const siblingsSnap = await Notification.where("recipientId", "==", userId)
      .where("actionType", "==", existingData.actionType || "unknown")
      .get();
    const siblingBatch = db.batch();
    let siblingCount = 0;
    siblingsSnap.docs.forEach((doc) => {
      const data = doc.data();
      if (
        doc.id !== notificationDoc.id &&
        isNotificationUnread(data) &&
        notificationGroupKey(data) === groupKey
      ) {
        siblingBatch.update(doc.ref, { isRead: true, updatedAt: updateTimestamp });
        siblingCount += 1;
      }
    });
    if (siblingCount > 0) await siblingBatch.commit();

    const notification = {
      id: notificationDoc.id,
      ...existingData,
      isRead: true,
      updatedAt: updateTimestamp,
    };
    res.status(200).json({
      success: true,
      message: "Notification marked as read",
      notification,
      groupMarkedCount: siblingCount + 1,
    });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error marking notification as read:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
export const markAllNotificationsAsRead = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "markAllNotificationAsReadController";
  const action = "markAllNotificationAsRead";

  try {
    const userId = req.user?.uid || req.user?.id;

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user context",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user context." });
    }

    // Filter in code: older records have no `isRead` field at all, and an
    // `isRead == false` query never matches a missing field.
    const allQuery = await Notification.where("recipientId", "==", userId).get();
    const unreadDocs = allQuery.docs.filter((doc) =>
      isNotificationUnread(doc.data()),
    );
    const unreadQuery = { empty: unreadDocs.length === 0, docs: unreadDocs, size: unreadDocs.length };

    if (unreadQuery.empty) {
      res.status(200).json({
        success: true,
        message: "All notifications marked as read",
        modifiedCount: 0,
      });
      setImmediate(() => {
        logControllerPerformance(controllerName, action, startTime, "success");
      });
      return;
    }

    const batches = [];
    let currentBatch = db.batch();
    let operationCount = 0;
    const updateTimestamp = new Date();

    unreadQuery.docs.forEach((doc) => {
      currentBatch.update(doc.ref, {
        isRead: true,
        updatedAt: updateTimestamp,
      });
      operationCount++;

      if (operationCount === 500) {
        batches.push(currentBatch.commit());
        currentBatch = db.batch();
        operationCount = 0;
      }
    });

    if (operationCount > 0) {
      batches.push(currentBatch.commit());
    }

    await Promise.all(batches);

    res.status(200).json({
      success: true,
      message: "All notifications marked as read",
      modifiedCount: unreadQuery.size,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error marking all notifications as read:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res
      .status(500)
      .json({ success: false, message: "Server error updating notifications" });
  }
};
export const verifyPasswordInapp = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "verifyPasswordInAppController";
  const action = "verifyPasswordInApp";
  const { password } = req.body;
  const userId = req.user?.uid || req.user?.id;

  if (!userId) {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Unauthorized user context",
      );
    });
    return res
      .status(401)
      .json({ success: false, message: "Unauthorized user context." });
  }

  if (!password || typeof password !== "string") {
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        "Password is required",
      );
    });
    return res
      .status(400)
      .json({ success: false, message: "Password is required." });
  }

  try {
    const userQuery = await User.where("uid", "==", userId).limit(1).get();
    if (userQuery.empty) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "User not found",
        );
      });
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const userDoc = userQuery.docs[0];
    const user = userDoc.data();

    if (!user.password) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Password not set for user",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Incorrect current password" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Incorrect current password",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Incorrect current password" });
    }
    res.status(200).json({ success: true, message: "Password verified" });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Error in verifyPasswordInapp:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
export const handleUnifiedCourseSearch = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "handleUnifiedCourseSearchController";
  const action = "handleUnifiedCourseSearch";

  try {
    const searchQuery = req.query.q;
    if (
      !searchQuery ||
      typeof searchQuery !== "string" ||
      searchQuery.trim().length < 2
    ) {
      return res.status(200).json({ success: true, courses: [] });
    }

    const searchTerm = searchQuery.toLowerCase().trim();
    const institutionalSnapshot = await Course.get();
    const institutionalCourses = [];

    institutionalSnapshot.forEach((doc) => {
      const data = doc.data();
      const courseTitle = (data.courseTitle || "").toLowerCase();
      const courseCode = (data.courseCode || "").toLowerCase();
      const department = (data.department || "").toLowerCase();

      if (
        courseTitle.includes(searchTerm) ||
        courseCode.includes(searchTerm) ||
        department.includes(searchTerm)
      ) {
        institutionalCourses.push({ id: doc.id, ...data });
      }
    });

    const limitedInstitutional = institutionalCourses.slice(0, 25);
    const allLecturerUids = [
      ...new Set(
        limitedInstitutional
          .map((course) => course.lecturerIds?.[course.lecturerIds.length - 1])
          .filter(Boolean),
      ),
    ];

    let lecturerMap = {};
    if (allLecturerUids.length > 0) {
      const chunks = [];
      for (let i = 0; i < allLecturerUids.length; i += 30) {
        chunks.push(allLecturerUids.slice(i, i + 30));
      }

      for (const chunk of chunks) {
        const lecturerSnapshot = await User.where("uid", "in", chunk).get();
        lecturerSnapshot.forEach((doc) => {
          const user = doc.data();
          lecturerMap[user.uid] =
            `${user.firstname || ""} ${user.lastname || ""}`.trim();
        });
      }
    }

    const normalizedInstitutional = limitedInstitutional.map((course) => {
      const mappedInstructors = course.lecturerIds
        ?.map((uid) => lecturerMap[uid])
        .filter(Boolean)
        .join(", ");

      return {
        id: course.id,
        courseId: course.courseId,
        courseTitle: course.courseTitle,
        courseCode: course.courseCode,
        semester: course.semester,
        session: course.session,
        credits: course.credits,
        isPremiumPaid: false,
        price: 0,
        thumbnail: course.thumbnailUrl || null,
        studentsCount: course.studentsEnrolled?.length || 0,
        isActive: course.isActive ?? true,
        instructors:
          mappedInstructors || course.instructorName || "Course Instructor",
      };
    });

    const dynamicUnifiedResults = normalizedInstitutional.sort((a, b) =>
      (a.courseTitle || "").localeCompare(b.courseTitle || ""),
    );

    res.status(200).json({
      success: true,
      courses: dynamicUnifiedResults,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Institutional course search failure:", error.message);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: "Internal server lookup engine exception error.",
    });
  }
};
export const handleUnifiedResourceSearch = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "handleUnifiedResourceSearchController";
  const action = "handleUnifiedResourceSearch";

  try {
    const searchQuery = req.query.q;
    if (
      !searchQuery ||
      typeof searchQuery !== "string" ||
      searchQuery.trim().length < 2
    ) {
      return res.status(200).json({ success: true, resources: [] });
    }

    const searchTerm = searchQuery.toLowerCase().trim();
    const institutionalSnapshot = await Course.get();
    const institutionalMatches = [];

    institutionalSnapshot.forEach((doc) => {
      const data = doc.data();
      const courseTitle = (data.courseTitle || "").toLowerCase();
      const courseCode = (data.courseCode || "").toLowerCase();
      const resources = Array.isArray(data.resources) ? data.resources : [];

      const hasMatchingResource = resources.some((res) => {
        try {
          if (typeof res === "string") {
            const rawFileName = res.split("/").pop() || "";
            const cleanedFileName = decodeURIComponent(rawFileName)
              .split("?")[0]
              .toLowerCase();
            return cleanedFileName.includes(searchTerm);
          } else if (res && typeof res === "object") {
            const title = (res.resourceTitle || "").toLowerCase();
            const url = (res.resourceUrl || "").toLowerCase();
            return title.includes(searchTerm) || url.includes(searchTerm);
          }
          return false;
        } catch {
          return false;
        }
      });

      if (
        courseTitle.includes(searchTerm) ||
        courseCode.includes(searchTerm) ||
        hasMatchingResource
      ) {
        institutionalMatches.push({ id: doc.id, ...data });
      }
    });

    const limitedInstitutional = institutionalMatches.slice(0, 30);
    const normalizedInstitutional = [];

    limitedInstitutional.forEach((course) => {
      const resources = Array.isArray(course.resources) ? course.resources : [];
      if (resources.length === 0) return;

      const courseTitle = course.courseTitle || "";
      const courseCode = course.courseCode || "";

      resources.forEach((res) => {
        let resourceId = "";
        let resourceTitle = "";
        let resourceUrl = "";
        let resourceSize = 0;
        let resourceMimetype = "";
        if (typeof res === "string") {
          resourceUrl = res;
          let cleanedFileName = "Untitled Material";
          try {
            const rawFileName = res.split("/").pop() || "Untitled Material";
            cleanedFileName = decodeURIComponent(rawFileName).split("?")[0];
          } catch {
            cleanedFileName = "Untitled Material";
          }
          resourceTitle = cleanedFileName.split("-").pop() || cleanedFileName;
          const base64Hash = Buffer.from(res)
            .toString("base64")
            .substring(0, 8);
          resourceId = `${course.courseId || course.id}-${base64Hash}`;
          resourceMimetype = "application/pdf";
        } else if (res && typeof res === "object") {
          resourceUrl = res.resourceUrl || "";
          resourceTitle = res.resourceTitle || "Untitled Material";
          resourceId = res.resourceId || `${course.courseId || course.id}-res`;
          resourceSize = res.resourceSize || 0;
          resourceMimetype = res.resourceMimetype || "application/octet-stream";
        }

        if (!resourceUrl) return;

        const matchesQuery =
          courseTitle.toLowerCase().includes(searchTerm) ||
          courseCode.toLowerCase().includes(searchTerm) ||
          resourceTitle.toLowerCase().includes(searchTerm);

        if (matchesQuery) {
          const fileFormat =
            resourceMimetype.split("/").pop()?.toUpperCase() ||
            resourceUrl.split(".").pop()?.split("?")[0]?.toUpperCase() ||
            "PDF";

          normalizedInstitutional.push({
            id: resourceId,
            resourceId: resourceId,
            title: resourceTitle,
            resourceTitle: resourceTitle,
            url: resourceUrl,
            resourceUrl: resourceUrl,
            resourceSize: resourceSize,
            resourceMimetype: resourceMimetype,
            format: fileFormat,
            isPremiumPaid: false,
            price: 0,
            metaSource: `${courseCode || course.department || "Course"} Institutional`,
            courseId: course.courseId || course.id,
            courseTitle: courseTitle,
          });
        }
      });
    });

    const unifiedResources = normalizedInstitutional.sort((a, b) =>
      a.title.localeCompare(b.title),
    );

    res.status(200).json({
      success: true,
      resources: unifiedResources,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error(
      "Institutional resource library lookup down: ",
      error.message,
    );
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({
      success: false,
      message: "Internal engine error resolving resource records.",
    });
  }
};
export const searchUserUsingUidOrNameQuery = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "searchUserUsingUidOrNameQueryController";
  const action = "searchUserUsingUidOrNameQuery";
  const { q, uid, viewerRole, viewerTier } = req.query;

  const isAdmin = viewerRole === "admin";

  try {
    let users = [];

    if (uid) {
      const userQuery = await User.where("uid", "==", uid).limit(1).get();
      if (!userQuery.empty) {
        users.push({ id: userQuery.docs[0].id, ...userQuery.docs[0].data() });
      }
    } else if (q && typeof q === "string" && q.trim().length > 0) {
      const snapshot = await User.get();
      const searchTerm = q.trim().toLowerCase();

      snapshot.forEach((doc) => {
        const data = doc.data();
        const firstname = (data.firstname || "").toLowerCase();
        const lastname = (data.lastname || "").toLowerCase();
        const username = (data.username || "").toLowerCase();

        let isMatch =
          firstname.includes(searchTerm) ||
          lastname.includes(searchTerm) ||
          username.includes(searchTerm);

        if (isAdmin && !isMatch) {
          const userUid = (data.uid || "").toLowerCase();
          const itagusername = (data.itagusername || "").toLowerCase();
          const schoolCode = (data.schoolCode || "").toLowerCase();
          const email = (data.email || "").toLowerCase();
          const department = (data.department || "").toLowerCase();
          const matricNumber = (data.matricNumber || "").toLowerCase();
          const staffId = (data.staffId || "").toLowerCase();

          isMatch =
            userUid.includes(searchTerm) ||
            itagusername.includes(searchTerm) ||
            schoolCode.includes(searchTerm) ||
            email.includes(searchTerm) ||
            department.includes(searchTerm) ||
            matricNumber.includes(searchTerm) ||
            staffId.includes(searchTerm);
        }

        if (isMatch) {
          users.push({ id: doc.id, ...data });
        }
      });
      users = users.slice(0, 20);
    } else {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Query or UID required",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "Query or UID required" });
    }

    const safeResults = users.map((u) => {
      const isPro = viewerTier === "pro" || viewerTier === "premium";
      const isEnterprise = viewerRole === "enterprise";

      return {
        uid: u.uid,
        firstname: u.firstname,
        email: u.email,
        username: u.username,
        lastname: u.lastname,
        profilePic: u.profilePic,
        usertype: u.usertype,
        tier: u.tier,
        isVerified: u.isVerified,
        organizationName: u.organizationName || "",
        displayScore:
          isEnterprise || isPro ? Math.round(u.currentIScore || 0) : "Locked",
        bio: isAdmin ? u.bio : "",
        pointsBalance: isAdmin ? u.pointsBalance : "",
        pendingSalesBalance: isAdmin ? u.pendingSalesBalance : "",
        website: isAdmin ? u.website : "",
        headline: isAdmin ? u.headline : "",
        department: isAdmin ? u.department : "",
        staffId: isAdmin ? u.staffId : "",
        matricNumber: isAdmin ? u.matricNumber : "",
        itagusername: isAdmin ? u.itagusername : "",
        schoolName: isAdmin ? u.schoolName : "",
        country: isAdmin ? u.country : "",
        current_level: isAdmin ? u.current_level : "",
        isSuspended: isAdmin ? u.isSuspended : "",
        twoFactorEnabled: isAdmin ? u.twoFactorEnabled : "",
      };
    });

    res
      .status(200)
      .json({ success: true, data: uid ? safeResults[0] : safeResults });
    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Search Users Controller Error:", error);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ message: error.message, success: false });
  }
};
export const registerDropOffStation = async (req, res) => {
  const startTime = Date.now();
  const controllerName = "registerDropOffStationController";
  const action = "registerDropOffStation";

  try {
    const { name, address, images, latitude, longitude } = req.body;
    const userId = req.user?.id || req.user?.uid;

    if (!userId) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Unauthorized user identifier",
        );
      });
      return res
        .status(401)
        .json({ success: false, message: "Unauthorized user identifier" });
    }

    if (
      !name ||
      !address ||
      latitude === undefined ||
      longitude === undefined
    ) {
      setImmediate(() => {
        logControllerPerformance(
          controllerName,
          action,
          startTime,
          "error",
          "Missing required station fields.",
        );
      });
      return res
        .status(400)
        .json({ success: false, message: "Missing required station fields." });
    }

    const stationId =
      typeof generateStationId === "function"
        ? generateStationId()
        : `STN-${Date.now()}`;
    const ticketRefId =
      typeof generateTicketId === "function"
        ? generateTicketId(userId)
        : `TKT-${Date.now()}`;
    const now = new Date();

    const newRequest = {
      id: stationId,
      userId,
      name,
      address,
      images: Array.isArray(images) ? images : [],
      latitude,
      longitude,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    const newTicket = {
      userId,
      ticketRefId,
      source: "in-app",
      category: "technical",
      summary: `New Station Registration: ${name}`,
      originalMessage: `User ${userId} requests to register drop-off station ${name} at ${address} with coordinates: ${latitude} ${longitude}.`,
      severity: "high",
      status: "open",
      createdAt: now,
      updatedAt: now,
    };

    await Promise.all([
      DropOffStation.doc(stationId).set(newRequest),
      SupportTicket.add(newTicket),
      typeof createNotification === "function"
        ? createNotification({
            notificationId:
              typeof generateNotificationId === "function"
                ? generateNotificationId("store")
                : `NOTIF-${Date.now()}`,
            recipientId: userId,
            isRead: false,
            category: "store",
            actionType: "STATION_REQUEST_RECEIVED",
            title: "Drop-off Station Registration Request Received",
            message:
              "Your drop-off station request has been received and is under review. Expect a reply within 5 days.",
            payload: {
              requestId: stationId,
              address: newRequest.address,
            },
          })
        : Promise.resolve(),
      typeof notifyAdmins === "function"
        ? notifyAdmins(
            { role: ["super_admin", "moderator"] },
            {
              notificationId:
                typeof generateNotificationId === "function"
                  ? generateNotificationId("store")
                  : `NOTIF-ADM-${Date.now()}`,
              actionType: "NEW_STATION_REGISTRATION",
              title: "New Station Request",
              message: `New drop-off station "${name}" submitted by user ${userId}.`,
              payload: { ticketRefId, requestId: stationId, name, userId },
            },
            true,
          ).catch((err) => console.error("Admin notification failed:", err))
        : Promise.resolve(),
    ]);

    res.status(200).json({
      success: true,
      message: "Request submitted successfully",
      stationId,
    });

    setImmediate(() => {
      logControllerPerformance(controllerName, action, startTime, "success");
    });
  } catch (error) {
    console.error("Register Drop-Off Station Error:", error.message);
    setImmediate(() => {
      logControllerPerformance(
        controllerName,
        action,
        startTime,
        "error",
        error.message,
      );
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
};