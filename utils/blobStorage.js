import path from "path";
import { Bucket, uniquePath } from "@upstash/blob";

/**
 * Universal Upstash Blob storage service for ALL iCampus media:
 * images, documents (PDF, Office, text), and videos.
 *
 * Requires UPSTASH_BLOB_TOKEN in the backend environment and a public
 * Upstash Blob bucket so returned URLs can be loaded directly by clients.
 */
let cachedBucket = null;
let cachedPublicHost = null;

const LEGACY_MEDIA_HOSTS = new Set([
  "res.cloudinary.com",
  "firebasestorage.googleapis.com",
  "storage.googleapis.com",
]);

const UPSTASH_HOST_SUFFIXES = [
  ".upstash.io",
  ".upstash.com",
  ".r2.dev",
  ".r2.cloudflarestorage.com",
  ".blob.upstash.com",
];

export const getBlobBucket = () => {
  if (!process.env.UPSTASH_BLOB_TOKEN) {
    throw new Error("UPSTASH_BLOB_TOKEN is not configured on the server.");
  }
  if (!cachedBucket) {
    cachedBucket = Bucket.fromEnv();
  }
  return cachedBucket;
};

const rememberHostFromUrl = (url) => {
  try {
    const parsed = new URL(String(url));
    if (parsed.hostname) cachedPublicHost = parsed.hostname.toLowerCase();
  } catch {
    // ignore malformed URL
  }
};

export const sanitizeSegment = (segment, fallback = "item") => {
  const cleaned = String(segment || "")
    .replace(/\.\./g, "")
    .replace(/[^\w.-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || fallback;
};

export const sanitizeFolderPath = (folder = "uploads") => {
  const parts = String(folder || "uploads")
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => sanitizeSegment(part, "uploads"));
  return parts.length > 0 ? parts.join("/") : "uploads";
};

export const inferExtension = (originalName = "", contentType = "") => {
  const fromName = path.extname(String(originalName)).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  const map = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "video/x-m4v": ".m4v",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "application/zip": ".zip",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  };
  return map[String(contentType || "").toLowerCase()] || "";
};

export const buildStoragePath = (folder, originalName = "file", contentType = "") => {
  const cleanFolder = sanitizeFolderPath(folder);
  const rawBase = path.basename(String(originalName || "file"));
  const safeBase = sanitizeSegment(rawBase, "file");
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(safeBase);
  const fileName = hasExt ? safeBase : `${safeBase}${inferExtension(originalName, contentType)}`;
  return `${cleanFolder}/${fileName}`;
};

export const uploadBufferToBlob = async ({
  storagePath,
  folder = "uploads",
  originalName = "file",
  buffer,
  contentType = "application/octet-stream",
  unique = true,
  metadata,
  cacheControl,
}) => {
  if (!buffer || (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array))) {
    throw new Error("Upload buffer is required.");
  }
  const bucket = getBlobBucket();
  const basePath = storagePath
    ? storagePath
        .split("/")
        .map((p) => p.trim())
        .filter((p) => p && p !== "." && p !== "..")
        .join("/")
    : buildStoragePath(folder, originalName, contentType);
  const targetPath = unique ? uniquePath(basePath) : basePath;

  const options = {
    contentType: contentType || "application/octet-stream",
    ...(metadata ? { metadata } : {}),
    ...(cacheControl ? { cache: cacheControl } : {}),
  };

  const blob = await bucket.put(targetPath, buffer, options);
  if (!blob?.url) {
    throw new Error(
      "The Upstash Blob bucket must be public to serve uploaded media.",
    );
  }
  rememberHostFromUrl(blob.url);
  return {
    url: blob.url,
    path: blob.path || targetPath,
    size: blob.size ?? buffer.length,
    contentType: blob.contentType || options.contentType,
  };
};

export const blobExists = async (storagePath) => {
  const bucket = getBlobBucket();
  const exists = await bucket.exists(storagePath);
  if (!exists) return { exists: false, url: null };
  const url = await bucket.publicUrl(storagePath);
  if (url) rememberHostFromUrl(url);
  return { exists: !!url, url: url || null };
};

export const deleteFromBlob = async (storagePath) => {
  if (!storagePath || typeof storagePath !== "string") return false;
  const bucket = getBlobBucket();
  await bucket.del(storagePath);
  return true;
};

export const isTrustedMediaUrl = (value) => {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (LEGACY_MEDIA_HOSTS.has(host)) return true;
    if (host.endsWith(".storage.googleapis.com")) return true;
    if (cachedPublicHost && host === cachedPublicHost) return true;
    const envHost = process.env.UPSTASH_BLOB_PUBLIC_HOST?.trim().toLowerCase();
    if (envHost && host === envHost) return true;
    return UPSTASH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
};
