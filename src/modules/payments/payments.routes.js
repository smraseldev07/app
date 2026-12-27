import express from "express";
import Stripe from "stripe";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin } from "../../middleware/authMiddleware.js";
import {
  fail, parsePaging, pagingMeta, escapeRegex, findById, serializeOrder,
  toClientDoc, createNotification, rateLimit,
} from "../../utils/helpers.js";

// ---------------------------------------------------------------------------
// Stripe Checkout WITHOUT webhooks (by design — no webhook route exists).
// Flow: create-checkout-session (price ALWAYS read from MongoDB) -> Stripe
// Checkout -> frontend /payment-success?session_id=... -> POST verify here.
// Verification retrieves the session directly from Stripe with the secret
// key and only then marks payment/order paid. Idempotent: a unique index on
// stripeCheckoutSessionId plus conditional updates mean retries / duplicate
// verification calls can never double-process a payment.
// ---------------------------------------------------------------------------

const router = express.Router();
const CURRENCY = (process.env.STRIPE_CURRENCY || "usd").toLowerCase();

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").split(",")[0].trim().replace(/\/$/, "");
}

// Core verification used by both verify + status-sync endpoints.
async function verifySessionWithStripe({ sessionId, user }) {
  const cols = await getCollections();
  const { payments, orders, listings } = cols;

  const existing = await payments.findOne({ stripeCheckoutSessionId: sessionId });
  if (existing && existing.status === "paid") {
    if (String(existing.buyerId) !== user.id) return { error: [403, "This payment belongs to another account."] };
    const order = await findById(orders, existing.orderId);
    return { alreadyVerified: true, payment: existing, order };
  }

  const stripe = getStripe();
  if (!stripe) return { error: [503, "Stripe is not configured on the server."] };
  const orderRef = existing?.orderId || null;

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch {
    return { error: [400, "Payment session could not be verified with Stripe."] };
  }

  const orderId = session.metadata?.orderId || session.client_reference_id || orderRef;
  const order = orderId ? await findById(orders, orderId) : null;
  if (!order) return { error: [404, "Order not found for this payment session."] };

  // Never trust the landing URL: check everything against Stripe + DB.
  const checks = [
    session.metadata?.orderId === String(order._id),
    session.client_reference_id === String(order._id),
    session.metadata?.buyerId === String(order.buyerId),
    String(order.buyerId) === user.id,
    session.mode === "payment",
    session.payment_status === "paid",
    (session.currency || "").toLowerCase() === CURRENCY,
    session.amount_total === Math.round(Number(order.amount) * 100),
    session.metadata?.listingId === String(order.listingId),
    session.metadata?.sellerId === String(order.sellerId),
  ];
  if (checks.some((c) => !c)) {
    return { error: [400, "Payment could not be verified (amount/order/account mismatch or not paid). Nothing was marked paid."], session };
  }

  if (order.paymentStatus === "paid") {
    const payment = await payments.findOne({ stripeCheckoutSessionId: sessionId });
    return { alreadyVerified: true, payment, order };
  }

  const now = new Date();
  const txId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id || session.id;

  const paymentDoc = {
    orderId: String(order._id),
    buyerId: String(order.buyerId),
    buyerEmail: order.buyerEmail || user.email,
    sellerId: String(order.sellerId),
    listingId: String(order.listingId),
    transactionId: txId,
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: txId,
    amount: Number(order.amount),
    currency: CURRENCY,
    method: "stripe",
    status: "paid",
    gatewayResponse: {
      paymentStatus: session.payment_status,
      amountTotal: session.amount_total,
      currency: session.currency,
      customerEmail: session.customer_details?.email || null,
    },
    createdAt: existing?.createdAt || new Date(session.created * 1000),
    updatedAt: now,
    verifiedAt: now,
  };

  // Insert pending-or-paid record idempotently, then conditional flips.
  if (existing) {
    await payments.updateOne(
      { _id: existing._id, status: { $ne: "paid" } },
      { $set: paymentDoc }
    );
  } else {
    try {
      await payments.insertOne(paymentDoc);
    } catch (err) {
      if (err?.code === 11000) {
        const dup = await payments.findOne({ stripeCheckoutSessionId: sessionId });
        return { alreadyVerified: true, payment: dup, order };
      }
      throw err;
    }
  }

  const orderUpdate = await orders.updateOne(
    { _id: order._id, paymentStatus: { $ne: "paid" } },
    { $set: { paymentStatus: "paid", status: "confirmed", transactionId: txId, stripeCheckoutSessionId: session.id, updatedAt: now } }
  );
  if (orderUpdate.matchedCount && orderUpdate.modifiedCount === 0 && order.paymentStatus !== "paid") {
    // Race lost to a concurrent verify — treat as already processed.
    return { alreadyVerified: true, payment: await payments.findOne({ stripeCheckoutSessionId: sessionId }), order };
  }

  // Mark listing sold so it cannot be bought twice.
  await listings.updateOne(
    { _id: order.listingId ? (await findById(listings, order.listingId))?._id : null },
    { $set: { status: "sold", updatedAt: now } }
  );

  await createNotification(cols, {
    userId: order.sellerId, type: "order", title: "New paid order",
    message: `You received a paid order for "${order.listingTitle}".`, link: "/dashboard/seller/sales",
  });
  await createNotification(cols, {
    userId: order.buyerId, type: "payment", title: "Payment successful",
    message: `Payment confirmed for "${order.listingTitle}". The seller will ship it soon.`, link: "/dashboard/user/orders",
  });

  return {
    alreadyVerified: false,
    payment: await payments.findOne({ stripeCheckoutSessionId: sessionId }),
    order: await findById(orders, order._id),
  };
}

