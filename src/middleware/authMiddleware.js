import { createRemoteJWKSet, jwtVerify } from "jose";
import { getCollections } from "../config/db.js";
import { fail, serializeUser, findUserById, normalizeRole } from "../utils/helpers.js";

// Verify the Better Auth JWT (issued by the jwt() plugin on this same server,
// exposed at /api/auth/jwks) and load the trusted user from MongoDB.
// Role/sellerStatus ALWAYS come from the database document, never the token
// payload alone and never the frontend. This is the preserved, working
// verification approach from the existing project — strengthened with
// isBanned enforcement.
const AUTH_BASE_URL = (process.env.BETTER_AUTH_URL || "http://localhost:8000").replace(/\/$/, "");
const jwks = createRemoteJWKSet(new URL(`${AUTH_BASE_URL}/api/auth/jwks`));

async function loadUserFromToken(req) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (!/^Bearer$/i.test(scheme || "") || !token) return null;
  const { payload } = await jwtVerify(token, jwks);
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
