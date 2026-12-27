import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth } from "../../middleware/authMiddleware.js";
import { fail, findById, toClientDoc } from "../../utils/helpers.js";

const router = express.Router();

router.get("/", requireAuth, async (req, res) => {
  const { notifications } = await getCollections();
  const docs = await notifications.find({ userId: req.currentUserId }).sort({ createdAt: -1 }).limit(100).toArray();
  const unread = docs.filter((d) => !d.isRead).length;
  res.json({ success: true, notifications: docs.map(toClientDoc), unreadCount: unread });
});

router.patch("/read-all", requireAuth, async (req, res) => {
  const { notifications } = await getCollections();
  await notifications.updateMany({ userId: req.currentUserId, isRead: false }, { $set: { isRead: true } });
  res.json({ success: true });
});

router.patch("/:id/read", requireAuth, async (req, res) => {
  const { notifications } = await getCollections();
  const doc = await findById(notifications, req.params.id);
  if (!doc) return fail(res, 404, "Notification not found.");
  if (String(doc.userId) !== req.currentUserId) return fail(res, 403, "Not your notification.");
  await notifications.updateOne({ _id: doc._id }, { $set: { isRead: true } });
  res.json({ success: true });
});

router.delete("/:id", requireAuth, async (req, res) => {
  const { notifications } = await getCollections();
  const doc = await findById(notifications, req.params.id);
  if (!doc) return fail(res, 404, "Notification not found.");
  if (String(doc.userId) !== req.currentUserId) return fail(res, 403, "Not your notification.");
  await notifications.deleteOne({ _id: doc._id });
  res.json({ success: true, deleted: true });
});

export default router;
