import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin, requireSeller } from "../../middleware/authMiddleware.js";
import { serializeOrder, toClientDoc } from "../../utils/helpers.js";

const router = express.Router();

function monthKey(field = "createdAt") {
  return { $dateToString: { format: "%Y-%m", date: `$${field}` } };
}

// ---------------------------------------------------------------------------
// All statistics below are computed with MongoDB aggregation pipelines
// ($match/$group/$project/$lookup/$sort) — never by downloading collections
// to the frontend.
// ---------------------------------------------------------------------------

router.get("/user", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const uid = req.currentUserId;
  const [agg] = await cols.orders.aggregate([
    { $match: { buyerId: uid } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        totalSpent: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
        shipped: { $sum: { $cond: [{ $eq: ["$status", "shipped"] }, 1, 0] } },
        delivered: { $sum: { $cond: [{ $eq: ["$status", "delivered"] }, 1, 0] } },
      },
    },
  ]).toArray();
  const statusAgg = await cols.orders.aggregate([
    { $match: { buyerId: uid } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]).toArray();
  const recentOrders = (await cols.orders.find({ buyerId: uid }).sort({ createdAt: -1 }).limit(5).toArray()).map(serializeOrder);
  const recentReviews = await cols.reviews.find({ reviewerId: uid }).sort({ createdAt: -1 }).limit(5).toArray();
  const stats = {
    totalOrders: agg?.totalOrders || 0,
    totalAmountSpent: agg?.totalSpent || 0,
    totalSpent: agg?.totalSpent || 0,
    pending: agg?.pending || 0,
    shipped: agg?.shipped || 0,
    delivered: agg?.delivered || 0,
    byStatus: Object.fromEntries(statusAgg.map((s) => [s._id, s.count])),
  };
  res.json({ success: true, stats, recentOrders, recentReviews: recentReviews.map(toClientDoc), wishlistCount: req.currentUser.wishlist?.length || 0 });
});

router.get("/seller", requireAuth, requireSeller, async (req, res) => {
  const cols = await getCollections();
  const uid = req.currentUserId;
  const listingAgg = await cols.listings.aggregate([
    { $match: { sellerId: uid } },
    { $group: { _id: "$status", count: { $sum: 1 }, views: { $sum: "$views" } } },
  ]).toArray();
  const byStatus = Object.fromEntries(listingAgg.map((s) => [s._id, s.count]));
  const [salesAgg] = await cols.orders.aggregate([
    { $match: { sellerId: uid } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } },
        pendingShipments: { $sum: { $cond: [{ $eq: ["$status", "confirmed"] }, 1, 0] } },
      },
    },
  ]).toArray();
  const monthlySales = await cols.orders.aggregate([
    { $match: { sellerId: uid, paymentStatus: "paid" } },
    { $group: { _id: monthKey(), revenue: { $sum: "$amount" }, orders: { $sum: 1 } } },
    { $sort: { _id: 1 } },
    { $limit: 12 },
  ]).toArray();
  const recentOrders = (await cols.orders.find({ sellerId: uid }).sort({ createdAt: -1 }).limit(5).toArray()).map(serializeOrder);
  const reviewsAgg = await cols.reviews.aggregate([
    { $match: { sellerId: uid } },
    { $group: { _id: null, avgRating: { $avg: "$rating" }, count: { $sum: 1 } } },
  ]).toArray();
  res.json({
    success: true,
    sellerStatus: req.currentUser.sellerStatus,
    listings: {
      total: listingAgg.reduce((a, s) => a + s.count, 0),
      active: (byStatus.approved || 0) + (byStatus.active || 0),
      pending: byStatus.pending || 0,
      rejected: byStatus.rejected || 0,
      sold: byStatus.sold || 0,
      byStatus,
      views: listingAgg.reduce((a, s) => a + (s.views || 0), 0),
    },
    // back-compat key
    products: { total: listingAgg.reduce((a, s) => a + s.count, 0), approved: (byStatus.approved || 0) + (byStatus.active || 0), pending: byStatus.pending || 0, rejected: byStatus.rejected || 0 },
    orders: { total: salesAgg?.totalOrders || 0, pendingShipments: salesAgg?.pendingShipments || 0 },
    revenue: salesAgg?.revenue || 0,
    totalSalesRevenue: salesAgg?.revenue || 0,
    monthlySales: monthlySales.map((m) => ({ month: m._id, revenue: m.revenue, orders: m.orders })),
    averageRating: reviewsAgg[0]?.avgRating ? Math.round(reviewsAgg[0].avgRating * 10) / 10 : null,
    reviewCount: reviewsAgg[0]?.count || 0,
    recentOrders,
  });
});

