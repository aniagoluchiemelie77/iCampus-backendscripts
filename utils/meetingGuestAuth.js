import crypto from "crypto";
import jwt from "jsonwebtoken";
import { Lectures, MeetingGuestRequests } from "../tableDeclarations.js";

export const hashMeetingGuestToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

export const signMeetingGuestToken = ({ lectureId, requestId, guestId }) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured.");
  return jwt.sign(
    { typ: "meeting_guest", lectureId, requestId, guestId },
    secret,
    {
      algorithm: "HS256",
      audience: "icampus-meeting-guest",
      issuer: "icampus",
      expiresIn: "4h",
    },
  );
};

const findLecture = async (lectureId) => {
  const snapshot = await Lectures.where("id", "==", lectureId).limit(1).get();
  return snapshot.empty ? null : snapshot.docs[0].data();
};

export const resolveMeetingGuestToken = async (token) => {
  if (!token || !process.env.JWT_SECRET) return null;

  let claims;
  try {
    claims = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ["HS256"],
      audience: "icampus-meeting-guest",
      issuer: "icampus",
    });
  } catch {
    return null;
  }
  if (
    !claims ||
    claims.typ !== "meeting_guest" ||
    !claims.lectureId ||
    !claims.requestId ||
    !claims.guestId
  ) {
    return null;
  }

  const [requestSnapshot, lecture] = await Promise.all([
    MeetingGuestRequests.doc(claims.requestId).get(),
    findLecture(claims.lectureId),
  ]);
  if (!requestSnapshot.exists || !lecture) return null;

  const request = requestSnapshot.data();
  const expiry = request.expiresAt?.toDate
    ? request.expiresAt.toDate()
    : new Date(request.expiresAt);
  if (
    request.status !== "approved" ||
    request.lectureId !== claims.lectureId ||
    request.guestId !== claims.guestId ||
    !Number.isFinite(expiry.getTime()) ||
    expiry.getTime() <= Date.now() ||
    lecture.allowExternalGuests !== true ||
    ["completed", "cancelled"].includes(lecture.status)
  ) {
    return null;
  }

  return {
    uid: `guest_${request.guestId}`,
    guestId: request.guestId,
    requestId: claims.requestId,
    lectureId: claims.lectureId,
    displayName: request.displayName,
    lecture,
  };
};
