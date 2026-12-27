import express from "express";
import { ObjectId } from "mongodb";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin } from "../../middleware/authMiddleware.js";
import {
  fail, parsePaging, pagingMeta, escapeRegex, serializeUser, findUserById, createNotification,
} from "../../utils/helpers.js";

const router = express.Router();

router.get("/me", requireAuth, (req, res) => {
  res.json({ success: true, user: req.currentUser, ...req.currentUser });
});

router.patch("/me/profile", requireAuth, async (req, res) => {
  const { users } = await getCollections();
  if (req.body && ("role" in req.body || "sellerStatus" in req.body || "isBanned" in req.body)) {
    return fail(res, 400, "Role, seller status and ban cannot be changed here.");
  }
  const allowed = {};
  if (typeof req.body?.name === "string" && req.body.name.trim()) allowed.name = req.body.name.trim();
  if (typeof req.body?.image === "string") allowed.image = req.body.image.trim() || null;
  if (typeof req.body?.phone === "string") allowed.phone = req.body.phone.trim();
  if (typeof req.body?.address === "string") allowed.address = req.body.address.trim();
  if (typeof req.body?.businessName === "string") allowed.businessName = req.body.businessName.trim();
  if (typeof req.body?.businessDescription === "string") allowed.businessDescription = req.body.businessDescription.trim();
  if (!Object.keys(allowed).length) return fail(res, 400, "Nothing to update.");
  allowed.updatedAt = new Date();
  const oid = ObjectId.isValid(req.currentUserId) ? new ObjectId(req.currentUserId) : req.currentUserId;
  await users.updateOne({ _id: oid }, { $set: allowed });
  const fresh = await findUserById(users, req.currentUserId);
  res.json({ success: true, user: serializeUser(fresh), ...serializeUser(fresh) });
});

// Admin user management
function adminUserFilter(req, forcedRole) {
  const filter = {};
  if (forcedRole) filter.role = forcedRole;
  else if (["user", "seller", "admin", "vendor"].includes(req.query.role)) filter.role = req.query.role;
  if (req.query.sellerStatus) filter.sellerStatus = req.query.sellerStatus;
  if (req.query.banned === "true") filter.isBanned = true;
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ name: rx }, { email: rx }];
  }
  return filter;
}

async function listUsers(req, res, forcedRole) {
  const cols = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = adminUserFilter(req, forcedRole);
  const [docs, total] = await Promise.all([
    cols.users.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    cols.users.countDocuments(filter),
  ]);
  const enriched = await Promise.all(
    docs.map(async (u) => ({
      ...serializeUser(u),
      listingCount: await cols.listings.countDocuments({ sellerId: String(u._id) }),
      orderCount: await cols.orders.countDocuments({ buyerId: String(u._id) }),
      incomingOrderCount: await cols.orders.countDocuments({ sellerId: String(u._id) }),
    }))
  );
  res.json({ success: true, users: enriched, ...pagingMeta(total, page, limit) });
}

router.get("/admin/users", requireAuth, requireAdmin, (req, res) => listUsers(req, res, null));
router.get("/admin/sellers", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = { role: { $in: ["seller", "vendor"] } };
  if (req.query.sellerStatus) filter.sellerStatus = req.query.sellerStatus;
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ name: rx }, { email: rx }];
  }
  const [docs, total] = await Promise.all([
    cols.users.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    cols.users.countDocuments(filter),
  ]);
  const enriched = await Promise.all(docs.map(async (u) => ({
    ...serializeUser(u),
    listingCount: await cols.listings.countDocuments({ sellerId: String(u._id) }),
    salesCount: await cols.orders.countDocuments({ sellerId: String(u._id), paymentStatus: "paid" }),
  })));
  res.json({ success: true, users: enriched, sellers: enriched, ...pagingMeta(total, page, limit) });
});

router.get("/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const u = await findUserById(cols.users, req.params.id);
  if (!u) return fail(res, 404, "User not found.");
  res.json({ success: true, user: serializeUser(u) });
});

router.patch("/admin/users/:id/ban", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const u = await findUserById(cols.users, req.params.id);
  if (!u) return fail(res, 404, "User not found.");
  if (u.role === "admin") return fail(res, 400, "Admins cannot be banned.");
  const isBanned = req.body?.isBanned === true;
  await cols.users.updateOne({ _id: u._id }, { $set: { isBanned, updatedAt: new Date() } });
  const fresh = await findUserById(cols.users, u._id);
  res.json({ success: true, user: serializeUser(fresh) });
});

router.patch("/admin/users/:id/role", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const role = req.body?.role;
  if (!["user", "seller"].includes(role)) return fail(res, 400, 'Role must be "user" or "seller".');
  const u = await findUserById(cols.users, req.params.id);
  if (!u) return fail(res, 404, "User not found.");
  const sellerStatus = role === "seller" ? (req.body?.sellerStatus || u.sellerStatus || "approved") : "none";
  await cols.users.updateOne({ _id: u._id }, { $set: { role, sellerStatus, updatedAt: new Date() } });
  await createNotification(cols, {
    userId: String(u._id), type: "account", title: "Account updated",
    message: role === "seller" ? "An admin promoted you to seller. You can now create listings." : "An admin changed your account back to buyer.",
    link: role === "seller" ? "/dashboard/seller" : "/dashboard/user",
  });
  const fresh = await findUserById(cols.users, u._id);
  res.json({ success: true, user: serializeUser(fresh) });
});

router.patch("/admin/users/:id/seller-status", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const sellerStatus = req.body?.sellerStatus || req.body?.status;
  if (!["approved", "rejected", "pending"].includes(sellerStatus)) return fail(res, 400, 'sellerStatus must be "approved", "rejected" or "pending".');
  const u = await findUserById(cols.users, req.params.id);
  if (!u) return fail(res, 404, "User not found.");
  await cols.users.updateOne(
    { _id: u._id },
    { $set: { sellerStatus, role: sellerStatus === "approved" ? "seller" : u.role === "admin" ? "admin" : u.role, updatedAt: new Date() } }
  );
  const fresh = await findUserById(cols.users, u._id);
  res.json({ success: true, user: serializeUser(fresh) });
});

export default router;