router.get("/admin", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const [
    userByRole, userBySellerStatus, listingByStatus, orderAgg, monthlyOrders,
    monthlyListings, monthlyRevenue, popularCategories, sellerTrends, paymentAgg,
  ] = await Promise.all([
    cols.users.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray(),
    cols.users.aggregate([{ $match: { role: { $in: ["seller", "vendor"] } } }, { $group: { _id: "$sellerStatus", count: { $sum: 1 } } }]).toArray(),
    cols.listings.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    cols.orders.aggregate([{ $group: { _id: null, total: { $sum: 1 }, revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } } } }]).toArray(),
    cols.orders.aggregate([
      { $group: { _id: monthKey(), count: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $limit: 12 },
    ]).toArray(),
    cols.listings.aggregate([
      { $group: { _id: monthKey(), count: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $limit: 12 },
    ]).toArray(),
    cols.orders.aggregate([
      { $match: { paymentStatus: "paid" } },
      { $group: { _id: monthKey(), revenue: { $sum: "$amount" }, orders: { $sum: 1 } } },
      { $sort: { _id: 1 } }, { $limit: 12 },
    ]).toArray(),
    cols.listings.aggregate([
      { $match: { status: { $in: ["approved", "active"] } } },
      { $group: { _id: "$categoryId", categoryName: { $first: "$categoryName" }, count: { $sum: 1 }, views: { $sum: "$views" } } },
      { $sort: { count: -1 } }, { $limit: 8 },
      { $project: { _id: 0, categoryId: "$_id", categoryName: 1, count: 1, views: 1 } },
    ]).toArray(),
    cols.users.aggregate([
      { $match: { sellerStatus: "approved" } },
      { $group: { _id: monthKey(), count: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $limit: 12 },
    ]).toArray(),
    cols.payments.aggregate([
      { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
    ]).toArray(),
  ]);

  const roleCounts = Object.fromEntries(userByRole.map((r) => [r._id || "user", r.count]));
  const totalUsers = userByRole.reduce((a, r) => a + r.count, 0);
  const listingCounts = Object.fromEntries(listingByStatus.map((r) => [r._id, r.count]));
  const sellerStatusCounts = Object.fromEntries(userBySellerStatus.map((r) => [r._id || "pending", r.count]));

  res.json({
    success: true,
    totalUsers,
    users: totalUsers,
    totalSellers: (roleCounts.seller || 0) + (roleCounts.vendor || 0),
    sellers: (roleCounts.seller || 0) + (roleCounts.vendor || 0),
    pendingSellers: sellerStatusCounts.pending || 0,
    approvedSellers: sellerStatusCounts.approved || 0,
    rejectedSellers: sellerStatusCounts.rejected || 0,
    totalBuyers: roleCounts.user || 0,
    totalListings: listingByStatus.reduce((a, r) => a + r.count, 0),
    listingsByStatus: listingCounts,
    pendingListings: listingCounts.pending || 0,
    totalOrders: orderAgg[0]?.total || 0,
    orders: { total: orderAgg[0]?.total || 0 },
    totalRevenue: orderAgg[0]?.revenue || 0,
    revenue: orderAgg[0]?.revenue || 0,
    monthlyOrders: monthlyOrders.map((m) => ({ month: m._id, count: m.count })),
    monthlyListings: monthlyListings.map((m) => ({ month: m._id, count: m.count })),
    monthlyRevenue: monthlyRevenue.map((m) => ({ month: m._id, revenue: m.revenue, orders: m.orders })),
    popularCategories,
    sellerApprovalTrends: sellerTrends.map((m) => ({ month: m._id, count: m.count })),
    paymentsByStatus: Object.fromEntries(paymentAgg.map((p) => [p._id, { count: p.count, amount: p.amount }])),
    // legacy shape used by older admin UI
    totalProducts: listingByStatus.reduce((a, r) => a + r.count, 0),
    pendingApprovals: listingCounts.pending || 0,
    totalVendors: (roleCounts.seller || 0) + (roleCounts.vendor || 0),
    totalCustomers: roleCounts.user || 0,
  });
});

export default router;
