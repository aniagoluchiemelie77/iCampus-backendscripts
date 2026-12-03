import { toDate } from "./lectureTime.js";

export const REMINDER_LEAD_MINUTES = 45;
export const REMINDER_LATE_MINUTES = 15;

const MINUTE = 60000;

export const assessmentDeadline = (assessment) =>
  toDate(assessment.endTime) || toDate(assessment.dueDate);

/**
 * Reminders an assessment needs at `now`:
 *  - "start":    up to 45 minutes before it opens
 *  - "live":     it has just opened (up to 15 minutes late, to survive a restart)
 *  - "deadline": it is open and closes soon
 *
 * The deadline lead shrinks for short tests (half the time they are open), so
 * a 30-minute test isn't announced as "closing" the moment it opens.
 */
export const dueAssessmentReminders = (assessment, now) => {
  if (assessment.isPublished !== true) return [];
  const start = toDate(assessment.scheduledStart);
  const deadline = assessmentDeadline(assessment);
  const nowMs = now.getTime();
  if (deadline && deadline.getTime() <= nowMs) return [];

  const reminders = [];
  if (start) {
    const untilStart = start.getTime() - nowMs;
    if (untilStart > 0 && untilStart <= REMINDER_LEAD_MINUTES * MINUTE) {
      reminders.push({ kind: "start", target: start });
    }
    if (untilStart <= 0 && untilStart >= -REMINDER_LATE_MINUTES * MINUTE) {
      reminders.push({ kind: "live", target: start });
    }
  }
  if (deadline && (!start || start.getTime() <= nowMs)) {
    const openFor = start ? deadline.getTime() - start.getTime() : Infinity;
    const lead = Math.min(REMINDER_LEAD_MINUTES * MINUTE, openFor / 2);
    if (deadline.getTime() - nowMs <= lead) {
      reminders.push({ kind: "deadline", target: deadline });
    }
  }
  return reminders;
};

const timeUntil = (ms) => {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const [count, unit] =
    minutes < 90
      ? [minutes, "minute"]
      : minutes < 36 * 60
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / (24 * 60)), "day"];
  return `in ${count} ${unit}${count === 1 ? "" : "s"}`;
};

export const assessmentReminderText = ({ kind, target, deadline, now, testTitle, courseLabel }) => {
  const subject = `"${testTitle}" for ${courseLabel}`;
  if (kind === "start") {
    return {
      title: "Assessment starting soon",
      message: `${subject} starts ${timeUntil(target - now)}.`,
    };
  }
  if (kind === "live") {
    return {
      title: "Assessment in progress",
      message: deadline
        ? `${subject} is open now and closes ${timeUntil(deadline - now)}.`
        : `${subject} is open now.`,
    };
  }
  return {
    title: "Assessment closing soon",
    message: `${subject} closes ${timeUntil(target - now)} and you haven't submitted yet.`,
  };
};
