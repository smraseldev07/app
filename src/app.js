import express from "express";
import cors from "cors";
import "dotenv/config";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./config/auth.js";
import { getCollections } from "./config/db.js";
import { upload, handleImageUpload, UPLOAD_DIR } from "./middleware/upload.js";
import { requireAuth, requireRole, requireApprovedSeller } from "./middleware/authMiddleware.js";
import { fail } from "./utils/helpers.js";

import categoriesRouter, { ensureDefaultCategories } from "./modules/categories/categories.routes.js";
import listingsRouter from "./modules/listings/listings.routes.js";
import ordersRouter from "./modules/orders/orders.routes.js";
import paymentsRouter from "./modules/payments/payments.routes.js";
import reviewsRouter from "./modules/reviews/reviews.routes.js";
import sellerApplicationsRouter from "./modules/sellerApplications/sellerApplications.routes.js";
import wishlistRouter from "./modules/wishlist/wishlist.routes.js";
import notificationsRouter from "./modules/notifications/notifications.routes.js";
import dashboardRouter from "./modules/dashboard/dashboard.routes.js";
import aiRouter from "./modules/aiAssistant/aiAssistant.routes.js";
import usersRouter from "./modules/users/users.routes.js";

const app = express();
const port = process.env.PORT || 8000;

function allowedOrigins() {
  const set = new Set([
    "http://localhost:3000",
    "https://web-phi-bice-5a53qyn7ig.vercel.app",
  ]);
  (process.env.CLIENT_URL || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean)
    .forEach((o) => set.add(o));
  return set;
}
const ORIGINS = allowedOrigins();

// Deployed frontends: exact origins from CLIENT_URL (above) plus any Vercel
// deployment domain — preview/production URLs change per deploy, and a
// missing entry makes token/session requests from the browser fail with
// "Unauthorized. Please log in again." far from the real cause.
// Set CLIENT_URL to your production frontend URL for a strict allow-list.
const VERCEL_ORIGIN = /^https:\/\/[a-z0-9][a-z0-9-]*\.vercel\.app$/i;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const normalized = origin.replace(/\/$/, "");
  return ORIGINS.has(normalized) || VERCEL_ORIGIN.test(normalized);
}

// CORS + Better Auth mounted BEFORE express.json (preserved working order).
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) callback(null, true);
      else callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use("/api/auth", toNodeHandler(auth));
app.use(express.json());
app.use("/uploads", express.static(UPLOAD_DIR));

// ---- Health ---------------------------------------------------------------
app.get("/health", async (req, res) => {
  let dbStatus = "unknown";
  try {
    const cols = await getCollections();
    await cols.db.command({ ping: 1 });
    dbStatus = "connected";
  } catch {
    dbStatus = "disconnected";
  }
  res.json({ success: true, ok: dbStatus === "connected", service: "BechaBuy API", db: dbStatus, timestamp: new Date().toISOString() });
});
app.get("/api/health", (req, res) => res.redirect(307, "/health"));
app.get("/", (req, res) => res.json({ success: true, service: "BechaBuy API", message: "Community Buy & Sell Marketplace API. See /health." }));

// ---- Uploads ----------------------------------------------------------------
app.post("/api/upload/profile-image", upload.single("image"), handleImageUpload);
app.post("/api/upload/document", requireAuth, upload.single("image"), handleImageUpload);
app.post("/api/upload/listing-image", requireAuth, requireRole("seller", "admin"), upload.single("image"), handleImageUpload);
// Back-compat aliases
app.post("/api/upload/product-image", requireAuth, requireApprovedSeller, upload.single("image"), handleImageUpload);

// ---- Feature routers ----------------------------------------------------------
app.use("/api/users", usersRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/listings", listingsRouter);
app.use("/api/products", listingsRouter); // back-compat alias
app.use("/api/orders", ordersRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/stripe", paymentsRouter); // /verify-payment & /create-checkout-session aliases
app.use("/api/reviews", reviewsRouter);
app.use("/api/seller-applications", sellerApplicationsRouter);
app.use("/api/wishlist", wishlistRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/ai", aiRouter);
app.use("/api/assistant", aiRouter);

// Legacy /api/me convenience (users router exposes these via /api/users/me)
app.get("/api/me", requireAuth, (req, res) => res.json({ success: true, ...req.currentUser, user: req.currentUser }));
app.patch("/api/me/profile", (req, res, next) => {
  // delegate to users router handler by rewriting path
  req.url = "/me/profile";
  usersRouter(req, res, next);
});

// ---- Newsletter + contact (stored in MongoDB) -----------------------------------
app.post("/api/newsletter", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "A valid email is required.");
  const cols = await getCollections();
  if (!cols.db.collection) return fail(res, 500, "Database unavailable.");
  const col = cols.db.collection("newsletterSubscribers");
  await col.updateOne({ email }, { $set: { email, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  res.json({ success: true, message: "Subscribed to the BechaBuy newsletter." });
});

app.post("/api/contact", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !message) {
    return fail(res, 400, "Name, a valid email and a message are required.");
  }
  const cols = await getCollections();
  await cols.db.collection("contactMessages").insertOne({ name, email, message, createdAt: new Date() });
  res.status(201).json({ success: true, message: "Message received. We usually reply within one business day." });
});

// ---- 404 + centralized error handling -----------------------------------------
app.use((req, res) => fail(res, 404, "Route not found."));

app.use((err, req, res, next) => {
  if (err?.code === "LIMIT_FILE_SIZE") return fail(res, 400, "Image is too large (max 5 MB).");
  if (err instanceof SyntaxError) return fail(res, 400, "Invalid JSON body.");
  if (err?.message === "Not allowed by CORS") return fail(res, 403, "Not allowed by CORS.");
  console.error("Server error:", err?.message || err);
  return fail(res, 500, "Something went wrong on the server.");
});

// ---- Indexes + category seed (idempotent) --------------------------------------
export async function initDb() {
  try {
    const cols = await getCollections();
    await Promise.allSettled([
      cols.payments.createIndex({ stripeCheckoutSessionId: 1 }, { unique: true, sparse: true }),
      cols.payments.createIndex({ orderId: 1, createdAt: -1 }),
      cols.payments.createIndex({ buyerId: 1, createdAt: -1 }),
      cols.listings.createIndex({ sellerId: 1, status: 1, createdAt: -1 }),
      cols.listings.createIndex({ status: 1, categoryId: 1, createdAt: -1 }),
      cols.listings.createIndex({ status: 1, isFeatured: -1, createdAt: -1 }),
      cols.listings.createIndex({ title: "text", description: "text" }),
      cols.orders.createIndex({ buyerId: 1, createdAt: -1 }),
      cols.orders.createIndex({ sellerId: 1, createdAt: -1 }),
      cols.orders.createIndex({ status: 1, createdAt: -1 }),
      cols.reviews.createIndex({ orderId: 1 }, { unique: true }),
      cols.reviews.createIndex({ sellerId: 1, createdAt: -1 }),
      cols.sellerApplications.createIndex({ userId: 1, status: 1 }),
      cols.notifications.createIndex({ userId: 1, createdAt: -1 }),
      cols.categories.createIndex({ name: 1 }, { unique: true }),
    ]);
    await ensureDefaultCategories();
  } catch (e) {
    console.error("DB init error:", e?.message);
  }
}

initDb();

export { port };
export default app;
