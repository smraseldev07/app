import express from "express";
import { getCollections } from "../../config/db.js";
import { requireAuth, requireAdmin } from "../../middleware/authMiddleware.js";
import { fail, toClientDoc, findById } from "../../utils/helpers.js";

export const DEFAULT_CATEGORIES = [
  { name: "Electronics", description: "Phones, laptops, TVs and gadgets", image: "https://images.unsplash.com/photo-1498049794561-7780e7231661?auto=format&fit=crop&w=800&q=60" },
  { name: "Furniture", description: "Sofas, tables, beds and chairs", image: "https://images.unsplash.com/photo-1555041469-a586c61ea9bc?auto=format&fit=crop&w=800&q=60" },
  { name: "Vehicles", description: "Cars, bikes and spare parts", image: "https://images.unsplash.com/photo-1494976388531-d1058494cdd8?auto=format&fit=crop&w=800&q=60" },
  { name: "Books", description: "Textbooks, novels and comics", image: "https://images.unsplash.com/photo-1512820790803-83ca734da794?auto=format&fit=crop&w=800&q=60" },
  { name: "Fashion", description: "Clothes, shoes and accessories", image: "https://images.unsplash.com/photo-1441986300917-64674bd600d8?auto=format&fit=crop&w=800&q=60" },
  { name: "Home Appliances", description: "Fridges, washers, fans and more", image: "https://images.unsplash.com/photo-1556911220-bff31c812dba?auto=format&fit=crop&w=800&q=60" },
  { name: "Sports & Fitness", description: "Bikes, dumbbells and gear", image: "https://images.unsplash.com/photo-1571019613454-1cb2f99b2d8b?auto=format&fit=crop&w=800&q=60" },
  { name: "Gaming", description: "Consoles, games and accessories", image: "https://images.unsplash.com/photo-1606144042614-b2417e99c4e3?auto=format&fit=crop&w=800&q=60" },
];

export async function ensureDefaultCategories() {
  const { categories } = await getCollections();
  const count = await categories.countDocuments({});
  if (count === 0) {
    const now = new Date();
    await categories.insertMany(DEFAULT_CATEGORIES.map((c) => ({ ...c, isActive: true, createdAt: now, updatedAt: now })));
    console.log("Seeded default categories");
  }
}

const router = express.Router();

router.get("/", async (req, res) => {
  const { categories } = await getCollections();
  const filter = req.query.includeInactive === "true" ? {} : { isActive: { $ne: false } };
  const docs = await categories.find(filter).sort({ name: 1 }).toArray();
  // Attach listing counts for the homepage / categories page
  const { listings } = await getCollections();
  const enriched = await Promise.all(
    docs.map(async (c) => ({
      ...toClientDoc(c),
      listingCount: await listings.countDocuments({
        categoryId: String(c._id),
        status: { $in: ["approved", "active"] },
      }),
    }))
  );
  res.json({ success: true, categories: enriched });
});

router.get("/:id", async (req, res) => {
  const { categories } = await getCollections();
  const doc = await findById(categories, req.params.id);
  if (!doc) return fail(res, 404, "Category not found.");
  res.json({ success: true, category: toClientDoc(doc) });
});

router.post("/", requireAuth, requireAdmin, async (req, res) => {
  const { categories } = await getCollections();
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name) return fail(res, 400, "Category name is required.");
  const existing = await categories.findOne({ name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") });
  if (existing) return fail(res, 409, "A category with this name already exists.");
  const now = new Date();
  const doc = {
    name,
    description: typeof req.body.description === "string" ? req.body.description.trim() : "",
    image: typeof req.body.image === "string" ? req.body.image.trim() : "",
    isActive: req.body.isActive !== false,
    createdAt: now,
    updatedAt: now,
  };
  const r = await categories.insertOne(doc);
  res.status(201).json({ success: true, category: toClientDoc({ ...doc, _id: r.insertedId }) });
});

router.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { categories } = await getCollections();
  const doc = await findById(categories, req.params.id);
  if (!doc) return fail(res, 404, "Category not found.");
  const allowed = {};
  if (typeof req.body?.name === "string" && req.body.name.trim()) allowed.name = req.body.name.trim();
  if (typeof req.body?.description === "string") allowed.description = req.body.description.trim();
  if (typeof req.body?.image === "string") allowed.image = req.body.image.trim();
  if (typeof req.body?.isActive === "boolean") allowed.isActive = req.body.isActive;
  if (!Object.keys(allowed).length) return fail(res, 400, "Nothing to update.");
  allowed.updatedAt = new Date();
  await categories.updateOne({ _id: doc._id }, { $set: allowed });
  res.json({ success: true, category: toClientDoc(await findById(categories, doc._id)) });
});

router.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { categories, listings } = await getCollections();
  const doc = await findById(categories, req.params.id);
  if (!doc) return fail(res, 404, "Category not found.");
  const referencing = await listings.countDocuments({ categoryId: String(doc._id) });
  if (referencing > 0) {
    return fail(res, 409, `This category is still used by ${referencing} listing(s). Reassign or remove those listings first, or deactivate the category instead.`);
  }
  await categories.deleteOne({ _id: doc._id });
  res.json({ success: true, deleted: true });
});

export default router;
