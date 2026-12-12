import { prepareLectureData } from "../utils/onlineClassLinkGenerator.js";

describe("prepareLectureData", () => {
  const originalBaseUrl = process.env.APP_LIVE_BASE_URL;

  afterEach(() => {
    if (originalBaseUrl === undefined) {
      delete process.env.APP_LIVE_BASE_URL;
    } else {
      process.env.APP_LIVE_BASE_URL = originalBaseUrl;
    }
  });

  test("creates a course-less meeting link and includes guest access only when enabled", () => {
    process.env.APP_LIVE_BASE_URL = "https://live.useicampus.io/";

    const guestMeeting = prepareLectureData({
      lectureType: "Online",
      courseId: null,
      lectureId: "meeting-123",
      guestInviteToken: "a-secure-token",
    });
    const accountMeeting = prepareLectureData({
      lectureType: "Online",
      courseId: null,
      lectureId: "meeting-456",
      guestInviteToken: null,
    });

    expect(guestMeeting.location).toBe(
      "https://live.useicampus.io/session/meeting-123?guestInviteToken=a-secure-token",
    );
    expect(accountMeeting.location).toBe(
      "https://live.useicampus.io/session/meeting-456",
    );
  });

  test("preserves course lecture links", () => {
    process.env.APP_LIVE_BASE_URL = "https://live.useicampus.io";

    const lecture = prepareLectureData({
      lectureType: "Online",
      courseId: "course-123",
    });

    expect(lecture.location).toMatch(
      /^https:\/\/live\.useicampus\.io\/course-123\/[a-f0-9]{8}$/,
    );
  });

  test("requires an ID for course-less Online meeting links", () => {
    process.env.APP_LIVE_BASE_URL = "https://live.useicampus.io";

    expect(() =>
      prepareLectureData({ lectureType: "Online", courseId: null }),
    ).toThrow("A lecture ID is required to generate a meeting link.");
  });
});
