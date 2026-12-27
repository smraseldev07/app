import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { fail } from "../utils/helpers.js";

// Preserved from the existing project: ImgBB primary, local /uploads fallback.
const AUTH_BASE_URL = (process.env.BETTER_AUTH_URL || "http://localhost:8000").replace(/\/$/, "");

// In deployment BETTER_AUTH_URL may still say localhost — prefer the actual
// request origin for locally-stored upload URLs so images don't point at
// http://localhost:8000 from the deployed site.
function publicBaseUrl(req) {
  const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host;
  const envIsLocal = /^https?:\/\/localhost(:\d+)?$/i.test(AUTH_BASE_URL);
  if (host && envIsLocal && !/^localhost(:\d+)?$/i.test(String(host))) {
    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    return `${proto}://${String(host).split(",")[0].trim()}`;
  }
  return AUTH_BASE_URL;
}

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const UPLOAD_DIR =
  process.env.UPLOAD_DIR ||
  (process.env.VERCEL
    ? "/tmp/bechabuy-uploads"
    : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "uploads"));
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (err) {
  console.error("Could not create upload directory:", err?.message);
}

export function mountUploads(app) {
  const expressStatic = (p) => {
    // lazy import avoidance: express is passed via app.use in app.js instead
    return p;
  };
  return { UPLOAD_DIR, expressStatic };
}

function saveImageLocally(file, req) {
  const ext = MIME_TO_EXT[file.mimetype] || ".png";
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), file.buffer);
  const url = `${publicBaseUrl(req)}/uploads/${filename}`;
  return { url, displayUrl: url };
}

export async function handleImageUpload(req, res) {
  if (!req.file) return fail(res, 400, "Please choose an image file.");
  if (!IMAGE_MIME_TYPES.includes(req.file.mimetype)) {
    return fail(res, 400, "Only JPG, PNG, WebP or GIF images are allowed.");
  }
  const apiKey = process.env.IMGBB_API_KEY;
  if (apiKey) {
    try {
      const form = new FormData();
      form.append(
        "image",
        new Blob([req.file.buffer], { type: req.file.mimetype }),
        req.file.originalname || "image"
      );
      form.append("name", req.file.originalname?.replace(/\.[^.]+$/, "") || "image");
      const upstream = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
        method: "POST",
        body: form,
      });
      const data = await upstream.json().catch(() => null);
      if (upstream.ok && data?.success && data?.data?.url) {
        return res.json({ success: true, url: data.data.url, displayUrl: data.data.display_url || data.data.url, hostedBy: "imgbb" });
      }
      console.warn(`ImgBB upload failed (${data?.error?.message || upstream.status}); falling back to local storage.`);
    } catch (err) {
      console.warn(`ImgBB upload error (${err?.message}); falling back to local storage.`);
    }
  }
  try {
    const saved = saveImageLocally(req.file, req);
    return res.json({ success: true, ...saved, hostedBy: "local" });
  } catch (err) {
    console.error("Local image save error:", err?.message);
    return fail(res, 502, "Image upload failed. Please try again.");
  }
}

export { UPLOAD_DIR };
