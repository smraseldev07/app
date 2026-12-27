import { ObjectId } from "mongodb";

export const ROLES = ["user", "seller", "admin"];
export const CONDITIONS = ["new", "like-new", "used", "refurbished"];
export const LISTING_STATUSES = ["pending", "approved", "rejected", "sold", "active"];
export const ORDER_STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"];
export const PAYMENT_STATUSES = ["unpaid", "paid", "failed", "refunded"];

export function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

export function ok(res, data, status = 200) {
  return res.status(status).json({ success: true, ...(data && typeof data === "object" ? data : { data }) });
}

export function escapeRegex(s) {
  return String(s ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parsePaging(req, defaultLimit = 12) {
  const page = Math.max(1, parseInt(req.query.page ?? "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit ?? String(defaultLimit), 10) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

export function pagingMeta(total, page, limit) {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit || 1)) };
}

export function normalizeRole(u) {
  if (!u) return "user";
  if (u.role === "vendor") return "seller"; // legacy PizzaHub role
  return ROLES.includes(u.role) ? u.role : "user";
}

export function serializeUser(u) {
  if (!u) return null;
  const role = normalizeRole(u);
  let sellerStatus = u.sellerStatus ?? null;
  if (role === "seller" && !sellerStatus) {
    // Legacy premium vendors were paying sellers -> treat as approved.
    sellerStatus = u.premium ? "approved" : "pending";
  }
  if (role === "user") sellerStatus = sellerStatus && sellerStatus !== "none" ? sellerStatus : null;
  return {
    id: String(u._id),
    name: u.name ?? "",
    email: u.email ?? "",
    image: u.image ?? null,
    profileImage: u.image ?? null,
    emailVerified: Boolean(u.emailVerified),
    role,
    sellerStatus,
    phone: u.phone ?? "",
    address: u.address ?? "",
    businessName: u.businessName ?? "",
    businessDescription: u.businessDescription ?? "",
    isBanned: u.isBanned === true,
    wishlist: Array.isArray(u.wishlist) ? u.wishlist.map(String) : [],
    createdAt: u.createdAt ?? null,
    updatedAt: u.updatedAt ?? null,
  };
}

export function toClientDoc(doc) {
  if (!doc) return doc;
  return { ...doc, id: String(doc._id), _id: String(doc._id) };
}

export async function findUserById(users, id) {
  if (!id) return null;
  const tries = [];
  if (ObjectId.isValid(String(id))) tries.push({ _id: new ObjectId(String(id)) });
  tries.push({ _id: String(id) }, { id: String(id) });
  for (const q of tries) {
    const doc = await users.findOne(q);
    if (doc) return doc;
  }
  return null;
}

export async function findById(col, id) {
  if (!id) return null;
  const tries = [];
  if (ObjectId.isValid(String(id))) tries.push({ _id: new ObjectId(String(id)) });
  tries.push({ _id: String(id) });
  for (const q of tries) {
    const doc = await col.findOne(q);
    if (doc) return doc;
  }
  return null;
}

export function oid(id) {
  return ObjectId.isValid(String(id)) ? new ObjectId(String(id)) : null;
}

export async function createNotification(collections, { userId, type, title, message, link }) {
  if (!userId) return;
  try {
    await collections.notifications.insertOne({
      userId: String(userId),
      type: type || "info",
      title: title || "Notification",
      message: message || "",
      link: link || null,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (e) {
    console.warn("notification failed:", e?.message);
  }
}

export function serializeListing(doc, categoryNameById) {
  if (!doc) return doc;
  const out = toClientDoc(doc);
  out.images = Array.isArray(doc.images) && doc.images.length ? doc.images : doc.image ? [doc.image] : [];
  out.image = out.images[0] || doc.image || null;
  out.categoryName =
    doc.categoryName ||
    (categoryNameById && doc.categoryId ? categoryNameById.get(String(doc.categoryId)) : null) ||
    doc.category ||
    "General";
  out.categoryId = doc.categoryId ? String(doc.categoryId) : doc.categoryId || null;
  out.sellerId = doc.sellerId ? String(doc.sellerId) : doc.vendorId ? String(doc.vendorId) : null;
  out.title = doc.title || doc.name || "";
  out.views = doc.views || 0;
  out.isFeatured = doc.isFeatured === true;
  return out;
}

export function serializeOrder(doc) {
  if (!doc) return doc;
  const out = toClientDoc(doc);
  out.buyerId = doc.buyerId || doc.customerId || null;
  out.sellerId = doc.sellerId || doc.vendorId || null;
  out.listingId = doc.listingId || doc.productId || null;
  out.listingTitle = doc.listingTitle || doc.productName || "Listing";
  out.listingImage = doc.listingImage || doc.productImage || null;
  out.amount = doc.amount ?? doc.totalAmount ?? 0;
  out.paymentStatus = doc.paymentStatus || "unpaid";
  out.buyerName = doc.buyerName || doc.customerName || "";
  out.buyerEmail = doc.buyerEmail || doc.customerEmail || "";
  out.sellerName = doc.sellerName || doc.vendorName || "";
  // Back-compat aliases used by older frontend snippets
  out.productName = out.listingTitle;
  out.productImage = out.listingImage;
  out.totalAmount = out.amount;
  return out;
}

export function parsePrice(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// Simple in-memory rate limiter for sensitive endpoints (AI chat, checkout).
export function rateLimit({ windowMs = 60000, max = 30, keyPrefix = "rl" } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = `${keyPrefix}:${req.currentUserId || req.ip || "anon"}`;
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    arr.push(now);
    hits.set(key, arr);
    if (arr.length > max) return fail(res, 429, "Too many requests. Please wait a moment and try again.");
    next();
  };
}
