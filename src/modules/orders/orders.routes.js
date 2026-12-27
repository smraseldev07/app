import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin, requireSeller } from "../../middleware/authMiddleware.js";
import {
  fail, parsePaging, pagingMeta, escapeRegex, findById, serializeOrder,
  ORDER_STATUSES, createNotification,
} from "../../utils/helpers.js";

const router = express.Router();

// Valid forward transitions. Buyer also confirms delivery separately.
const SELLER_TRANSITIONS = {
  confirmed: ["pending"],
  shipped: ["confirmed"],
  cancelled: ["pending", "confirmed"],
};

async function loadOrder(id) {
  const cols = await getCollections();
  const order = await findById(cols.orders, id);
  return { cols, order };
}

// Buyer creates a plain order only via checkout flow; this endpoint creates a
// pending/unpaid order record from a listing (used before Stripe redirect
// fallback) — price always from DB. Kept for API completeness.
router.post("/", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const listingId = req.body?.listingId;
  const listing = listingId ? await findById(cols.listings, listingId) : null;
  if (!listing || !["approved", "active"].includes(listing.status)) return fail(res, 404, "This listing is not available to purchase.");
  if (String(listing.sellerId) === req.currentUserId) return fail(res, 400, "You cannot buy your own listing.");
  const now = new Date();
  const doc = {
    buyerId: req.currentUserId,
    buyerName: req.currentUser.name,
    buyerEmail: req.currentUser.email,
    sellerId: String(listing.sellerId),
    sellerName: listing.sellerName || "",
    listingId: String(listing._id),
    listingTitle: listing.title || listing.name,
    listingImage: listing.image || (listing.images || [])[0] || null,
    amount: listing.price,
    status: "pending",
    paymentStatus: "unpaid",
    shippingAddress: req.body?.shippingAddress || {},
    createdAt: now,
    updatedAt: now,
  };
  const r = await cols.orders.insertOne(doc);
  res.status(201).json({ success: true, order: serializeOrder({ ...doc, _id: r.insertedId }) });
});

// My orders (buyer purchases)
router.get("/my", requireAuth, async (req, res) => {
  const { orders } = await getCollections();
  const filter = { buyerId: req.currentUserId };
  if (ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  const docs = await orders.find(filter).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, orders: docs.map(serializeOrder) });
});

// Seller incoming orders (sales)
router.get("/seller", requireAuth, requireSeller, async (req, res) => {
  const { orders } = await getCollections();
  const filter = { sellerId: req.currentUserId };
  if (ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (req.query.paymentStatus) filter.paymentStatus = req.query.paymentStatus;
  const docs = await orders.find(filter).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, orders: docs.map(serializeOrder) });
});

// Order detail — buyer, seller or admin only
router.get("/:id", requireAuth, async (req, res) => {
  const { order } = await loadOrder(req.params.id);
  if (!order) return fail(res, 404, "Order not found.");
  const uid = req.currentUserId;
  if (req.currentUser.role !== "admin" && String(order.buyerId) !== uid && String(order.sellerId) !== uid) {
    return fail(res, 403, "You cannot view another user's order.");
  }
  res.json({ success: true, order: serializeOrder(order) });
});

