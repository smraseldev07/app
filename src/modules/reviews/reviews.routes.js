import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin } from "../../middleware/authMiddleware.js";
import { fail, parsePaging, pagingMeta, findById, toClientDoc, escapeRegex } from "../../utils/helpers.js";

const router = express.Router();

function serializeReview(r) {
  return { ...toClientDoc(r), orderId: String(r.orderId), reviewerId: String(r.reviewerId), sellerId: String(r.sellerId), listingId: r.listingId ? String(r.listingId) : null };
}

router.post("/", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const orderId = req.body?.orderId;
  const rating = Number(req.body?.rating);
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(res, 400, "Rating must be between 1 and 5.");
  if (!orderId) return fail(res, 400, "orderId is required.");
  const order = await findById(cols.orders, orderId);
  if (!order) return fail(res, 404, "Order not found.");
  if (String(order.buyerId) !== req.currentUserId) return fail(res, 403, "You can only review your own orders.");
  if (order.status !== "delivered") return fail(res, 400, "You can only review after the order is delivered.");
  const existing = await cols.reviews.findOne({ orderId: String(order._id) });
  if (existing) return fail(res, 409, "This order has already been reviewed.");
  const doc = {
    orderId: String(order._id),
    reviewerId: req.currentUserId,
    reviewerName: req.currentUser.name,
    sellerId: String(order.sellerId),
    listingId: String(order.listingId),
    listingTitle: order.listingTitle,
    rating,
    comment,
    createdAt: new Date(),
  };
  try {
    const r = await cols.reviews.insertOne(doc);
    res.status(201).json({ success: true, review: serializeReview({ ...doc, _id: r.insertedId }) });
  } catch (e) {
    if (e?.code === 11000) return fail(res, 409, "This order has already been reviewed.");
    throw e;
  }
});

router.get("/my", requireAuth, async (req, res) => {
  const { reviews } = await getCollections();
  const docs = await reviews.find({ reviewerId: req.currentUserId }).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, reviews: docs.map(serializeReview) });
});

router.get("/seller/:sellerId", async (req, res) => {
  const { reviews } = await getCollections();
  const docs = await reviews.find({ sellerId: String(req.params.sellerId) }).sort({ createdAt: -1 }).limit(50).toArray();
  res.json({ success: true, reviews: docs.map(serializeReview) });
});

router.get("/listing/:listingId", async (req, res) => {
  const { reviews } = await getCollections();
  const docs = await reviews.find({ listingId: String(req.params.listingId) }).sort({ createdAt: -1 }).limit(50).toArray();
  res.json({ success: true, reviews: docs.map(serializeReview) });
});

router.get("/admin/all", requireAuth, requireAdmin, async (req, res) => {
  const { reviews } = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = {};
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ comment: rx }, { reviewerName: rx }];
  }
  const [docs, total] = await Promise.all([
    reviews.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    reviews.countDocuments(filter),
  ]);
  res.json({ success: true, reviews: docs.map(serializeReview), ...pagingMeta(total, page, limit) });
});

router.delete("/admin/:id", requireAuth, requireAdmin, async (req, res) => {
  const { reviews } = await getCollections();
  const doc = await findById(reviews, req.params.id);
  if (!doc) return fail(res, 404, "Review not found.");
  await reviews.deleteOne({ _id: doc._id });
  res.json({ success: true, deleted: true });
});

export default router;
