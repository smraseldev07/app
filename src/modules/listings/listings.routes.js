import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin, requireApprovedSeller, requireSeller, optionalAuth } from "../../middleware/authMiddleware.js";
import {
  fail, parsePaging, pagingMeta, escapeRegex, findById, serializeListing,
  CONDITIONS, LISTING_STATUSES, createNotification, toClientDoc,
} from "../../utils/helpers.js";

const router = express.Router();

const PUBLIC_STATUSES = ["approved", "active"];

async function categoryMap(categories) {
  const docs = await categories.find({}).toArray();
  return new Map(docs.map((c) => [String(c._id), c.name]));
}

function validateListing(body, { partial = false } = {}) {
  const data = {};
  if (!partial || "title" in body) {
    const title = body.title ?? body.name;
    if (typeof title !== "string" || !title.trim()) return { error: "Title is required." };
    data.title = title.trim();
  }
  if (!partial || "description" in body) {
    if (typeof body.description !== "string" || !body.description.trim()) return { error: "Description is required." };
    data.description = body.description.trim();
  }
  if (!partial || "price" in body) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) return { error: "Price must be a number greater than 0." };
    data.price = Math.round(price * 100) / 100;
  }
  if (!partial || "categoryId" in body || "category" in body) {
    const cid = body.categoryId ?? body.category;
    if (!cid) return { error: "Category is required." };
    data.categoryId = String(cid);
  }
  if (!partial || "condition" in body) {
    if (!CONDITIONS.includes(body.condition)) return { error: `Condition must be one of: ${CONDITIONS.join(", ")}.` };
    data.condition = body.condition;
  }
  if (!partial || "location" in body) {
    if (typeof body.location !== "string" || !body.location.trim()) return { error: "Location is required." };
    data.location = body.location.trim();
  }
  // images: accept images[] or single image URL
  let images = null;
  if (Array.isArray(body.images)) images = body.images.filter((u) => typeof u === "string" && /^https?:\/\//.test(u));
  else if (typeof body.image === "string" && body.image.trim()) images = [body.image.trim()];
  if (images) {
    if (!partial && images.length === 0) return { error: "At least one listing image is required." };
    if (images.length) data.images = images;
  }
  if (!partial && !data.images) return { error: "At least one listing image is required." };
  return { data };
}

async function resolveCategoryName(categories, categoryId) {
  const doc = await findById(categories, categoryId);
  return doc ? doc.name : null;
}

// ---- Public: approved listings with server-side search/filter/sort/pagination
router.get("/", async (req, res) => {
  const { listings, categories } = await getCollections();
  const { page, limit, skip } = parsePaging(req);
  const filter = { status: { $in: PUBLIC_STATUSES } };
  if (req.query.categoryId) filter.categoryId = String(req.query.categoryId);
  else if (req.query.category) {
    // category may be a name or an id from older links
    const byName = await categories.findOne({ name: new RegExp(`^${escapeRegex(req.query.category)}$`, "i") });
    if (byName) filter.categoryId = String(byName._id);
    else filter.categoryId = String(req.query.category);
  }
  if (req.query.condition && CONDITIONS.includes(req.query.condition)) filter.condition = req.query.condition;
  if (req.query.location) filter.location = new RegExp(escapeRegex(req.query.location), "i");
  const min = Number(req.query.minPrice);
  const max = Number(req.query.maxPrice);
  if (Number.isFinite(min) && min >= 0) filter.price = { ...(filter.price || {}), $gte: min };
  if (Number.isFinite(max) && max >= 0) filter.price = { ...(filter.price || {}), $lte: max };
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ title: rx }, { name: rx }, { description: rx }];
  }
  if (req.query.featured === "true") filter.isFeatured = true;
  if (req.query.sellerId) filter.sellerId = String(req.query.sellerId);

  const sort =
    req.query.sort === "price-asc" ? { price: 1 }
    : req.query.sort === "price-desc" ? { price: -1 }
    : req.query.sort === "popular" ? { views: -1, createdAt: -1 }
    : { createdAt: -1 };

  const [docs, total] = await Promise.all([
    listings.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
    listings.countDocuments(filter),
  ]);
  const cmap = await categoryMap(categories);
  res.json({
    success: true,
    listings: docs.map((d) => serializeListing(d, cmap)),
    products: docs.map((d) => serializeListing(d, cmap)),
    ...pagingMeta(total, page, limit),
  });
});

// ---- Seller: my listings (registered before /:id)
router.get("/seller/mine", requireAuth, requireSeller, async (req, res) => {
  const { listings, categories } = await getCollections();
  const docs = await listings.find({ sellerId: req.currentUserId }).sort({ createdAt: -1 }).toArray();
  const cmap = await categoryMap(categories);
  res.json({ success: true, listings: docs.map((d) => serializeListing(d, cmap)) });
});

// ---- Seller: create (approved sellers only)
router.post("/", requireAuth, requireApprovedSeller, async (req, res) => {
  const { listings, categories } = await getCollections();
  const { data, error } = validateListing(req.body ?? {});
  if (error) return fail(res, 400, error);
  const catName = await resolveCategoryName(categories, data.categoryId);
  if (!catName) return fail(res, 400, "Selected category does not exist.");
  const now = new Date();
  const doc = {
    ...data,
    categoryName: catName,
    image: data.images[0],
    sellerId: req.currentUserId,
    sellerName: req.currentUser.name,
    sellerEmail: req.currentUser.email,
    status: "pending", // never trust a client-sent status
    isFeatured: false,
    views: 0,
    createdAt: now,
    updatedAt: now,
  };
  const r = await listings.insertOne(doc);
  const cmap = await categoryMap(categories);
  res.status(201).json({ success: true, listing: serializeListing({ ...doc, _id: r.insertedId }, cmap) });
});

