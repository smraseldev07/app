import express from "express";
import { getCollections } from "../../config/db.js";
import { optionalAuth } from "../../middleware/authMiddleware.js";
import { fail, escapeRegex, serializeListing, rateLimit } from "../../utils/helpers.js";

// BechaBuy Assistant — backend-only AI (Gemini key never leaves the server).
// Recommendations ALWAYS come from real approved listings in MongoDB: the
// backend searches/filters first, then (when configured) asks Gemini to
// explain/rank only that safe public data. If Gemini is missing or fails,
// a helpful rule-based reply based on the same real listings is returned.

const router = express.Router();

const STOP = new Set(["i", "need", "want", "a", "an", "the", "under", "below", "in", "at", "for", "please", "show", "me", "find", "looking", "buy", "second", "hand", "used", "new", "bdt", "taka", "tk", "around", "near", "nearby", "to", "of", "and", "with", "is", "there", "any", "good", "best", "cheap", "price"]);
const CITIES = ["Dhaka", "Chattogram", "Chittagong", "Sylhet", "Khulna", "Rajshahi", "Barishal", "Mymensingh", "Cumilla", "Narayanganj", "Gazipur", "Bogura", "Rangpur"];

function parseIntent(message, categories) {
  const text = String(message || "");
  const lower = text.toLowerCase();
  // budget: "under 30,000", "below 5000", "max 12000"
  let maxPrice = null;
  const m = text.replace(/,/g, "").match(/(?:under|below|max|upto|up to|within)\s*(\d{2,})/i);
  if (m) maxPrice = Number(m[1]);
  const location = CITIES.find((c) => lower.includes(c.toLowerCase())) || null;
  const condition = lower.includes("like new") ? "like-new" : lower.includes("refurbished") ? "refurbished" : lower.includes("brand new") || /\bnew\b/.test(lower) ? "new" : lower.includes("used") || lower.includes("second hand") || lower.includes("second-hand") ? "used" : null;
  const category = categories.find((c) => lower.includes(c.name.toLowerCase())) || null;
  const keywords = lower
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !CITIES.some((c) => c.toLowerCase() === w))
    .slice(0, 6);
  return { maxPrice, location, condition, category, keywords };
}

// Extractive fallback: if Gemini is unavailable, answer site questions from
// the Q/A pairs inside the supplied WEBSITE_CONTEXT (web/lib/ai/website-context.js).
// Returns { answer, score } — score >= 3 is a strong FAQ match.
function contextFaqAnswer(websiteContext, message) {
  if (!websiteContext) return null;
  const pairs = [];
  const re = /Q:\s*([^\n]+)\nA:\s*([\s\S]*?)(?=\nQ:|\n[A-Z][A-Z /]+:|\nCHATBOT|$)/g;
  let m;
  while ((m = re.exec(websiteContext)) !== null) {
    const answer = m[2].trim().replace(/\s+/g, " ");
    if (answer) pairs.push({ q: m[1].trim().toLowerCase(), answer });
  }
  // Signal tokens: drop question stopwords and the site name itself, which
  // appear in almost every FAQ question and would drown out the real topic
  // (e.g. "Is BechaBuy secure?" must match the "secure" question).
  const STOP_Q = new Set(["what", "is", "are", "can", "do", "does", "how", "the", "a", "an", "i", "you", "we", "it", "on", "in", "of", "to", "bechedaw", "bechabuy", "com", "need", "want", "looking", "find", "please"]);
  const tokens = [...new Set(message.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP_Q.has(w)))];
  if (!tokens.length) {
    // Pure site-name question, e.g. "What is BechaBuy?" → first FAQ answer.
    const first = pairs.find((p) => p.q.includes("bechabuy") || p.q.includes("bechedaw"));
    if (first) return { answer: first.answer, score: 3 };
  }
  let best = null;
  let bestScore = 0;
  for (const p of pairs) {
    const score = tokens.filter((t) => p.q.includes(t)).length;
    if (score > bestScore) {
      bestScore = score;
      best = p.answer;
    }
  }
  // Pricing/fee questions: quote the context's PRICING AND FEES section verbatim.
  // (Checked first — generic tokens like "platform" would otherwise hijack it.)
  if (/fee|commission|charge|subscription|pricing|plan cost|how much.*cost/.test(message.toLowerCase())) {
    const pricing = websiteContext.match(/PRICING AND FEES:\s*([\s\S]*?)(?=\nFREQUENTLY ASKED)/);
    if (pricing) return { answer: pricing[1].trim().replace(/\s+/g, " "), score: 3 };
  }
  // Any matched signal token (e.g. "secure", "reviews") is a strong match.
  if (bestScore >= 1) return { answer: best, score: bestScore + 2 };
  return null;
}

