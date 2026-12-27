import fs from "fs";
import path from "path";
import { uploadBufferToBlob, inferExtension } from "./blobStorage.js";

/**
 * Universal lesson/media uploader backed by Upstash Blob.
 * Accepts a local file path (string) or raw Buffer.
 */
export const pushToCloudStorage = async (
  localPathOrBuffer,
  creatorUid,
  originalName = "media.mp4",
  contentType = "video/mp4",
) => {
  const buffer = Buffer.isBuffer(localPathOrBuffer)
    ? localPathOrBuffer
    : fs.readFileSync(localPathOrBuffer);
  const fileExtension = path.extname(originalName) || inferExtension(originalName, contentType) || ".mp4";
  const uniqueId = `media_${Date.now()}${fileExtension}`;
  const uploaded = await uploadBufferToBlob({
    storagePath: `courses/lessons/${creatorUid}/${uniqueId}`,
    buffer,
    contentType,
    unique: false,
  });
  return uploaded.url;
};
