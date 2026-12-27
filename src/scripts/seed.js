import "dotenv/config";
import { ObjectId } from "mongodb";
import { auth } from "../config/auth.js";
import { getCollections } from "../config/db.js";
import { ensureDefaultCategories } from "../modules/categories/categories.routes.js";

// Development seed — creates test accounts + sample listings in the
// configured MongoDB (MONGODB_URI / MONGODB_DB). Never run against a
// production database with real users you care about.
// Usage: npm run seed   (from app/)
const PASSWORD = process.env.SEED_PASSWORD || "Bechedaw123";

async function signUp({ name, email, role }) {
  const cols = await getCollections();
  const existing = await cols.users.findOne({ email: email.toLowerCase() });
  if (existing) {
    console.log(`exists: ${email}`);
    return existing;
  }
  const result = await auth.api.signUpEmail({
    body: { name, email, password: PASSWORD, role },
    asResponse: false,
  });
  const userId = result?.user?.id;
  console.log(`created: ${email} (${userId})`);
  if (!userId) return null;
  // Better Auth Mongo adapter stores ObjectId _id; find flexibly
  const doc =
    (ObjectId.isValid(String(userId)) ? await cols.users.findOne({ _id: new ObjectId(String(userId)) }) : null) ||
    (await cols.users.findOne({ _id: String(userId) })) ||
    (await cols.users.findOne({ email: email.toLowerCase() }));
  return doc;
}

async function setRole(email, fields) {
  const cols = await getCollections();
  const u = await cols.users.findOne({ email: email.toLowerCase() });
  if (!u) return null;
  await cols.users.updateOne({ _id: u._id }, { $set: { ...fields, updatedAt: new Date() } });
  return { ...u, ...fields };
}

async function main() {
  await ensureDefaultCategories();
  const cols = await getCollections();

  const admin = await signUp({ name: "Bechedaw Admin", email: "admin@bechedaw.test", role: "user" });
  if (admin) await setRole("admin@bechedaw.test", { role: "admin", sellerStatus: "none", isBanned: false });

  const buyer = await signUp({ name: "Demo Buyer", email: "buyer@bechedaw.test", role: "user" });
  if (buyer) await setRole("buyer@bechedaw.test", { role: "user", sellerStatus: "none", phone: "01700000000", address: "Dhaka, Bangladesh" });

  const seller = await signUp({ name: "Demo Seller", email: "seller@bechedaw.test", role: "seller" });
  const sellerDoc = await setRole("seller@bechedaw.test", {
    role: "seller",
    sellerStatus: "approved",
    phone: "01800000000",
    address: "Chattogram, Bangladesh",
    businessName: "Rasel Trading Co.",
    businessDescription: "Quality second-hand electronics and furniture, carefully checked before listing.",
  });

  // Sample approved listings (only when the seller has none yet)
  const sellerId = sellerDoc ? String(sellerDoc._id) : null;
  if (sellerId) {
    const existingCount = await cols.listings.countDocuments({ sellerId });
    if (existingCount === 0) {
      const cats = await cols.categories.find({}).toArray();
      const byName = (n) => cats.find((c) => c.name === n);
      const samples = [
        { title: "iPhone 13 — 128GB, Battery 89%", description: "Lightly used iPhone 13 in excellent condition. Face ID, True Tone all working. Box and cable included. Selling because upgraded.", price: 48500, category: "Electronics", condition: "like-new", location: "Dhaka", image: "https://images.unsplash.com/photo-1632661674596-df8be070a5c5?auto=format&fit=crop&w=900&q=60", isFeatured: true },
        { title: "Solid Wood Dining Table (6-seater)", description: "Sturdy gamari wood dining table with six chairs. Minor surface scratches, otherwise rock solid. Buyer pickup or courier.", price: 18500, category: "Furniture", condition: "used", location: "Chattogram", image: "https://images.unsplash.com/photo-1577140917170-285929fb55b7?auto=format&fit=crop&w=900&q=60", isFeatured: true },
        { title: "University Physics Textbook Set (HSC)", description: "Complete HSC physics set, 1st and 2nd paper, well-kept with margin notes. Great for admission prep.", price: 850, category: "Books", condition: "used", location: "Sylhet", image: "https://images.unsplash.com/photo-1512820790803-83ca734da794?auto=format&fit=crop&w=900&q=60", isFeatured: false },
        { title: "Samsung Refrigerator 260L — Frost Free", description: "Two-year-old frost-free fridge, cooling perfectly. Moving abroad, hence the sale. Delivery negotiable within Dhaka.", price: 32000, category: "Home Appliances", condition: "refurbished", location: "Dhaka", image: "https://images.unsplash.com/photo-1571175443880-49e1d25b2bc5?auto=format&fit=crop&w=900&q=60", isFeatured: false },
      ];
      const now = new Date();
      for (const s of samples) {
        const cat = byName(s.category);
        await cols.listings.insertOne({
          title: s.title,
          description: s.description,
          images: [s.image],
          image: s.image,
          price: s.price,
          categoryId: cat ? String(cat._id) : null,
          categoryName: s.category,
          condition: s.condition,
          location: s.location,
          sellerId,
          sellerName: sellerDoc.name,
          sellerEmail: sellerDoc.email,
          status: "approved",
          isFeatured: s.isFeatured,
          views: Math.floor(Math.random() * 200) + 20,
          createdAt: now,
          updatedAt: now,
        });
      }
      console.log(`Seeded ${samples.length} sample listings for seller`);
    }
  }

  console.log("\nSeed complete. Test credentials (password from SEED_PASSWORD or default):");
  console.log("  Admin : admin@bechedaw.test / " + PASSWORD);
  console.log("  Buyer : buyer@bechedaw.test / " + PASSWORD);
  console.log("  Seller: seller@bechedaw.test / " + PASSWORD + " (approved)");
  process.exit(0);
}

main().catch((e) => {
  console.error("Seed failed:", e?.message || e);
  process.exit(1);
});
