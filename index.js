import express from "express";
import cors from "cors";
import { MongoClient, ObjectId, ServerApiVersion } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import "dotenv/config";

const app = express();
const port = process.env.PORT || 8000;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";

// ---------- MongoDB ----------
// The client and the server use the SAME database:
// Better Auth (in the Next.js client) writes users, this server reads them.
const client = new MongoClient(process.env.MONGODB_URI || "mongodb://127.0.0.1:27017", {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: false,
    deprecationErrors: true,
  },
});

const db = client.db(process.env.DB_NAME || "pizzahub");
const usersCollection = db.collection("users");
const sessionsCollection = db.collection("session"); // managed by Better Auth
const menuItemsCollection = db.collection("menuItems");
const ordersCollection = db.collection("orders");
const transactionsCollection = db.collection("transactions");

// Connect only once and reuse the same promise (important on Vercel)
let connectPromise = null;

const connectDB = () => {
  if (!connectPromise) {
    connectPromise = (async () => {
      await client.connect();
      await createIndexes();
      console.log("Connected to MongoDB");
    })().catch((error) => {
      connectPromise = null; // allow a retry on the next request
      throw error;
    });
  }
  return connectPromise;
};

// Creating an index that already exists does nothing, so this is safe to run every start
const createIndexes = async () => {
  await transactionsCollection.createIndex(
    { stripeSessionId: 1 },
    { unique: true, sparse: true }
  );
  await menuItemsCollection.createIndex({ status: 1, category: 1 });
  await menuItemsCollection.createIndex({ itemName: "text" });
  await menuItemsCollection.createIndex({ vendorId: 1 });
  await ordersCollection.createIndex({ customerId: 1 });
  await ordersCollection.createIndex({ vendorId: 1 });
};

// ---------- Middlewares ----------
app.use(cors({ origin: [CLIENT_URL], credentials: true }));
app.use(express.json());

// Make sure the database is connected before any route runs
app.use(async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (error) {
    console.error("MongoDB connection error:", error.message);
    res.status(500).send({ message: "Database connection failed" });
  }
});

// ---------- Helpers ----------
// Check if a string is a valid MongoDB ObjectId
const isValidId = (id) => typeof id === "string" && ObjectId.isValid(id) && String(new ObjectId(id)) === id;

// ---------- JWT Verification ----------
// Better Auth (client) signs the JWT and publishes its public keys at /api/auth/jwks.
// createRemoteJWKSet caches the keys, so we create it ONCE (not on every request).
const JWKS = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`));

// verifyToken:
// 1. reads "Authorization: Bearer <token>"
// 2. verifies the signature + expiry with the JWKS (401 if missing/invalid/expired)
// 3. loads the REAL user from the database (role/blocked may have changed since login)
const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).send({ message: "Unauthorized: no token provided" });
  }

  const token = authHeader.split(" ")[1];
  let payload;
  try {
    const result = await jwtVerify(token, JWKS, {
      issuer: CLIENT_URL,
      audience: CLIENT_URL,
    });
    payload = result.payload;
  } catch (error) {
    return res.status(401).send({ message: "Unauthorized: invalid or expired token" });
  }

  try {
    const userId = payload.sub || payload.id;
    if (!isValidId(userId)) {
      return res.status(401).send({ message: "Unauthorized: invalid token subject" });
    }

    const user = await usersCollection.findOne({ _id: new ObjectId(userId) });
    if (!user) {
      return res.status(401).send({ message: "Unauthorized: user not found" });
    }

    // Blocked users cannot use any protected API
    if (user.isBlocked === true) {
      return res.status(403).send({ message: "Your account is blocked", blocked: true });
    }

    req.user = user; // the database user, never the token alone
    next();
  } catch (error) {
    res.status(500).send({ message: "Failed to verify user" });
  }
};

// ---------- Role Middlewares ----------
// Always use AFTER verifyToken. Each one returns 403 if the role is wrong.
const verifyRole = (role) => (req, res, next) => {
  if (req.user?.role !== role) {
    return res.status(403).send({ message: `Forbidden: ${role} access only` });
  }
  next();
};

const verifyAdmin = verifyRole("admin");
const verifyVendor = verifyRole("vendor");
const verifyCustomer = verifyRole("customer");

// ---------- Health Check ----------
app.get("/", (req, res) => {
  res.send({ message: "PizzaHub server is running 🍕" });
});

// ---------- Start Server ----------
// On Vercel the app is exported as a serverless function, so we only listen locally
if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => {
    console.log(`PizzaHub server running on port ${port}`);
  });
}

export default app;
