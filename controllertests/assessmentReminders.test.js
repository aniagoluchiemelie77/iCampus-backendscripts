import {
  assessmentAccessState,
  assessmentSubmissionDeadline,
  assessmentReminderText,
  dueAssessmentReminders,
} from "../utils/assessmentReminders.js";

const start = new Date("2026-12-03T10:00:00Z");
const at = (minutes) => new Date(start.getTime() + minutes * 60000);
const test60 = {
  isPublished: true,
  scheduledStart: start.toISOString(),
  endTime: at(60).toISOString(),
};
const kinds = (assessment, minutes) =>
  dueAssessmentReminders(assessment, at(minutes)).map((r) => r.kind);

describe("dueAssessmentReminders", () => {
  test("reminds before, during and near the end of a one-hour test", () => {
    expect(kinds(test60, -46)).toEqual([]);
    expect(kinds(test60, -45)).toEqual(["start"]);
    expect(kinds(test60, 0)).toEqual(["live"]);
    expect(kinds(test60, 20)).toEqual([]);
    expect(kinds(test60, 30)).toEqual(["deadline"]);
    expect(kinds(test60, 60)).toEqual([]);
  });

  describe("assessmentAccessState", () => {
    const scheduledStart = new Date("2026-12-11T12:00:00Z");
    const dueDate = new Date("2026-12-11T12:30:00Z");
    const assessment = {
      isPublished: true,
      scheduledStart: scheduledStart.toISOString(),
      dueDate: dueDate.toISOString(),
    };

    test("allows a 15-minute late start but closes strictly at dueDate", () => {
      expect(assessmentAccessState(assessment, new Date("2026-12-11T11:59:59Z"))).toBe("not_started");
      expect(assessmentAccessState(assessment, new Date("2026-12-11T12:15:00Z"))).toBe("open");
      expect(assessmentAccessState(assessment, new Date("2026-12-11T12:15:01Z"))).toBe("late");
      expect(assessmentAccessState(assessment, dueDate)).toBe("closed");
    });
  });

  describe("assessmentSubmissionDeadline", () => {
    test("uses the earlier of duration and absolute deadline", () => {
      const started = new Date("2026-12-11T12:00:00Z");
      const assessment = {
        duration: 30,
        dueDate: "2026-12-11T12:20:00Z",
      };

      expect(
        assessmentSubmissionDeadline(assessment, started).toISOString(),
      ).toBe("2026-12-11T12:20:00.000Z");
      expect(
        assessmentSubmissionDeadline(
          { duration: 30, dueDate: "2027-12-11T12:20:00Z" },
          started,
        ).toISOString(),
      ).toBe("2026-12-11T12:31:00.000Z");
    });
  });

  test("uses countdown stages for assessments with a dueDate", () => {
    const deadline = at(24 * 60).toISOString();
    expect(kinds({ isPublished: true, dueDate: deadline }, 0)).toEqual([
      "deadline-day",
    ]);
    expect(kinds({ isPublished: true, dueDate: deadline }, 23 * 60)).toEqual([
      "deadline-hour",
    ]);
    expect(
      kinds({ isPublished: true, dueDate: deadline }, 24 * 60 - 10),
    ).toEqual(["deadline"]);
  });

  test("a short test is never 'closing' before it opens", () => {
    const short = { ...test60, endTime: at(20).toISOString() };
    expect(kinds(short, -10)).toEqual(["start"]);
    expect(kinds(short, 1)).toEqual(["live"]);
    expect(kinds(short, 10)).toEqual(["live", "deadline"]);
  });

  test("ignores drafts and handles Firestore timestamps and missing starts", () => {
    expect(kinds({ ...test60, isPublished: false }, 0)).toEqual([]);
    expect(kinds({ ...test60, scheduledStart: { toDate: () => start } }, 0)).toEqual(["live"]);
    expect(kinds({ isPublished: true, dueDate: at(40).toISOString() }, 0)).toEqual(["deadline"]);
  });
});

test("long-running assessments are described in days", () => {
  const { message } = assessmentReminderText({
    kind: "live",
    target: start,
    deadline: at(7 * 24 * 60),
    now: start,
    testTitle: "Quiz",
    courseLabel: "COS 301",
  });
  expect(message).toBe('"Quiz" for COS 301 is open now and closes in 7 days.');
});