// ---- Public detail (increments views; only approved publicly, owner/admin can preview)
router.get("/:id", optionalAuth, async (req, res) => {
  const { listings, categories } = await getCollections();
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  const isOwner = req.currentUser && String(doc.sellerId) === req.currentUserId;
  const isAdmin = req.currentUser?.role === "admin";
  if (!PUBLIC_STATUSES.includes(doc.status) && !isOwner && !isAdmin) {
    return fail(res, 404, "Listing not found.");
  }
  if (PUBLIC_STATUSES.includes(doc.status)) {
    await listings.updateOne({ _id: doc._id }, { $inc: { views: 1 } });
    doc.views = (doc.views || 0) + 1;
  }
  const cmap = await categoryMap(categories);
  res.json({ success: true, listing: serializeListing(doc, cmap) });
});

// ---- Seller: edit own listing
router.patch("/:id", requireAuth, requireApprovedSeller, async (req, res) => {
  const { listings, categories } = await getCollections();
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  if (String(doc.sellerId) !== req.currentUserId) return fail(res, 403, "You can only edit your own listings.");
  const { data, error } = validateListing(req.body ?? {}, { partial: true });
  if (error) return fail(res, 400, error);
  if (data.categoryId) {
    const catName = await resolveCategoryName(categories, data.categoryId);
    if (!catName) return fail(res, 400, "Selected category does not exist.");
    data.categoryName = catName;
  }
  if (data.images) data.image = data.images[0];
  const changed = Object.keys(data).some((k) => JSON.stringify(data[k]) !== JSON.stringify(doc[k] ?? ""));
  const $set = { ...data, updatedAt: new Date() };
  if (changed && PUBLIC_STATUSES.includes(doc.status) && doc.status !== "sold") $set.status = "pending";
  await listings.updateOne({ _id: doc._id }, { $set });
  const cmap = await categoryMap(categories);
  res.json({ success: true, listing: serializeListing(await findById(listings, doc._id), cmap) });
});

// ---- Seller: delete own listing (orders keep their snapshots, so history survives)
router.delete("/:id", requireAuth, requireSeller, async (req, res) => {
  const { listings } = await getCollections();
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  if (String(doc.sellerId) !== req.currentUserId) return fail(res, 403, "You can only delete your own listings.");
  if (doc.status === "sold") return fail(res, 400, "Sold listings cannot be deleted so order history stays intact.");
  await listings.deleteOne({ _id: doc._id });
  res.json({ success: true, deleted: true });
});

// ---- Admin: all listings
router.get("/admin/all", requireAuth, requireAdmin, async (req, res) => {
  const { listings, categories } = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = {};
  if (LISTING_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (req.query.categoryId) filter.categoryId = String(req.query.categoryId);
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ title: rx }, { name: rx }, { sellerName: rx }, { sellerEmail: rx }];
  }
  const sort =
    req.query.sort === "price-asc" ? { price: 1 }
    : req.query.sort === "price-desc" ? { price: -1 }
    : req.query.sort === "popular" ? { views: -1 }
    : { createdAt: -1 };
  const [docs, total] = await Promise.all([
    listings.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
    listings.countDocuments(filter),
  ]);
  const cmap = await categoryMap(categories);
  res.json({ success: true, listings: docs.map((d) => serializeListing(d, cmap)), ...pagingMeta(total, page, limit) });
});

router.patch("/admin/:id/status", requireAuth, requireAdmin, async (req, res) => {
  const { listings, categories } = await getCollections();
  const status = req.body?.status;
  if (!["approved", "rejected", "pending", "active"].includes(status)) {
    return fail(res, 400, 'Status must be "approved", "rejected", "pending" or "active".');
  }
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  if (doc.status === "sold" && status !== "rejected") return fail(res, 400, "A sold listing cannot be re-approved.");
  await listings.updateOne({ _id: doc._id }, { $set: { status, updatedAt: new Date() } });
  await createNotification(await getCollections(), {
    userId: doc.sellerId,
    type: "listing",
    title: status === "approved" || status === "active" ? "Listing approved" : "Listing update",
    message: status === "rejected" ? `Your listing "${doc.title || doc.name}" was rejected by an admin.` : `Your listing "${doc.title || doc.name}" is now ${status} and visible to buyers.`,
    link: "/dashboard/seller/listings",
  });
  const cmap = await categoryMap(categories);
  res.json({ success: true, listing: serializeListing(await findById(listings, doc._id), cmap) });
});

router.patch("/admin/:id/featured", requireAuth, requireAdmin, async (req, res) => {
  const { listings, categories } = await getCollections();
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  const isFeatured = req.body?.isFeatured === true;
  await listings.updateOne({ _id: doc._id }, { $set: { isFeatured, updatedAt: new Date() } });
  const cmap = await categoryMap(categories);
  res.json({ success: true, listing: serializeListing(await findById(listings, doc._id), cmap) });
});

router.delete("/admin/:id", requireAuth, requireAdmin, async (req, res) => {
  const { listings } = await getCollections();
  const doc = await findById(listings, req.params.id);
  if (!doc) return fail(res, 404, "Listing not found.");
  await listings.deleteOne({ _id: doc._id });
  res.json({ success: true, deleted: true });
});

export default router;
export { toClientDoc };