// POST /api/payments/create-checkout-session  { listingId, shippingAddress } | { orderId }
router.post("/create-checkout-session", requireAuth, rateLimit({ max: 20, keyPrefix: "checkout" }), async (req, res) => {
  const cols = await getCollections();
  const { orders, listings, payments } = cols;
  const stripe = getStripe();
  if (!stripe) return fail(res, 503, "Stripe is not configured on the server (STRIPE_SECRET_KEY).");

  let order = null;

  if (req.body?.orderId) {
    // Retry payment for an existing eligible order — never duplicate the order.
    order = await findById(orders, req.body.orderId);
    if (!order) return fail(res, 404, "Order not found.");
    if (String(order.buyerId) !== req.currentUserId) return fail(res, 403, "This order belongs to another account.");
    if (order.paymentStatus === "paid") return fail(res, 409, "This order is already paid.");
    if (order.status === "cancelled" || order.status === "refunded") return fail(res, 409, "This order can no longer be paid.");
    if (req.body?.shippingAddress) {
      await orders.updateOne({ _id: order._id }, { $set: { shippingAddress: req.body.shippingAddress, updatedAt: new Date() } });
      order = await findById(orders, order._id);
    }
  } else {
    const listing = req.body?.listingId ? await findById(listings, req.body.listingId) : null;
    if (!listing || !["approved", "active"].includes(listing.status)) {
      return fail(res, 404, "This listing is not available for purchase.");
    }
    if (String(listing.sellerId) === req.currentUserId) return fail(res, 400, "You cannot buy your own listing.");
    const sa = req.body?.shippingAddress || {};
    if (!sa.name || !sa.phone || !sa.address) {
      return fail(res, 400, "Shipping name, phone and address are required before checkout.");
    }
    const now = new Date();
    const doc = {
      buyerId: req.currentUserId,
      buyerName: req.currentUser.name,
      buyerEmail: req.currentUser.email, // from DB/session, never frontend input
      sellerId: String(listing.sellerId),
      sellerName: listing.sellerName || "",
      listingId: String(listing._id),
      listingTitle: listing.title || listing.name,
      listingImage: listing.image || (listing.images || [])[0] || null,
      amount: listing.price, // DB-derived price — the only trusted amount
      status: "pending",
      paymentStatus: "unpaid",
      shippingAddress: sa,
      createdAt: now,
      updatedAt: now,
    };
    const r = await orders.insertOne(doc);
    order = { ...doc, _id: r.insertedId };
  }

  const listing = await findById(listings, order.listingId);
  const title = listing?.title || listing?.name || order.listingTitle || "BechaBuy listing";
  const amount = Number(order.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail(res, 400, "Invalid listing price.");

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: req.currentUser.email,
      client_reference_id: String(order._id),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: CURRENCY,
            unit_amount: Math.round(amount * 100),
            product_data: {
              name: title.slice(0, 120),
              images: listing?.image ? [listing.image] : undefined,
            },
          },
        },
      ],
      metadata: {
        orderId: String(order._id),
        listingId: String(order.listingId),
        buyerId: String(order.buyerId),
        sellerId: String(order.sellerId),
        buyerEmail: req.currentUser.email,
        productTitle: title.slice(0, 100),
        amount: String(amount),
        currency: CURRENCY,
      },
      payment_intent_data: {
        metadata: { orderId: String(order._id), buyerId: String(order.buyerId) },
      },
      success_url: `${clientUrl()}/payment-success?session_id={CHECKOUT_SESSION_ID}&orderId=${order._id}`,
      cancel_url: `${clientUrl()}/payment-cancel?orderId=${order._id}`,
    });

    await orders.updateOne({ _id: order._id }, { $set: { stripeCheckoutSessionId: session.id, updatedAt: new Date() } });
    // Pending payment ledger row (unique by session) — flipped to paid on verification.
    try {
      await payments.insertOne({
        orderId: String(order._id),
        buyerId: String(order.buyerId),
        buyerEmail: req.currentUser.email,
        sellerId: String(order.sellerId),
        listingId: String(order.listingId),
        transactionId: null,
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: null,
        amount,
        currency: CURRENCY,
        method: "stripe",
        status: "pending",
        gatewayResponse: { checkoutSessionId: session.id },
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    } catch (e) {
      if (e?.code !== 11000) console.warn("pending payment insert:", e?.message);
    }

    res.json({ success: true, url: session.url, sessionId: session.id, orderId: String(order._id), order: serializeOrder(order) });
  } catch (err) {
    console.error("Stripe checkout error:", err?.message);
    fail(res, 502, "Could not start Stripe Checkout. Please try again.");
  }
});

