import express from "express";
import { ObjectId } from "mongodb";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin } from "../../middleware/authMiddleware.js";
import { fail, parsePaging, pagingMeta, findById, toClientDoc, createNotification, serializeUser } from "../../utils/helpers.js";

const router = express.Router();

function serializeApp(a) {
  return { ...toClientDoc(a), userId: String(a.userId) };
}

router.post("/", requireAuth, async (req, res) => {
  const cols = await getCollections();
  const businessName = typeof req.body?.businessName === "string" ? req.body.businessName.trim() : "";
  const businessDescription = typeof req.body?.businessDescription === "string" ? req.body.businessDescription.trim() : "";
  const nidOrDocument = typeof req.body?.nidOrDocument === "string" ? req.body.nidOrDocument.trim() : "";
  if (!businessName) return fail(res, 400, "Business name is required.");
  if (!businessDescription) return fail(res, 400, "Business description is required.");
  if (!nidOrDocument) return fail(res, 400, "NID / document (upload or URL) is required.");
  if (req.currentUser.role === "admin") return fail(res, 400, "Admins cannot apply to be sellers.");
  const pending = await cols.sellerApplications.findOne({ userId: req.currentUserId, status: "pending" });
  if (pending) return fail(res, 409, "You already have a pending seller application.");
  if (req.currentUser.role === "seller" && req.currentUser.sellerStatus === "approved") {
    return fail(res, 409, "You are already an approved seller.");
  }
  const doc = {
    userId: req.currentUserId,
    userName: req.currentUser.name,
    userEmail: req.currentUser.email,
    businessName,
    businessDescription,
    nidOrDocument,
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    createdAt: new Date(),
  };
  const r = await cols.sellerApplications.insertOne(doc);
  // A pending applicant who registered as a buyer becomes a pending seller
  // only on approval; keep role as-is until then, but record intent.
  res.status(201).json({ success: true, application: serializeApp({ ...doc, _id: r.insertedId }) });
});

router.get("/me", requireAuth, async (req, res) => {
  const { sellerApplications } = await getCollections();
  const doc = await sellerApplications.find({ userId: req.currentUserId }).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, applications: doc.map(serializeApp), application: doc[0] ? serializeApp(doc[0]) : null });
});

router.get("/admin/all", requireAuth, requireAdmin, async (req, res) => {
  const { sellerApplications } = await getCollections();
  const { page, limit, skip } = parsePaging(req, 20);
  const filter = {};
  if (["pending", "approved", "rejected"].includes(req.query.status)) filter.status = req.query.status;
  const [docs, total] = await Promise.all([
    sellerApplications.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    sellerApplications.countDocuments(filter),
  ]);
  res.json({ success: true, applications: docs.map(serializeApp), ...pagingMeta(total, page, limit) });
});

router.patch("/admin/:id/review", requireAuth, requireAdmin, async (req, res) => {
  const cols = await getCollections();
  const status = req.body?.status;
  if (!["approved", "rejected"].includes(status)) return fail(res, 400, 'Status must be "approved" or "rejected".');
  const appDoc = await findById(cols.sellerApplications, req.params.id);
  if (!appDoc) return fail(res, 404, "Seller application not found.");
  if (appDoc.status !== "pending") return fail(res, 400, "This application has already been reviewed.");
  const now = new Date();
  await cols.sellerApplications.updateOne(
    { _id: appDoc._id },
    { $set: { status, reviewedBy: req.currentUserId, reviewedAt: now, updatedAt: now } }
  );
  const user = await cols.users.findOne({ _id: new ObjectId(String(appDoc.userId)) }).catch(() => null)
    || await cols.users.findOne({ _id: String(appDoc.userId) });
  if (user) {
    if (status === "approved") {
      await cols.users.updateOne(
        { _id: user._id },
        { $set: { role: "seller", sellerStatus: "approved", businessName: appDoc.businessName, businessDescription: appDoc.businessDescription, updatedAt: now } }
      );
    } else {
      // Rejected: user remains a buyer (unless they registered as seller, then stay seller/pending-rejected)
      const currentRole = user.role === "vendor" ? "seller" : user.role;
      await cols.users.updateOne(
        { _id: user._id },
        { $set: { sellerStatus: currentRole === "seller" ? "rejected" : "none", updatedAt: now } }
      );
    }
  }
  await createNotification(cols, {
    userId: appDoc.userId, type: "sellerApplication",
    title: status === "approved" ? "Seller application approved" : "Seller application rejected",
    message: status === "approved"
      ? `Congratulations — "${appDoc.businessName}" is now an approved seller on Bechedaw.com. You can create listings.`
      : `Your seller application for "${appDoc.businessName}" was rejected. You remain a buyer and can re-apply.`,
    link: status === "approved" ? "/dashboard/seller" : "/become-seller",
  });
  res.json({ success: true, application: serializeApp(await findById(cols.sellerApplications, appDoc._id)) });
});

export default router;
export { serializeUser };
