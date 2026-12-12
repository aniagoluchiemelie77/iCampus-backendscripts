import jwt from "jsonwebtoken";
import admin from "firebase-admin";
import { Admin } from "../tableDeclarations.js";
import crypto from "crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import multer from "multer";
import path from "path";
import { db } from "../config/firebaseAdmin.js";
const IDEMPOTENCY_COLLECTION = "idempotency_keys";

// Uploads go straight to Gemini, so keep them in memory: the old disk storage
// left `file.buffer` undefined and wrote into an "uploads/" folder that does
// not exist (ENOENT). Only PDFs and images are accepted (what Gemini reads).
const ALLOWED_UPLOAD_TYPES = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif))$/i;
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 15, files: 5 },
  fileFilter: (req, file, cb) => {
    const isPdfByName = path.extname(file.originalname || "").toLowerCase() === ".pdf";
    if (ALLOWED_UPLOAD_TYPES.test(file.mimetype) || isPdfByName) {
      return cb(null, true);
    }
    const error = new Error("Only PDF or image files (JPG, PNG, WEBP, HEIC) are supported.");
    error.status = 415;
    return cb(error);
  },
});

export const verifyAdmin = async (req, res, next) => {
  try {
    if (!req.user || !req.user.uid) {
      return res.status(401).json({ error: "Authentication required" });
    }
    const querySnapshot = await Admin.where("uid", "==", req.user.uid)
      .limit(1)
      .get();

    if (querySnapshot.empty) {
      return res.status(403).json({
        error: "Access denied. Administrative privileges required.",
      });
    }

    const adminDoc = querySnapshot.docs[0];
    req.admin = {
      id: adminDoc.id,
      ...adminDoc.data(),
    };

    return next();
  } catch (err) {
    console.error("Admin verification error:", err);
    return res.status(500).json({ error: "Server error during authorization" });
  }
};
export const idempotencyMiddleware = async (req, res, next) => {
  const idempotencyKey =
    req.headers["idempotency-key"] || req.headers["x-idempotency-key"];

  if (!idempotencyKey) {
    return next();
  }

  const keyDocRef = db.collection(IDEMPOTENCY_COLLECTION).doc(idempotencyKey);

  try {
    const doc = await keyDocRef.get();

    if (doc.exists) {
      const data = doc.data();
      if (data.status === "PROCESSING") {
        const expiresAt = data.expiresAt?.toDate?.();
        if (!expiresAt || expiresAt.getTime() > Date.now()) {
          return res.status(409).json({
            error: "Request already processing, please wait.",
          });
        }
        await keyDocRef.delete();
      } else if (data.status === "COMPLETED") {
        const expiresAt = data.expiresAt?.toDate?.();
        if (expiresAt && expiresAt.getTime() <= Date.now()) {
          await keyDocRef.delete();
        } else {
          return res.status(data.statusCode).json(data.responseBody);
        }
      }
    }

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await keyDocRef.set({
      status: "PROCESSING",
      createdAt: new Date(),
      expiresAt: expiresAt,
    });

    const originalJson = res.json.bind(res);

    res.json = async (body) => {
      const statusCode = res.statusCode;
      setImmediate(async () => {
        try {
          // A server crash is not a final answer: replaying a cached 500 would
          // make every retry with the same key fail for 10 minutes.
          if (statusCode >= 500) {
            await keyDocRef.delete();
            return;
          }
          await keyDocRef.set({
            status: "COMPLETED",
            statusCode: statusCode,
            responseBody: body,
            completedAt: new Date(),
            expiresAt: expiresAt,
          });
        } catch (cacheError) {
          console.error("[Idempotency] Failed to cache response:", cacheError);
        }
      });
      return originalJson(body);
    };

    return next();
  } catch (error) {
    console.error("[Idempotency Middleware Error]:", error);
    return next();
  }
};
export const protect = async (req, res, next) => {
  let token;
  if (req.headers.authorization?.startsWith("Bearer ")) {
    token = req.headers.authorization.split(" ")[1];
  } else if (req.query?.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ message: "Not authorized: Token missing" });
  }

  try {
    const user = await resolveAuthUser(token);
    if (!user) {
      return res.status(401).json({ message: "User not found in records" });
    }
    req.user = user;
    return next();
  } catch (error) {
    console.error("Auth Error:", error.message);
    return res.status(401).json({ message: "Token invalid or expired" });
  }
};

/**
 * Verifies an access token (Firebase ID token or our own JWT) and loads the
 * matching user or admin record. Throws on a bad/expired token; returns null
 * when the token is valid but the account no longer exists. Shared by the
 * HTTP `protect` middleware and the Socket.IO handshake.
 */
export const resolveAuthUser = async (token) => {
  let decoded;
  let uid;
  let tableType = "users";

  if (token.length > 500) {
    decoded = await admin.auth().verifyIdToken(token);
    uid = decoded.uid;
  } else {
    // Pin the algorithm so a token can't pick a weaker one.
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    uid = decoded.id || decoded.uid;
    tableType = decoded.role || "users";
  }
  if (!uid) return null;

  const collectionName = tableType === "admin" ? "admins" : "users";
  const querySnapshot = await db
    .collection(collectionName)
    .where("uid", "==", uid)
    .limit(1)
    .get();
  if (querySnapshot.empty) return null;

  const userDoc = querySnapshot.docs[0];
  const userData = userDoc.data();
  return {
    id: userData.uid || uid,
    uid: userData.uid || uid,
    docId: userDoc.id,
    role: tableType,
    ...userData,
  };
};
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    error:
      "Too many security-related attempts. Please try again in 15 minutes.",
  },
  validate: { xForwardedForHeader: false },
});

export const guestStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => {
    const token = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (token.length >= 32 && token.length <= 2048) {
      return crypto.createHash("sha256").update(token).digest("hex");
    }
    return ipKeyGenerator(req.ip);
  },
  message: {
    success: false,
    message: "Too many guest status checks. Please wait before trying again.",
  },
  validate: { xForwardedForHeader: false },
});

export const guestSessionIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25000,
  message: {
    success: false,
    message: "Too many guest meeting requests. Please wait before trying again.",
  },
  validate: { xForwardedForHeader: false },
});