import { currentLectureStatus, isLectureOngoing, shouldCompleteLecture } from "../utils/lectureTime.js";

const lecture = {
  status: "ongoing",
  date: "2026-12-03",
  startAt: new Date("2026-12-03T09:00:00Z"),
  endAt: new Date("2026-12-03T10:00:00Z"),
};
const during = new Date("2026-12-03T09:30:00Z");
const after = new Date("2026-12-03T10:00:00Z");
const before = new Date("2026-12-03T08:59:00Z");

test("a class is ongoing only between its start and end", () => {
  expect(isLectureOngoing(lecture, during)).toBe(true);
  expect(isLectureOngoing(lecture, before)).toBe(false);
  expect(isLectureOngoing(lecture, after)).toBe(false);
  expect(isLectureOngoing(lecture, new Date("2026-12-04T09:30:00Z"))).toBe(false);
});

test("cancelled, finished, rescheduled or unstarted classes are not ongoing", () => {
  for (const status of ["cancelled", "completed", "postponed", "scheduled"]) {
    expect(isLectureOngoing({ ...lecture, status, isLive: true }, during)).toBe(false);
  }
});

test("wall-clock times are read in the school's time zone", () => {
  const legacy = { status: "ongoing", date: "2026-12-03", startTime: "10:00", endTime: "11:00" };
  expect(isLectureOngoing(legacy, during)).toBe(true);
  expect(isLectureOngoing(legacy, after)).toBe(false);
});

test("an out-of-date ongoing status is corrected", () => {
  expect(currentLectureStatus(lecture, during)).toBe("ongoing");
  expect(currentLectureStatus(lecture, after)).toBe("completed");
  expect(currentLectureStatus(lecture, before)).toBe("scheduled");
  expect(currentLectureStatus({ ...lecture, status: "cancelled" }, after)).toBe("cancelled");
});

test("a started physical class is completed once its end time passes", () => {
  const physical = { ...lecture, lectureType: "Physical" };
  expect(shouldCompleteLecture(physical, during)).toBe(false);
  expect(shouldCompleteLecture(physical, after)).toBe(true);
  expect(shouldCompleteLecture({ ...physical, lectureType: "Online" }, after)).toBe(false);
  expect(shouldCompleteLecture({ ...physical, status: "scheduled" }, after)).toBe(false);
  const open = { ...physical, attendanceOpen: true };
  expect(shouldCompleteLecture(open, after)).toBe(false);
  expect(shouldCompleteLecture(open, new Date("2026-12-04T09:00:00Z"))).toBe(true);
});
