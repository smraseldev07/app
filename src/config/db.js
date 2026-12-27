import { MongoClient } from "mongodb";

// One reusable MongoClient for the whole process (Better Auth + APIs share it).
// Preserved from the existing project: connection promise is cached so
// concurrent first requests attach to the same attempt instead of opening
// duplicate clients, and the client is never closed per-request.
const DB_NAME = process.env.MONGODB_DB || "bechedaw";

let client = null;
let clientPromise = null;

export function getMongoClient() {
  if (client) return Promise.resolve(client);
  if (!clientPromise) {
    const fresh = new MongoClient(process.env.MONGODB_URI, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10000,
    });
    clientPromise = fresh
      .connect()
      .then((connected) => {
        client = connected;
        console.log("Connected to MongoDB");
        return connected;
      })
      .catch((err) => {
        clientPromise = null;
        throw err;
      });
  }
  return clientPromise;
}

export async function getDb() {
  const connected = await getMongoClient();
  return connected.db(DB_NAME);
}

export async function getCollections() {
  const db = await getDb();
  return {
    db,
    users: db.collection("user"), // Better Auth user collection (preserved name)
    categories: db.collection("categories"),
    listings: db.collection("listings"),
    orders: db.collection("orders"),
    payments: db.collection("payments"),
    reviews: db.collection("reviews"),
    sellerApplications: db.collection("sellerApplications"),
    notifications: db.collection("notifications"),
  };
}

export { DB_NAME };
