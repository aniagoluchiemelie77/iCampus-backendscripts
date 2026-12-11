const FIRESTORE_BATCH_LIMIT = 500;

/**
 * Removes student and lecturer memberships from courses when a school starts
 * a new academic session. Course records remain intact for historical reporting.
 */
export const resetCourseEnrollments = async ({
  courseCollection,
  schoolCode,
  actorUid,
  now = new Date(),
}) => {
  if (!courseCollection || !schoolCode) return 0;

  const snapshot = await courseCollection.where("schoolCode", "==", schoolCode).get();
  const docs = snapshot.docs.filter((doc) => {
    const data = doc.data();
    return (data.studentsEnrolled || []).length > 0 || (data.lecturerIds || []).length > 0;
  });

  for (let index = 0; index < docs.length; index += FIRESTORE_BATCH_LIMIT) {
    const batch = courseCollection.firestore.batch();
    docs.slice(index, index + FIRESTORE_BATCH_LIMIT).forEach((doc) => {
      batch.update(doc.ref, {
        studentsEnrolled: [],
        lecturerIds: [],
        membershipResetAt: now,
        membershipResetBy: actorUid,
        updatedAt: now,
      });
    });
    await batch.commit();
  }

  return docs.length;
};
