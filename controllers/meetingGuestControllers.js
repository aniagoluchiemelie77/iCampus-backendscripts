import crypto from "crypto";
import { Lectures, MeetingGuestRequests } from "../tableDeclarations.js";
import { getIO } from "./socket.js";
import {
  hashMeetingGuestToken,
  resolveMeetingGuestToken,
  signMeetingGuestToken,
} from "../utils/meetingGuestAuth.js";

const findLectureDoc = async (lectureId) => {
  const snapshot = await Lectures.where("id", "==", lectureId).limit(1).get();
  return snapshot.empty ? null : snapshot.docs[0];
};

const isHost = (lecture, user) =>
  lecture?.hostId === (user?.uid || user?.id);

const expiryDate = (request) =>
  request.expiresAt?.toDate
    ? request.expiresAt.toDate()
    : new Date(request.expiresAt);

const guestInviteMatches = (lecture, token) => {
  if (!lecture?.guestInviteTokenHash || !token) return false;
  const expected = Buffer.from(lecture.guestInviteTokenHash, "hex");
  const actual = Buffer.from(hashMeetingGuestToken(token), "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

export const requestMeetingGuestAccess = async (req, res) => {
  try {
    const lectureId = String(req.params.lectureId || "");
    const inviteToken = String(req.body?.inviteToken || "");
    const displayName = String(req.body?.displayName || "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 60);
    if (!lectureId || !/^[a-f0-9]{64}$/i.test(inviteToken) || !displayName) {
      return res.status(400).json({
        success: false,
        message: "A valid invite and display name are required.",
      });
    }

    const lectureDoc = await findLectureDoc(lectureId);
    const lecture = lectureDoc?.data();
    if (
      !lecture ||
      lecture.allowExternalGuests !== true ||
      !guestInviteMatches(lecture, inviteToken)
    ) {
      return res.status(404).json({
        success: false,
        message: "This guest invitation is invalid or no longer available.",
      });
    }
    if (["completed", "cancelled"].includes(lecture.status)) {
      return res.status(410).json({ success: false, message: "This meeting has ended." });
    }

    const guestId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const requestToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
    await MeetingGuestRequests.doc(requestId).set({
      requestId,
      guestId,
      lectureId,
      displayName,
      requestTokenHash: hashMeetingGuestToken(requestToken),
      status: "waiting",
      micAllowed: false,
      createdAt: new Date(),
      expiresAt,
    });

    return res.status(201).json({
      success: true,
      requestToken,
      status: "waiting",
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    console.error("Failed to request external meeting access:", error);
    return res.status(500).json({
      success: false,
      message: "Could not request access to this meeting.",
    });
  }
};

export const getMeetingGuestRequestStatus = async (req, res) => {
  try {
    const requestToken = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!/^[a-f0-9]{64}$/i.test(requestToken)) {
      return res.status(401).json({ success: false, message: "Invalid guest request token." });
    }
    const requestHash = hashMeetingGuestToken(requestToken);
    const snapshot = await MeetingGuestRequests.where("requestTokenHash", "==", requestHash)
      .limit(1)
      .get();
    if (snapshot.empty) {
      return res.status(404).json({ success: false, message: "Guest request not found." });
    }

    const request = snapshot.docs[0].data();
    const expiresAt = expiryDate(request).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return res.status(410).json({ success: false, message: "This guest request has expired." });
    }
    if (request.status !== "approved") {
      return res.status(200).json({ success: true, status: request.status });
    }
    const sessionToken = signMeetingGuestToken({
      lectureId: request.lectureId,
      requestId: request.requestId,
      guestId: request.guestId,
    });
    if (!(await resolveMeetingGuestToken(sessionToken))) {
      return res.status(410).json({
        success: false,
        message: "This meeting is no longer available to guests.",
      });
    }
    return res.status(200).json({
      success: true,
      status: "approved",
      sessionToken,
      lectureId: request.lectureId,
      displayName: request.displayName,
    });
  } catch (error) {
    console.error("Failed to read external meeting request status:", error);
    return res.status(500).json({
      success: false,
      message: "Could not check the guest request status.",
    });
  }
};

export const getMeetingGuestInfo = async (req, res) => {
  try {
    const token = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const guest = await resolveMeetingGuestToken(token);
    if (!guest) {
      return res.status(401).json({ success: false, message: "Guest access is no longer valid." });
    }
    const { lecture } = guest;
    return res.status(200).json({
      success: true,
      lecture: {
        id: lecture.id,
        hostId: lecture.hostId,
        topicName: lecture.topicName,
        date: lecture.date,
        startTime: lecture.startTime,
        endTime: lecture.endTime,
        lectureType: lecture.lectureType,
        status: lecture.status,
        courseId: null,
        isLive: lecture.isLive === true,
      },
      guest: {
        uid: guest.uid,
        firstname: guest.displayName,
        lastname: "",
        username: guest.displayName,
        tier: "free",
        profilePic: [],
        isExternalGuest: true,
      },
    });
  } catch (error) {
    console.error("Failed to load external meeting details:", error);
    return res.status(500).json({
      success: false,
      message: "Could not load this meeting.",
    });
  }
};

export const listMeetingGuestRequests = async (req, res) => {
  try {
    const lectureDoc = await findLectureDoc(String(req.params.lectureId || ""));
    if (!lectureDoc) return res.status(404).json({ success: false, message: "Meeting not found." });
    const lecture = lectureDoc.data();
    if (!isHost(lecture, req.user)) {
      return res.status(403).json({ success: false, message: "Only the host can manage guests." });
    }

    const snapshot = await MeetingGuestRequests.where("lectureId", "==", lecture.id).get();
    const requests = snapshot.docs
      .map((doc) => doc.data())
      .filter(
        (request) =>
          ["waiting", "approved"].includes(request.status) &&
          Number.isFinite(expiryDate(request).getTime()) &&
          expiryDate(request).getTime() > Date.now(),
      )
      .sort((a, b) => {
        const timeA = a.createdAt?.toDate
          ? a.createdAt.toDate().getTime()
          : new Date(a.createdAt).getTime();
        const timeB = b.createdAt?.toDate
          ? b.createdAt.toDate().getTime()
          : new Date(b.createdAt).getTime();
        return timeA - timeB;
      })
      .map(({ requestId, guestId, displayName, status, createdAt }) => ({
        requestId,
        guestId,
        displayName,
        status,
        createdAt: createdAt?.toDate ? createdAt.toDate().toISOString() : createdAt,
      }));
    return res.status(200).json({ success: true, requests });
  } catch (error) {
    console.error("Failed to list meeting guest requests:", error);
    return res.status(500).json({
      success: false,
      message: "Could not load guest requests.",
    });
  }
};

export const decideMeetingGuestRequest = async (req, res) => {
  try {
    const { lectureId, requestId } = req.params;
    const lectureDoc = await findLectureDoc(String(lectureId || ""));
    if (!lectureDoc) return res.status(404).json({ success: false, message: "Meeting not found." });
    const lecture = lectureDoc.data();
    if (!isHost(lecture, req.user)) {
      return res.status(403).json({ success: false, message: "Only the host can manage guests." });
    }
    if (["completed", "cancelled"].includes(lecture.status)) {
      return res.status(410).json({ success: false, message: "This meeting has ended." });
    }
    if (lecture.allowExternalGuests !== true) {
      return res.status(409).json({ success: false, message: "External guests are disabled." });
    }
    const decision = req.body?.decision;
    if (!["admit", "deny"].includes(decision)) {
      return res.status(400).json({ success: false, message: "Decision must be admit or deny." });
    }

    const requestRef = MeetingGuestRequests.doc(requestId);
    let updatedRequest;
    await requestRef.firestore.runTransaction(async (transaction) => {
      const requestSnapshot = await transaction.get(requestRef);
      if (!requestSnapshot.exists) {
        const error = new Error("Guest request not found.");
        error.status = 404;
        throw error;
      }
      const request = requestSnapshot.data();
      if (request.lectureId !== lecture.id || request.status !== "waiting") {
        const error = new Error("Guest request is no longer pending.");
        error.status = 409;
        throw error;
      }
      const requestExpiry = expiryDate(request).getTime();
      if (!Number.isFinite(requestExpiry) || requestExpiry <= Date.now()) {
        const error = new Error("Guest request has expired.");
        error.status = 410;
        throw error;
      }
      updatedRequest = {
        ...request,
        status: decision === "admit" ? "approved" : "denied",
        decidedAt: new Date(),
      };
      transaction.update(requestRef, {
        status: updatedRequest.status,
        decidedAt: updatedRequest.decidedAt,
      });
    });
    return res.status(200).json({
      success: true,
      request: {
        requestId: updatedRequest.requestId,
        guestId: updatedRequest.guestId,
        displayName: updatedRequest.displayName,
        status: updatedRequest.status,
      },
    });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status === 500) console.error("Failed to decide meeting guest request:", error);
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Could not update the guest request." : error.message,
    });
  }
};

