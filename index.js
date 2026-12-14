import express from "express";
import cors from "cors";
import { MongoClient, ObjectId, ServerApiVersion } from "mongodb";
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
