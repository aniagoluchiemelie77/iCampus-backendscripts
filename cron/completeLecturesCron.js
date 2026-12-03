import cron from "node-cron";
import { Lectures } from "../tableDeclarations.js";
import { shouldCompleteLecture } from "../utils/lectureTime.js";

let running = false;

export const completeEndedLectures = async (now = new Date()) => {
  const snap = await Lectures.where("status", "==", "ongoing").get();
  const ended = snap.docs.filter((doc) => shouldCompleteLecture(doc.data(), now));
  const results = await Promise.allSettled(
    ended.map((doc) =>
      // Skipped if the lecture changed since it was read (e.g. rescheduled or
      // attendance reopened); the next run looks at it again.
      doc.ref.update(
        { status: "completed", updatedAt: now },
        { lastUpdateTime: doc.updateTime },
      ),
    ),
  );
  return results.filter((r) => r.status === "fulfilled").length;
};

/** Every minute, marks physical classes past their end time as completed. */
export const completeLecturesCron = () => {
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await completeEndedLectures();
    } catch (error) {
      console.error("Complete Lectures Cron Error:", error.message);
    } finally {
      running = false;
    }
  });
};