export const removeMeetingGuest = async (req, res) => {
  try {
    const { lectureId, requestId } = req.params;
    const lectureDoc = await findLectureDoc(String(lectureId || ""));
    if (!lectureDoc) return res.status(404).json({ success: false, message: "Meeting not found." });
    const lecture = lectureDoc.data();
    if (!isHost(lecture, req.user)) {
      return res.status(403).json({ success: false, message: "Only the host can manage guests." });
    }

    const requestRef = MeetingGuestRequests.doc(requestId);
    const requestSnapshot = await requestRef.get();
    if (!requestSnapshot.exists) {
      return res.status(404).json({ success: false, message: "Guest request not found." });
    }
    const request = requestSnapshot.data();
    if (request.lectureId !== lecture.id || request.status !== "approved") {
      return res.status(409).json({ success: false, message: "Guest is not admitted to this meeting." });
    }
    await requestRef.update({ status: "removed", removedAt: new Date() });

    const io = getIO();
    const guestSockets = await io.in(`lecture_${lecture.id}`).fetchSockets();
    for (const socket of guestSockets) {
      if (socket.data?.guest?.requestId === requestId) {
        socket.emit("guest_removed", { lectureId: lecture.id });
        socket.disconnect(true);
      }
    }
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Failed to remove meeting guest:", error);
    return res.status(500).json({ success: false, message: "Could not remove this guest." });
  }
};
