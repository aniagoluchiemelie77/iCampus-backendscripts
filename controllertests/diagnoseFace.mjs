// Usage:
//   GEMINI_API_KEY=xxx node diagnoseFace.mjs <selfie.jpg|.png> <reference-url-or-path> [model1,model2]
// Finds out WHICH request field / model / image Gemini rejects with
// 400 INVALID_ARGUMENT. Run it with a selfie that fails in production.
import fs from "fs";
import axios from "axios";
import { GoogleGenAI } from "@google/genai";

const [selfiePath, refSrc, modelArg] = process.argv.slice(2);
if (!selfiePath || !refSrc) {
  console.error("node diagnoseFace.mjs <selfie> <reference-url-or-path> [models]");
  process.exit(1);
}
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const models = (modelArg || "gemini-2.5-flash-lite,gemini-2.5-flash").split(",");

const sniff = (b) => {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (/^ftyp(heic|heix|hevc|mif1|msf1)/.test(b.subarray(4, 12).toString())) return "image/heic";
  return null;
};

const selfie = fs.readFileSync(selfiePath);
let ref, refHeaderType = "(file)";
if (/^https?:/.test(refSrc)) {
  const r = await axios.get(refSrc, { responseType: "arraybuffer" });
  ref = Buffer.from(r.data);
  refHeaderType = r.headers["content-type"];
} else ref = fs.readFileSync(refSrc);

console.log("selfie:", selfie.length, "bytes, sniffed:", sniff(selfie));
console.log("reference:", ref.length, "bytes, header:", refHeaderType, "sniffed:", sniff(ref));
console.log("(production hardcodes the selfie as image/jpeg and trusts the reference header)\n");

const prompt = "Do these two photos show the same person? Reply briefly.";
const part = (buf, mimeType) => ({ inlineData: { data: buf.toString("base64"), mimeType } });
const schema = {
  type: "object",
  properties: { verified: { type: "boolean" }, reason: { type: "string" } },
  required: ["verified", "reason"],
};

const variants = {
  "text only (key/model sanity)": { contents: [prompt], config: {} },
  "images, no config": { images: true, config: {} },
  "+ json mime": { images: true, config: { responseMimeType: "application/json" } },
  "+ json mime + responseJsonSchema": { images: true, config: { responseMimeType: "application/json", responseJsonSchema: schema } },
  "+ mediaResolution": { images: true, config: { mediaResolution: "MEDIA_RESOLUTION_MEDIUM" } },
  "+ thinkingBudget 0": { images: true, config: { thinkingConfig: { thinkingBudget: 0 } } },
  "images, selfie mime sniffed, no config": { images: true, sniffed: true, config: {} },
  "FULL production config": {
    images: true,
    config: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      mediaResolution: "MEDIA_RESOLUTION_MEDIUM",
      temperature: 0.1,
      maxOutputTokens: 200,
      thinkingConfig: { thinkingBudget: 0 },
    },
  },
};

for (const model of models) {
  console.log(`=== ${model}`);
  for (const [name, v] of Object.entries(variants)) {
    const contents = v.contents || [
      prompt,
      part(selfie, v.sniffed ? sniff(selfie) || "image/jpeg" : "image/jpeg"),
      part(ref, sniff(ref) || "image/jpeg"),
    ];
    const t = Date.now();
    try {
      await ai.models.generateContent({ model, contents, config: v.config });
      console.log(`  OK    ${name} (${Date.now() - t}ms)`);
    } catch (e) {
      console.log(`  FAIL  ${name} (${Date.now() - t}ms) -> ${e.status} ${String(e.message).slice(0, 160)}`);
    }
  }
}
