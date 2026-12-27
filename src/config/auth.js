import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { getMongoClient, getDb, DB_NAME } from "./db.js";

// Better Auth runs on the Express server (mounted at /api/auth).
// Preserved from the existing project: Mongo adapter + jwt() plugin, so the
// Express backend verifies real signed JWTs against /api/auth/jwks.
// Roles for BechaBuy: "user" (buyer), "seller", "admin". Legacy "vendor"
// documents are normalised to "seller" by the API layer (serializeUser).
const client = await getMongoClient();
const db = await getDb();

const ALLOWED_ROLES = ["user", "seller"];

function trustedOrigins() {
  const list = new Set([
    "http://localhost:3000",
    "https://web-phi-bice-5a53qyn7ig.vercel.app",
    // Vercel preview/production deployment domains (Better Auth wildcard).
    "https://*.vercel.app",
  ]);
  const fromEnv = (process.env.CLIENT_URL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  fromEnv.forEach((u) => list.add(u.replace(/\/$/, "")));
  return [...list];
}

export const auth = betterAuth({
  appName: "BechaBuy",
  baseURL: process.env.BETTER_AUTH_URL || "http://localhost:8000",
  database: mongodbAdapter(db, { client }),
  trustedOrigins: trustedOrigins(),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 6,
    maxPasswordLength: 128,
  },
  advanced: {
    defaultCookieAttributes: {
      sameSite: "none",
      secure: true,
    },
  },
  socialProviders:
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          },
        }
      : undefined,
  user: {
    additionalFields: {
      role: { type: "string", required: false, defaultValue: "user" },
      sellerStatus: { type: "string", required: false, defaultValue: "none", input: false },
      phone: { type: "string", required: false, input: false },
      address: { type: "string", required: false, input: false },
      businessName: { type: "string", required: false, input: false },
      businessDescription: { type: "string", required: false, input: false },
      isBanned: { type: "boolean", required: false, defaultValue: false, input: false },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          let role = ALLOWED_ROLES.includes(user.role) ? user.role : "user";
          if (user.role === "vendor") role = "seller"; // legacy compatibility
          return {
            data: {
              ...user,
              role,
              sellerStatus: role === "seller" ? "pending" : "none",
              isBanned: false,
              wishlist: [],
            },
          };
        },
      },
      update: {
        before: async (user) => {
          // Clients must never change role / sellerStatus / ban via profile updates.
          const { role, sellerStatus, isBanned, premium, ...rest } = user ?? {};
          return { data: rest };
        },
      },
    },
  },
  plugins: [jwt()],
  // No session cookieCache: role/sellerStatus must always be read fresh from
  // MongoDB so admin approvals/promotions take effect immediately.
});

export const authDb = db;
export { DB_NAME };