function faqReply(lower) {
  if (/sell|seller|listing|become a seller/.test(lower)) return "To sell on BechaBuy: create an account, choose \"Sell\", and submit your seller application with business details and NID/document. After an admin approves you, listings you create start as pending and go public once approved. See Become a Seller in the menu.";
  if (/pay|stripe|checkout|payment/.test(lower)) return "Payments are completed securely with Stripe Checkout. When you click Buy Now, the price is always taken from the listing in our database — never typed in by the browser. After checkout returns, our server re-verifies the paid session with Stripe before marking your order paid. You can retry verification safely; it never double-charges.";
  if (/review|rating/.test(lower)) return "You can leave a 1–5 star review only after your order is delivered, and only once per order. Open Dashboard → My Orders → order details to review a delivered purchase.";
  if (/ship|deliver|delivery/.test(lower)) return "After payment is verified, your order is confirmed. The seller marks it shipped, and you confirm delivery from My Orders. Only then can you leave a review.";
  if (/account|register|sign up|login/.test(lower)) return "Register with name, email and a password (6+ characters, upper + lower case). Choose Buy for a buyer account (active immediately) or Sell to apply as a seller (needs admin approval before listing).";
  return null;
}

async function callGemini({ message, listings, categories, websiteContext }) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY;
  if (!apiKey) return null;
  const model = process.env.GEMINI_MODEL || "gemini-2.0-flash";
  const publicListings = listings.map((l) => ({
    id: l.id, title: l.title, description: String(l.description || "").slice(0, 200),
    price: l.price, category: l.categoryName, condition: l.condition, location: l.location, views: l.views,
  }));
  const prompt = [
    "You are BechaBuy Assistant, the shopping assistant for BechaBuy, a community buy & sell marketplace in Bangladesh.",
    "Answer helpfully and concisely. You may ONLY recommend products from the LISTINGS JSON below — never invent products, prices or availability.",
    "If no listing matches, say so honestly and suggest browsing categories or adjusting budget/location.",
    "Explain conditions (new / like-new / used / refurbished) and pricing when relevant. Prices are in BDT.",
    `Categories on the platform: ${categories.map((c) => c.name).join(", ")}.`,
    websiteContext
      ? [
          "WEBSITE CONTEXT (official public information about BechaBuy supplied by the frontend — use it to answer questions about the website, roles, features, fees, buying/selling steps and FAQs, and follow its behavior instructions):",
          websiteContext,
          "Note on listings: the LISTINGS JSON below is the result of a real approved-listings search performed by the platform for this conversation, so you MAY reference those specific listings, prices and availability. Everything else must follow the WEBSITE CONTEXT above.",
        ].join("\n")
      : "",
    `LISTINGS: ${JSON.stringify(publicListings)}`,
    `User message: ${JSON.stringify(String(message).slice(0, 500))}`,
  ].filter(Boolean).join("\n");
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 700 },
      }),
    }
  );
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
  return text || null;
}

