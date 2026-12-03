import {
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