// POST /api/payments/verify { sessionId } — verify directly with Stripe (no webhook)
// Also mounted at /api/stripe as /verify-payment (back-compat with the old flow).
async function handleVerify(req, res) {
  const sessionId = req.body?.sessionId;
  if (!sessionId || typeof sessionId !== "string") return fail(res, 400, "Missing Stripe session_id.");
  try {
    const result = await verifySessionWithStripe({ sessionId, user: req.currentUser });
    if (result.error) return fail(res, result.error[0], result.error[1]);
    res.json({
      success: true,
      verified: true,
      alreadyVerified: result.alreadyVerified,
      payment: result.payment ? toClientDoc(result.payment) : null,
      order: result.order ? serializeOrder(result.order) : null,
    });
  } catch (err) {
    console.error("payment verify error:", err?.message);
    // Temporary/gateway failures must NOT mark paid or failed — keep retryable.
    fail(res, 502, "Payment verification could not be completed right now. Please retry — your payment is safe to re-check.");
  }
}
router.post("/verify", requireAuth, handleVerify);
router.post("/verify-payment", requireAuth, handleVerify);

// GET /api/payments/status/:orderId — sync a pending order against Stripe, idempotent
router.get("/status/:orderId", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const order = await findById(cols.orders, req.params.orderId);
  if (!order) return fail(res, 404, "Order not found.");
  if (String(order.buyerId) !== req.currentUserId && String(order.sellerId) !== req.currentUserId && req.currentUser.role !== "admin") {
    return fail(res, 403, "You cannot view this payment.");
  }
  let payment = await cols.payments.find({ orderId: String(order._id) }).sort({ createdAt: -1 }).toArray();
  const latest = payment[0] || null;
  if (order.paymentStatus !== "paid" && latest?.stripeCheckoutSessionId && latest.status !== "paid") {
    try {
      const result = await verifySessionWithStripe({ sessionId: latest.stripeCheckoutSessionId, user: { id: String(order.buyerId), email: order.buyerEmail } });
      if (!result.error) {
        payment = await cols.payments.find({ orderId: String(order._id) }).sort({ createdAt: -1 }).toArray();
        const fresh = await findById(cols.orders, order._id);
        return res.json({ success: true, order: serializeOrder(fresh), payments: payment.map(toClientDoc), synced: true });
      }
    } catch {
      /* keep pending — frontend may poll again */
    }
  }
  res.json({ success: true, order: serializeOrder(order), payments: payment.map(toClientDoc) });
});

// GET /api/payments/my — buyer's payment history
router.get("/my", requireAuth, async (req, res) => {
  const { payments } = await getCollections();
  const docs = await payments.find({ buyerId: req.currentUserId }).sort({ createdAt: -1 }).limit(50).toArray();
  res.json({ success: true, payments: docs.map(toClientDoc) });
});

// Admin: transactions
router.get("/admin/transactions", requireAuth, requireAdmin, async (req, res) => {
  const { payments, orders } = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [
      { transactionId: rx }, { stripeCheckoutSessionId: rx }, { orderId: rx }, { buyerEmail: rx },
    ];
  }
  const [docs, total] = await Promise.all([
    payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    payments.countDocuments(filter),
  ]);
  const enriched = await Promise.all(
    docs.map(async (p) => {
      const o = p.orderId ? await findById(orders, p.orderId) : null;
      return { ...toClientDoc(p), order: o ? serializeOrder(o) : null };
    })
  );
  res.json({ success: true, payments: enriched, transactions: enriched, ...pagingMeta(total, page, limit) });
});

export default router;
export { verifySessionWithStripe };