// Buyer: cancel a still-pending order (unpaid or pre-shipment)
router.patch("/:id/cancel", requireAuth, async (req, res) => {
  const { cols, order } = await loadOrder(req.params.id);
  if (!order) return fail(res, 404, "Order not found.");
  if (String(order.buyerId) !== req.currentUserId) return fail(res, 403, "You can only cancel your own orders.");
  if (!["pending"].includes(order.status)) return fail(res, 400, `A ${order.status} order cannot be cancelled by the buyer.`);
  await cols.orders.updateOne({ _id: order._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
  res.json({ success: true, order: serializeOrder(await findById(cols.orders, order._id)) });
});

// Buyer: mark delivered (only after seller shipped)
router.patch("/:id/delivered", requireAuth, async (req, res) => {
  const { cols, order } = await loadOrder(req.params.id);
  if (!order) return fail(res, 404, "Order not found.");
  if (String(order.buyerId) !== req.currentUserId) return fail(res, 403, "You can only confirm delivery of your own orders.");
  if (order.status !== "shipped") return fail(res, 400, "Only shipped orders can be marked delivered.");
  if (order.paymentStatus !== "paid") return fail(res, 400, "This order is not paid yet.");
  await cols.orders.updateOne({ _id: order._id }, { $set: { status: "delivered", updatedAt: new Date() } });
  await createNotification(cols, {
    userId: order.sellerId, type: "order",
    title: "Order delivered", message: `Order #${String(order._id).slice(-6)} for "${order.listingTitle}" was marked delivered by the buyer.`,
    link: "/dashboard/seller/sales",
  });
  res.json({ success: true, order: serializeOrder(await findById(cols.orders, order._id)) });
});

// Seller: ship / confirm / cancel own sales
router.patch("/seller/:id/status", requireAuth, requireSeller, async (req, res) => {
  const status = req.body?.status;
  if (!Object.keys(SELLER_TRANSITIONS).includes(status)) return fail(res, 400, 'Status must be "confirmed", "shipped" or "cancelled".');
  const { cols, order } = await loadOrder(req.params.id);
  if (!order) return fail(res, 404, "Order not found.");
  if (String(order.sellerId) !== req.currentUserId) return fail(res, 403, "You can only manage orders for your own listings.");
  if (!SELLER_TRANSITIONS[status].includes(order.status)) return fail(res, 400, `Cannot move a ${order.status} order to ${status}.`);
  if ((status === "confirmed" || status === "shipped") && order.paymentStatus !== "paid") {
    return fail(res, 400, "Only paid orders can be confirmed or shipped.");
  }
  await cols.orders.updateOne({ _id: order._id }, { $set: { status, updatedAt: new Date() } });
  await createNotification(cols, {
    userId: order.buyerId, type: "order",
    title: "Order update", message: `Your order for "${order.listingTitle}" is now ${status}.`,
    link: "/dashboard/user/orders",
  });
  res.json({ success: true, order: serializeOrder(await findById(cols.orders, order._id)) });
});

// Admin: all orders
router.get("/admin/all", requireAuth, requireAdmin, async (req, res) => {
  const { orders } = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = {};
  if (ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (["unpaid", "paid", "failed", "refunded"].includes(req.query.paymentStatus)) filter.paymentStatus = req.query.paymentStatus;
  if (req.query.dateFrom || req.query.dateTo) {
    filter.createdAt = {};
    if (req.query.dateFrom) filter.createdAt.$gte = new Date(req.query.dateFrom);
    if (req.query.dateTo) filter.createdAt.$lte = new Date(req.query.dateTo);
  }
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [
      { listingTitle: rx }, { buyerName: rx }, { buyerEmail: rx }, { sellerName: rx },
      { _id: req.query.search }, { buyerId: req.query.search }, { sellerId: req.query.search },
    ];
  }
  const [docs, total] = await Promise.all([
    orders.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    orders.countDocuments(filter),
  ]);
  res.json({ success: true, orders: docs.map(serializeOrder), ...pagingMeta(total, page, limit) });
});

// Admin: refund an eligible paid order (marks payment + order refunded, restores listing)
router.patch("/admin/:id/refund", requireAuth, requireAdmin, async (req, res) => {
  const { cols, order } = await loadOrder(req.params.id);
  if (!order) return fail(res, 404, "Order not found.");
  if (order.paymentStatus !== "paid") return fail(res, 400, "Only paid orders can be refunded.");
  if (["delivered", "refunded"].includes(order.status)) return fail(res, 400, `A ${order.status} order cannot be refunded here.`);
  const now = new Date();
  await cols.orders.updateOne({ _id: order._id }, { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now } });
  await cols.payments.updateMany({ orderId: String(order._id) }, { $set: { status: "refunded", updatedAt: now } });
  const listing = await findById(cols.listings, order.listingId);
  if (listing && listing.status === "sold") {
    await cols.listings.updateOne({ _id: listing._id }, { $set: { status: "approved", updatedAt: now } });
  }
  await createNotification(cols, {
    userId: order.buyerId, type: "payment", title: "Refund processed",
    message: `Order #${String(order._id).slice(-6)} was refunded by an admin.`, link: "/dashboard/user/orders",
  });
  res.json({ success: true, order: serializeOrder(await findById(cols.orders, order._id)) });
});

export default router;
