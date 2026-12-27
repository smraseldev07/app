import { createRemoteJWKSet, jwtVerify } from "jose";
import { getCollections } from "../config/db.js";
import { fail, serializeUser, findUserById, normalizeRole } from "../utils/helpers.js";

// Verify the Better Auth JWT (issued by the jwt() plugin on this same server,
// exposed at /api/auth/jwks) and load the trusted user from MongoDB.
// Role/sellerStatus ALWAYS come from the database document, never the token
// payload alone and never the frontend. This is the preserved, working
// verification approach from the existing project — strengthened with
// isBanned enforcement.
// JWKS verification must work in deployment even if BETTER_AUTH_URL is
// misconfigured (a very common cause of "login works, then Unauthorized":
// BETTER_AUTH_URL left as http://localhost:8000 on the deployed server, so
// JWKS is fetched from a non-existent localhost and every verification
// fails). We therefore try, in order:
//   1. the actual public origin of THIS request (x-forwarded-host/proto or
//      Host header) — always correct wherever the API is hosted;
//   2. BETTER_AUTH_URL from the environment;
//   3. localhost dev fallback.
// The token's signature still has to verify against a real JWKS — this only
// widens WHERE we fetch the public keys from, never trusts payloads.
const jwksCache = new Map();
function getJwks(baseUrl) {
  if (!jwksCache.has(baseUrl)) {
    jwksCache.set(baseUrl, createRemoteJWKSet(new URL(`${baseUrl}/api/auth/jwks`)));
  }
  return jwksCache.get(baseUrl);
}

export function candidateBaseUrls(req) {
  const bases = [];
  const push = (u) => {
    if (!u) return;
    const normalized = String(u).trim().replace(/\/$/, "");
    if (normalized && !bases.includes(normalized)) bases.push(normalized);
  };
  const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host;
  if (host) {
    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
    push(`${proto}://${String(host).split(",")[0].trim()}`);
  }
  push(process.env.BETTER_AUTH_URL);
  push(`http://localhost:${process.env.PORT || 8000}`);
  return bases;
}

async function verifyToken(token, req) {
  const bases = candidateBaseUrls(req);
  let lastError = null;
  for (const base of bases) {
    try {
      return await jwtVerify(token, getJwks(base));
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) {
    const reason = lastError.code === "ERR_JWKS_NO_MATCHING_KEY" ? "no matching JWKS key"
      : lastError.code ? String(lastError.code)
      : lastError.message?.slice(0, 120);
    console.warn(`[auth] JWT verification failed (tried ${bases.join(", ")}): ${reason}. If this is production, check BETTER_AUTH_URL points at the deployed API URL.`);
  }
  throw lastError || new Error("JWT verification failed");
}

async function loadUserFromToken(req) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (!/^Bearer$/i.test(scheme || "") || !token) return null;
  const { payload } = await verifyToken(token, req);
  const userId = payload.sub || payload.id;
  const { users } = await getCollections();
  const doc = await findUserById(users, userId);
  return doc;
}

export async function requireAuth(req, res, next) {
  try {
    const doc = await loadUserFromToken(req);
    if (!doc) return fail(res, 401, "Unauthorized. Please log in again.");
    const user = serializeUser(doc);
    if (user.isBanned) return fail(res, 403, "This account has been banned. Contact support.");
    req.currentUser = user;
    req.currentUserId = String(doc._id);
    next();
  } catch {
    return fail(res, 401, "Unauthorized. Please log in again.");
  }
}

// Optional auth: attaches user when a valid token is present, never rejects.
export async function optionalAuth(req, res, next) {
  try {
    const doc = await loadUserFromToken(req);
    if (doc) {
      const user = serializeUser(doc);
      if (!user.isBanned) {
        req.currentUser = user;
        req.currentUserId = String(doc._id);
      }
    }
  } catch {
    /* treat as guest */
  }
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.currentUser) return fail(res, 401, "Unauthorized. Please log in again.");
    if (!roles.includes(req.currentUser.role)) {
      return fail(res, 403, "Forbidden. Your account role cannot do this.");
    }
    next();
  };
}

export const requireAdmin = requireRole("admin");
export const requireUser = requireAuth; // any authenticated user (buyer or seller-as-buyer)

// Only sellers whose application was approved may use seller-only APIs.
export function requireApprovedSeller(req, res, next) {
  if (!req.currentUser) return fail(res, 401, "Unauthorized. Please log in again.");
  if (req.currentUser.role !== "seller") return fail(res, 403, "Only sellers can do this.");
  if (req.currentUser.sellerStatus !== "approved") {
    return fail(res, 403, "Your seller application is not approved yet. You cannot create listings until an admin approves you.");
  }
  next();
}

export function requireSeller(req, res, next) {
  if (!req.currentUser) return fail(res, 401, "Unauthorized. Please log in again.");
  if (req.currentUser.role !== "seller") return fail(res, 403, "Only sellers can do this.");
  next();
}

export { normalizeRole };
