import { toDate } from "./lectureTime.js";

export const REMINDER_LEAD_MINUTES = 45;
export const REMINDER_LATE_MINUTES = 15;
export const REMINDER_DAY_MINUTES = 24 * 60;
export const REMINDER_HOUR_MINUTES = 60;
export const ASSESSMENT_START_GRACE_MINUTES = 15;

const MINUTE = 60000;

export const assessmentDeadline = (assessment) =>
  toDate(assessment.endTime) || toDate(assessment.dueDate);

export const assessmentSubmissionDeadline = (assessment, startedAt) => {
  const absoluteDeadline = assessmentDeadline(assessment);
  const started = toDate(startedAt);
  const durationMinutes = Number(assessment.duration) || 0;
  if (!started || durationMinutes <= 0) return absoluteDeadline;

  const durationDeadline = new Date(
    started.getTime() + durationMinutes * MINUTE + 60 * 1000,
  );
  return absoluteDeadline
    ? new Date(Math.min(durationDeadline.getTime(), absoluteDeadline.getTime()))
    : durationDeadline;
};

export const assessmentAccessState = (assessment, now = new Date()) => {
  if (assessment.isPublished !== true) return "unavailable";
  const start = toDate(assessment.scheduledStart);
  const deadline = assessmentDeadline(assessment);
  const nowMs = now.getTime();
  if (deadline && nowMs >= deadline.getTime()) return "closed";
  if (
    start &&
    nowMs < start.getTime()
  ) {
    return "not_started";
  }
  if (
    start &&
    nowMs >
      start.getTime() + ASSESSMENT_START_GRACE_MINUTES * MINUTE
  ) {
    return "late";
  }
  return "open";
};

/**
 * Reminders an assessment needs at `now`:
 *  - "start":    up to 45 minutes before it opens
 *  - "live":     it has just opened (up to 15 minutes late, to survive a restart)
 *  - "deadline-day": it closes within 24 hours
 *  - "deadline-hour": it closes within one hour
 *  - "deadline": it closes within 45 minutes
 *
 * Each countdown stage is sent once per assessment.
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
    const untilDeadline = deadline.getTime() - nowMs;
    const openFor = start ? deadline.getTime() - start.getTime() : Infinity;
    const deadlineLead = start
      ? Math.min(REMINDER_LEAD_MINUTES * MINUTE, openFor / 2)
      : REMINDER_LEAD_MINUTES * MINUTE;
    if (untilDeadline <= deadlineLead) {
      reminders.push({ kind: "deadline", target: deadline });
    } else if (
      untilDeadline <= REMINDER_HOUR_MINUTES * MINUTE &&
      openFor > REMINDER_HOUR_MINUTES * MINUTE
    ) {
      reminders.push({ kind: "deadline-hour", target: deadline });
    } else if (
      untilDeadline <= REMINDER_DAY_MINUTES * MINUTE &&
      openFor > REMINDER_HOUR_MINUTES * MINUTE
    ) {
      reminders.push({ kind: "deadline-day", target: deadline });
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
  if (kind === "deadline-day") {
    return {
      title: "Assessment coming up",
      message: `${subject} closes ${timeUntil(target - now)}.`,
    };
  }
  if (kind === "deadline-hour") {
    return {
      title: "Assessment due soon",
      message: `${subject} closes ${timeUntil(target - now)}. Submit before the deadline.`,
    };
  }
  return {
    title: "Assessment closing soon",
    message: `${subject} closes ${timeUntil(target - now)} and you haven't submitted yet.`,
  };
};
