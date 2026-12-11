import { describe, expect, test } from "@jest/globals";
import { resetCourseEnrollments } from "../utils/courseEnrollmentRollover.js";

const makeCollection = (docs) => {
  const commits = [];
  const whereCalls = [];
  const firestore = {
    batch: () => {
      const updates = [];
      return {
        update: (ref, value) => updates.push({ ref, value }),
        commit: async () => commits.push(updates),
      };
    },
  };

  return {
    collection: {
      firestore,
      where: (field, operator, value) => {
        whereCalls.push({ field, operator, value });
        return { get: async () => ({ docs }) };
      },
    },
    commits,
    whereCalls,
  };
};

describe("resetCourseEnrollments", () => {
  test("clears only courses with student or lecturer memberships in the requested school", async () => {
    const now = new Date("2026-09-01T00:00:00.000Z");
    const enrolledRef = { id: "enrolled" };
    const lecturedRef = { id: "lectured" };
    const emptyRef = { id: "empty" };
    const { collection, commits, whereCalls } = makeCollection([
      { ref: enrolledRef, data: () => ({ studentsEnrolled: ["student-1", "student-2"] }) },
      { ref: lecturedRef, data: () => ({ lecturerIds: ["lecturer-1"] }) },
      { ref: emptyRef, data: () => ({ studentsEnrolled: [] }) },
    ]);

    const resetCount = await resetCourseEnrollments({
      courseCollection: collection,
      schoolCode: "SCHOOL-1",
      actorUid: "admin-1",
      now,
    });

    expect(resetCount).toBe(2);
    expect(whereCalls).toEqual([{ field: "schoolCode", operator: "==", value: "SCHOOL-1" }]);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toEqual([
      {
        ref: enrolledRef,
        value: {
          studentsEnrolled: [],
          lecturerIds: [],
          membershipResetAt: now,
          membershipResetBy: "admin-1",
          updatedAt: now,
        },
      },
      {
        ref: lecturedRef,
        value: {
          studentsEnrolled: [],
          lecturerIds: [],
          membershipResetAt: now,
          membershipResetBy: "admin-1",
          updatedAt: now,
        },
      },
    ]);
  });

  test("commits large course sets in Firestore-sized batches", async () => {
    const docs = Array.from({ length: 501 }, (_, index) => ({
      ref: { id: String(index) },
      data: () => ({ studentsEnrolled: ["student"] }),
    }));
    const { collection, commits } = makeCollection(docs);

    const resetCount = await resetCourseEnrollments({
      courseCollection: collection,
      schoolCode: "SCHOOL-1",
      actorUid: "admin-1",
    });

    expect(resetCount).toBe(501);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toHaveLength(500);
    expect(commits[1]).toHaveLength(1);
  });
});
