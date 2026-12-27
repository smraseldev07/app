import express from "express";
import { ObjectId } from "mongodb";
import { getCollections } from "../../config/db.js";
import { requireAuth } from "../../middleware/authMiddleware.js";
import { fail, findById, serializeListing } from "../../utils/helpers.js";

const router = express.Router();

async function userWishlistIds(cols, userId) {
  const u = await cols.users.findOne({ _id: new ObjectId(userId) }).catch(() => null)
    || await cols.users.findOne({ _id: userId });
  return u || null;
}

router.get("/", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const user = await userWishlistIds(cols, req.currentUserId);
  const ids = Array.isArray(user?.wishlist) ? user.wishlist.map(String) : [];
  const listings = [];
  for (const id of ids) {
    const l = await findById(cols.listings, id);
    if (l) listings.push(serializeListing(l));
  }
  res.json({ success: true, wishlist: listings, listings, ids });
});

router.post("/", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const listingId = req.body?.listingId;
  if (!listingId) return fail(res, 400, "listingId is required.");
  const listing = await findById(cols.listings, listingId);
  if (!listing) return fail(res, 404, "Listing not found.");
  const user = await cols.users.findOne({ _id: new ObjectId(req.currentUserId) }).catch(() => null)
    || await cols.users.findOne({ _id: req.currentUserId });
  if (!user) return fail(res, 404, "User not found.");
  const ids = Array.isArray(user.wishlist) ? user.wishlist.map(String) : [];
  if (ids.includes(String(listing._id))) return fail(res, 409, "This listing is already in your wishlist.");
  const next = [...ids, String(listing._id)];
  await cols.users.updateOne({ _id: user._id }, { $set: { wishlist: next, updatedAt: new Date() } });
  res.json({ success: true, wishlistIds: next });
});

router.delete("/:listingId", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const user = await cols.users.findOne({ _id: new ObjectId(req.currentUserId) }).catch(() => null)
    || await cols.users.findOne({ _id: req.currentUserId });
  if (!user) return fail(res, 404, "User not found.");
  const ids = (Array.isArray(user.wishlist) ? user.wishlist.map(String) : []).filter((x) => x !== String(req.params.listingId));
  await cols.users.updateOne({ _id: user._id }, { $set: { wishlist: ids, updatedAt: new Date() } });
  res.json({ success: true, wishlistIds: ids });
});

export default router;