router.post("/chat", optionalAuth, rateLimit({ max: 20, windowMs: 60000, keyPrefix: "ai" }), async (req, res) => {
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message) return fail(res, 400, "Please describe what you are looking for.");
  // Public website context from web/lib/ai/website-context.js — used only as
  // Gemini prompt context for site questions; never trusted for listings,
  // prices or account data (those always come from MongoDB/Stripe below).
  const websiteContext =
    typeof req.body?.websiteContext === "string" && req.body.websiteContext.trim()
      ? req.body.websiteContext.slice(0, 8000)
      : null;
  const cols = await getCollections();
  const categories = await cols.categories.find({ isActive: { $ne: false } }).toArray();
  const intent = parseIntent(message, categories);

  const filter = { status: { $in: ["approved", "active"] } };
  if (intent.maxPrice) filter.price = { $lte: intent.maxPrice };
  if (intent.location) filter.location = new RegExp(escapeRegex(intent.location), "i");
  if (intent.condition) filter.condition = intent.condition;
  if (intent.category) filter.categoryId = String(intent.category._id);
  if (intent.keywords.length) {
    const rx = new RegExp(intent.keywords.map(escapeRegex).join("|"), "i");
    filter.$or = [{ title: rx }, { name: rx }, { description: rx }];
  }
  let docs = await cols.listings.find(filter).sort({ views: -1, createdAt: -1 }).limit(6).toArray();
  if (docs.length === 0 && (intent.condition || intent.location || intent.maxPrice)) {
    // Relax condition/location, keep budget+keywords — still real DB data only.
    const relaxed = { status: { $in: ["approved", "active"] } };
    if (intent.maxPrice) relaxed.price = { $lte: intent.maxPrice };
    if (intent.category) relaxed.categoryId = String(intent.category._id);
    if (intent.keywords.length) {
      const rx = new RegExp(intent.keywords.map(escapeRegex).join("|"), "i");
      relaxed.$or = [{ title: rx }, { name: rx }, { description: rx }];
    }
    docs = await cols.listings.find(relaxed).sort({ views: -1, createdAt: -1 }).limit(6).toArray();
  }

  let listings = docs.map((d) => serializeListing(d));
  const lower = message.toLowerCase();
  const faq = faqReply(lower);

  let reply = null;
  let source = "rules";
  try {
    reply = await callGemini({ message, listings, categories, websiteContext });
    if (reply) source = "gemini";
  } catch (e) {
    console.warn("Gemini call failed, using fallback:", e?.message);
  }

  if (!reply) {
    const contextMatch = contextFaqAnswer(websiteContext, message);
    const contextAnswer = contextMatch?.answer || null;
    const strongContext = Boolean(contextMatch && contextMatch.score >= 3);
    if (strongContext) {
      // Site/how-to question (e.g. "What is BechaBuy?", "How do I sell?") —
      // answer from the official context / operational FAQ and don't attach
      // spurious keyword-matched listing cards.
      reply = faq || contextAnswer;
      listings = [];
    } else if (faq && listings.length === 0) {
      reply = faq;
    } else if (contextAnswer && listings.length === 0) {
      reply = contextAnswer;
    } else if (listings.length) {
      const bits = listings.slice(0, 3).map((l) => `"${l.title}" (${l.condition}, ${l.location || "location n/a"}) for BDT ${Number(l.price).toLocaleString()}`);
      reply = `I found ${listings.length} matching listing${listings.length === 1 ? "" : "s"} from real sellers on BechaBuy: ${bits.join("; ")}. Open a listing below to see photos and seller details before buying. ` +
        (faq ? `\n\n${faq}` : intent.maxPrice ? `These are within your budget of BDT ${intent.maxPrice.toLocaleString()}.` : "Tip: like-new and refurbished items often give the best value — check condition labels on each card.");
    } else {
      reply = faq || contextAnswer || "I couldn't find an approved listing matching that right now — I won't invent products or prices. Try a broader search (fewer words), a different location, or browse Categories. New listings are added by approved sellers every day.";
    }
  }

  res.json({ success: true, reply, listings, source, intent: { maxPrice: intent.maxPrice, location: intent.location, condition: intent.condition, category: intent.category?.name || null, keywords: intent.keywords } });
});

router.get("/suggestions", async (req, res) => {
  const cols = await getCollections();
  const docs = await cols.listings.find({ status: { $in: ["approved", "active"] } }).sort({ views: -1 }).limit(6).toArray();
  res.json({ success: true, listings: docs.map((d) => serializeListing(d)) });
});

export default router;
