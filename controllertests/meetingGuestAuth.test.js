import { jest } from "@jest/globals";

const request = {
  requestId: "request-1",
  guestId: "guest-1",
  lectureId: "lecture-1",
  displayName: "External guest",
  status: "approved",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
};
const lecture = {
  id: "lecture-1",
  hostId: "host-1",
  allowExternalGuests: true,
  status: "ongoing",
};

jest.unstable_mockModule("../tableDeclarations.js", () => ({
  MeetingGuestRequests: {
    doc: () => ({
      get: async () => ({ exists: true, data: () => request }),
    }),
  },
  Lectures: {
    where: () => ({
      limit: () => ({
        get: async () => ({
          empty: false,
          docs: [{ data: () => lecture }],
        }),
      }),
    }),
  },
}));

const { resolveMeetingGuestToken, signMeetingGuestToken } = await import(
  "../utils/meetingGuestAuth.js"
);

describe("meeting guest token authorization", () => {
  const originalSecret = process.env.JWT_SECRET;
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = "test-only-signing-secret";
    request.status = "approved";
    request.expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    lecture.allowExternalGuests = true;
    lecture.status = "ongoing";
    token = signMeetingGuestToken({
      lectureId: request.lectureId,
      requestId: request.requestId,
      guestId: request.guestId,
    });
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  test("accepts an approved guest only for the invited meeting", async () => {
    await expect(resolveMeetingGuestToken(token)).resolves.toMatchObject({
      lectureId: "lecture-1",
      displayName: "External guest",
    });
  });

  test.each(["waiting", "denied", "removed"])(
    "rejects a guest request in %s state",
    async status => {
      request.status = status;
      await expect(resolveMeetingGuestToken(token)).resolves.toBeNull();
    },
  );

  test("rejects guest tokens after access is disabled or the meeting ends", async () => {
    lecture.allowExternalGuests = false;
    await expect(resolveMeetingGuestToken(token)).resolves.toBeNull();

    lecture.allowExternalGuests = true;
    lecture.status = "completed";
    await expect(resolveMeetingGuestToken(token)).resolves.toBeNull();
  });

  test("rejects expired guest approval records", async () => {
    request.expiresAt = new Date(Date.now() - 1000);
    await expect(resolveMeetingGuestToken(token)).resolves.toBeNull();
  });
});
