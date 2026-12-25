import bcrypt from "bcrypt";
import {db} from './config/firebaseAdmin.js';
import { User } from "./tableDeclarations.js";

async function seedAdmins() {
  const rawUserData = [
    {
      headline: "CODM Gamer | Q/A Engineer | Student",
      uid: "test-student-001",
      bio: "300 level student interested in game development and quality assurance.",
      subaccountId: null,
      tier: "free",
      usertype: "student",
      profilePic: [
        "https://res.cloudinary.com/dbdw3zftx/image/upload/v1749840164/uploads/muns.jpg",
      ],
      schoolCode: "FUPRE001",
      username: "chidi_dev",
      firstname: "Chidi",
      lastname: "Okafor",
      schoolName: "Federal University of Petroleum Resources, Effurun",
      email: "chidi.okafor@example.com",
      coursesEnrolled: [
        "CRSE-PROD0414-260828",
        "CRSE-RESE0320-261003",
        "CRSE-ENGI0321-261005",
        "CRSE-FLUI0215-261009",
      ],
      password: "Test@1234",
      providerId: "password",
      department: "Petroleum Engineering",
      createdAt: new Date("2026-12-23T22:30:00Z"),
      country: "Nigeria",
      currencyCode: "NGN",
      current_level: "300",
      matricNumber: "COET/9496/2021",
      isVerified: true,
      verificationToken: null,
      isStillInSchool: true,
      twoFactorEnabled: true,
      suspiciousActivity: [],
      skills: ["JavaScript", "React"],
      recoveryEmails: [
        { email: "chidi.backup@example.com", isVerified: false },
      ],
      personaInquiryId: null,
      sessions: [],
    },
  ];

  try {
    const batch = db.batch();

    for (const user of rawUserData) {
      // Hash the password securely
      const hashedPassword = await bcrypt.hash(user.password, 10);

      // Use the user's 'uid' as the document ID in Firestore
      const docRef = User.doc(user.uid);

      batch.set(docRef, {
        ...user,
        password: hashedPassword,
      });
    }

    // Commit the batch operation to Firestore
    await batch.commit();
    console.log("Success! Seeded all 4 user documents into Firestore.");
  } catch (error) {
    console.error("Failed to seed user collection:", error);
  }
}
seedAdmins();