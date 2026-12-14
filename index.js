import express from "express";
import cors from "cors";
import { MongoClient, ObjectId, ServerApiVersion } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Stripe from "stripe";
import "dotenv/config";

const app = express();
const port = process.env.PORT || 8000;
// Required settings. Fail fast with a clear message instead of silently using a wrong default.
const REQUIRED_ENV = ["MONGODB_URI", "CLIENT_URL"];
const missingEnv = REQUIRED_ENV.filter((name) => !process.env[name]);
if (missingEnv.length) {
  throw new Error(`Missing environment variables: ${missingEnv.join(", ")} (see .env.example)`);
}
// No trailing slash, so `${CLIENT_URL}/api/auth/jwks` and the JWT issuer always match
const CLIENT_URL = process.env.CLIENT_URL.replace(/\/+$/, "");

// ---------- Stripe ----------
// Only created when a key exists, so the server still starts without Stripe configured
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// ---------- MongoDB ----------
// The client and the server use the SAME database:
// Better Auth (in the Next.js client) writes users, this server reads them.
const client = new MongoClient(process.env.MONGODB_URI, {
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

// ---------- Stripe Webhook ----------
// MUST be declared BEFORE express.json(): Stripe needs the raw body to verify the signature.
// Premium is activated ONLY here (never from the success page redirect).
app.post("/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).send({ message: "Stripe webhook is not configured" });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    console.error("Webhook signature verification failed:", error.message);
    return res.status(400).send({ message: "Invalid webhook signature" });
  }

  try {
    await connectDB();

    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object);
        break;
      case "checkout.session.expired":
        await handleCheckoutExpired(event.data.object);
        break;
      case "invoice.paid":
        await handleInvoicePaid(event.data.object);
        break;
      case "invoice.payment_failed":
        await handleInvoiceFailed(event.data.object);
        break;
      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object);
        break;
      default:
        break; // ignore other events
    }

    res.status(200).send({ received: true });
  } catch (error) {
    // 500 makes Stripe retry the event later, so a premium activation is never lost
    console.error(`Webhook handler error (${event.type}):`, error.message);
    res.status(500).send({ message: "Webhook handler failed" });
  }
});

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

// ---------- Constants ----------
const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

// ---------- Helpers ----------
// Check if a string is a valid MongoDB ObjectId
const isValidId = (id) =>
  typeof id === "string" && ObjectId.isValid(id) && String(new ObjectId(id)) === id;

// Escape user input before using it inside a RegExp
const escapeRegex = (text = "") => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// "premium" only counts while it has not expired
const getEffectivePlan = (user) => {
  if (
    user?.subscriptionPlan === "premium" &&
    user.subscriptionExpiresAt &&
    new Date(user.subscriptionExpiresAt) > new Date()
  ) {
    return "premium";
  }
  return "free";
};

// Aggregation stages that attach fresh vendor info (+ isPremium) to menu items
const vendorLookupStages = () => [
  {
    $lookup: {
      from: "users",
      localField: "vendorId",
      foreignField: "_id",
      as: "vendorDoc",
    },
  },
  { $unwind: { path: "$vendorDoc", preserveNullAndEmptyArrays: true } },
  {
    $addFields: {
      vendor: {
        _id: "$vendorId",
        name: { $ifNull: ["$vendorDoc.name", "$vendor.name"] },
        businessName: { $ifNull: ["$vendorDoc.businessName", "$vendor.businessName"] },
        image: { $ifNull: ["$vendorDoc.image", "$vendor.image"] },
        isPremium: {
          $and: [
            { $eq: ["$vendorDoc.subscriptionPlan", "premium"] },
            { $gt: ["$vendorDoc.subscriptionExpiresAt", new Date()] },
          ],
        },
      },
    },
  },
  { $project: { vendorDoc: 0 } },
];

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

// ---------- Public Menu Item APIs ----------
// GET /menu-items?search=&category=&location=&sort=price_asc|price_desc|newest&page=1&limit=9
app.get("/menu-items", async (req, res) => {
  try {
    const { search = "", category = "", location = "", sort = "newest" } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 9, 1), 50);

    // Customers only ever see approved + available items
    const query = { status: "approved", isAvailable: true };
    if (search.trim()) {
      query.itemName = { $regex: escapeRegex(search.trim()), $options: "i" };
    }
    if (category && CATEGORIES.includes(category)) query.category = category;
    if (location.trim()) {
      query.location = { $regex: `^${escapeRegex(location.trim())}$`, $options: "i" };
    }

    let sortStage = { "vendor.isPremium": -1, createdAt: -1, _id: -1 }; // newest (premium featured first)
    if (sort === "price_asc") sortStage = { price: 1, _id: 1 };
    if (sort === "price_desc") sortStage = { price: -1, _id: 1 };

    const total = await menuItemsCollection.countDocuments(query);
    const items = await menuItemsCollection
      .aggregate([
        { $match: query },
        ...vendorLookupStages(),
        { $sort: sortStage },
        { $skip: (page - 1) * limit },
        { $limit: limit },
      ])
      .toArray();

    res.send({ items, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  } catch (error) {
    res.status(500).send({ message: "Failed to load menu items" });
  }
});

// GET /menu-items/featured -> approved items, premium vendors first
app.get("/menu-items/featured", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 8, 6), 12);
    const items = await menuItemsCollection
      .aggregate([
        { $match: { status: "approved", isAvailable: true } },
        ...vendorLookupStages(),
        { $sort: { "vendor.isPremium": -1, createdAt: -1 } },
        { $limit: limit },
      ])
      .toArray();
    res.send(items);
  } catch (error) {
    res.status(500).send({ message: "Failed to load featured items" });
  }
});

// GET /locations -> distinct locations of approved items (for the filter dropdown)
app.get("/locations", async (req, res) => {
  try {
    const locations = await menuItemsCollection.distinct("location", {
      status: "approved",
      isAvailable: true,
    });
    res.send(locations.filter(Boolean).sort());
  } catch (error) {
    res.status(500).send({ message: "Failed to load locations" });
  }
});

// GET /menu-items/:id -> item details (private: requires login)
app.get("/menu-items/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return res.status(400).send({ message: "Invalid item id" });
    }

    const [item] = await menuItemsCollection
      .aggregate([{ $match: { _id: new ObjectId(id) } }, ...vendorLookupStages()])
      .toArray();
    if (!item) {
      return res.status(404).send({ message: "Item not found" });
    }

    // Unapproved / unavailable items are only visible to their vendor or an admin
    const isOwner = item.vendorId.equals(req.user._id);
    const isAdmin = req.user.role === "admin";
    const isPublic = item.status === "approved" && item.isAvailable;
    if (!isPublic && !isOwner && !isAdmin) {
      return res.status(404).send({ message: "Item not found" });
    }

    res.send(item);
  } catch (error) {
    res.status(500).send({ message: "Failed to load item" });
  }
});

// ---------- Profile APIs (any logged-in user) ----------
// Never send internal Stripe ids to the browser
const publicUser = (user) => {
  const { stripeCustomerId, stripeSubscriptionId, ...rest } = user;
  return { ...rest, effectivePlan: getEffectivePlan(user) };
};

// GET /me -> the current user straight from the database
app.get("/me", verifyToken, async (req, res) => {
  res.send(publicUser(req.user));
});

// PATCH /me -> only these fields can be changed by the user
app.patch("/me", verifyToken, async (req, res) => {
  try {
    const body = req.body || {};

    // These are controlled by the system / admin, never by the user
    const forbidden = ["role", "subscriptionPlan", "subscriptionExpiresAt", "isBlocked", "email", "_id"];
    const sentForbidden = forbidden.filter((field) => body[field] !== undefined);
    if (sentForbidden.length) {
      return res.status(400).send({ message: `You cannot change: ${sentForbidden.join(", ")}` });
    }

    const updates = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2 || name.length > 60) return res.status(400).send({ message: "Name must be 2-60 characters" });
      updates.name = name;
    }
    if (body.image !== undefined) {
      const image = String(body.image).trim();
      if (image && !/^https?:\/\//.test(image)) return res.status(400).send({ message: "Invalid image URL" });
      updates.image = image;
    }
    if (body.businessName !== undefined) {
      if (req.user.role !== "vendor") {
        return res.status(400).send({ message: "Only vendors have a business name" });
      }
      updates.businessName = String(body.businessName).trim().slice(0, 80);
    }
    if (body.phone !== undefined) {
      const phone = String(body.phone).trim();
      if (phone && !/^[+\d][\d\s-]{5,19}$/.test(phone)) {
        return res.status(400).send({ message: "Please enter a valid phone number" });
      }
      updates.phone = phone;
    }
    if (body.address !== undefined) {
      updates.address = String(body.address).trim().slice(0, 200);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).send({ message: "Nothing to update" });
    }

    updates.updatedAt = new Date();
    await usersCollection.updateOne({ _id: req.user._id }, { $set: updates });

    // Keep the vendor snapshot on menu items in sync
    if (req.user.role === "vendor" && (updates.name || updates.businessName !== undefined || updates.image !== undefined)) {
      const snapshot = {};
      if (updates.name) snapshot["vendor.name"] = updates.name;
      if (updates.businessName !== undefined) snapshot["vendor.businessName"] = updates.businessName;
      if (updates.image !== undefined) snapshot["vendor.image"] = updates.image;
      await menuItemsCollection.updateMany({ vendorId: req.user._id }, { $set: snapshot });
    }

    const user = await usersCollection.findOne({ _id: req.user._id });
    res.send({ message: "Profile updated", user: publicUser(user) });
  } catch (error) {
    res.status(500).send({ message: "Failed to update profile" });
  }
});

// ---------- Vendor Menu Item APIs ----------
const FREE_PLAN_LIMIT = 3;

// Validate menu item fields. partial = true for PATCH (only check fields that were sent)
const validateMenuItem = (body, partial = false) => {
  const data = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has("itemName")) {
    const itemName = String(body.itemName || "").trim();
    if (itemName.length < 2 || itemName.length > 80) return { error: "Item name must be 2-80 characters" };
    data.itemName = itemName;
  }
  if (!partial || has("category")) {
    if (!CATEGORIES.includes(body.category)) return { error: "Please choose a valid category" };
    data.category = body.category;
  }
  if (!partial || has("description")) {
    const description = String(body.description || "").trim();
    if (description.length < 10 || description.length > 1000) {
      return { error: "Description must be 10-1000 characters" };
    }
    data.description = description;
  }
  if (!partial || has("price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) {
      return { error: "Price must be a number greater than 0" };
    }
    data.price = Math.round(price * 100) / 100;
  }
  if (!partial || has("location")) {
    const location = String(body.location || "").trim();
    if (location.length < 2 || location.length > 80) return { error: "Location is required" };
    data.location = location;
  }
  if (!partial || has("images")) {
    const images = Array.isArray(body.images)
      ? body.images.filter((url) => typeof url === "string" && /^https?:\/\//.test(url)).slice(0, 6)
      : [];
    if (images.length < 1) return { error: "At least one image is required" };
    data.images = images;
  }
  return { data };
};

// An item uses one of the free plan's "active" slots when it is pending/approved and available
const usesActiveSlot = (item) => ["pending", "approved"].includes(item.status) && item.isAvailable === true;

const countActiveItems = (vendorId, excludeId = null) => {
  const query = { vendorId, status: { $in: ["pending", "approved"] }, isAvailable: true };
  if (excludeId) query._id = { $ne: excludeId };
  return menuItemsCollection.countDocuments(query);
};

const freeLimitReached = async (user, excludeId = null) => {
  if (getEffectivePlan(user) === "premium") return false;
  const activeCount = await countActiveItems(user._id, excludeId);
  return activeCount >= FREE_PLAN_LIMIT;
};

const FREE_LIMIT_MESSAGE = "Free plan allows 3 active items. Upgrade to Premium.";

// GET /vendor/menu-items -> only my own items
app.get("/vendor/menu-items", verifyToken, verifyVendor, async (req, res) => {
  try {
    const items = await menuItemsCollection
      .find({ vendorId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray();
    res.send(items);
  } catch (error) {
    res.status(500).send({ message: "Failed to load your menu items" });
  }
});

// POST /vendor/menu-items -> create a new item (always starts as "pending")
app.post("/vendor/menu-items", verifyToken, verifyVendor, async (req, res) => {
  try {
    const { data, error } = validateMenuItem(req.body || {});
    if (error) return res.status(400).send({ message: error });

    if (await freeLimitReached(req.user)) {
      return res.status(403).send({ message: FREE_LIMIT_MESSAGE, limitReached: true });
    }

    const now = new Date();
    const newItem = {
      ...data,
      vendorId: req.user._id, // from the verified token, never from the body
      vendor: {
        name: req.user.name,
        businessName: req.user.businessName || "",
        image: req.user.image || "",
      },
      status: "pending",
      isAvailable: true,
      createdAt: now,
      updatedAt: now,
    };

    const result = await menuItemsCollection.insertOne(newItem);
    res.status(201).send({ message: "Item submitted for admin approval", insertedId: result.insertedId });
  } catch (error) {
    res.status(500).send({ message: "Failed to create menu item" });
  }
});

// PATCH /vendor/menu-items/:id -> edit my item or toggle availability
app.patch("/vendor/menu-items/:id", verifyToken, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid item id" });

    const item = await menuItemsCollection.findOne({ _id: new ObjectId(id) });
    if (!item) return res.status(404).send({ message: "Item not found" });
    if (!item.vendorId.equals(req.user._id)) {
      return res.status(403).send({ message: "You can only edit your own items" });
    }

    const body = req.body || {};
    // Whitelist: only these content fields can be edited
    const contentFields = ["itemName", "category", "description", "price", "location", "images"];
    const { data, error } = validateMenuItem(
      Object.fromEntries(contentFields.filter((f) => body[f] !== undefined).map((f) => [f, body[f]])),
      true
    );
    if (error) return res.status(400).send({ message: error });

    const updates = { ...data };
    if (body.isAvailable !== undefined) {
      if (typeof body.isAvailable !== "boolean") {
        return res.status(400).send({ message: "isAvailable must be true or false" });
      }
      updates.isAvailable = body.isAvailable;
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).send({ message: "Nothing to update" });
    }

    // Editing a rejected item sends it back to the admin for review
    if (Object.keys(data).length > 0 && item.status === "rejected") {
      updates.status = "pending";
    }

    // If this change makes the item use an active slot, re-check the free plan limit
    const after = { ...item, ...updates };
    if (!usesActiveSlot(item) && usesActiveSlot(after) && (await freeLimitReached(req.user, item._id))) {
      return res.status(403).send({ message: FREE_LIMIT_MESSAGE, limitReached: true });
    }

    updates.updatedAt = new Date();
    await menuItemsCollection.updateOne(
      { _id: item._id, vendorId: req.user._id },
      { $set: updates }
    );
    res.send({ message: "Item updated", status: after.status });
  } catch (error) {
    res.status(500).send({ message: "Failed to update menu item" });
  }
});

// DELETE /vendor/menu-items/:id -> delete my item
app.delete("/vendor/menu-items/:id", verifyToken, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid item id" });

    const result = await menuItemsCollection.deleteOne({ _id: new ObjectId(id), vendorId: req.user._id });
    if (result.deletedCount === 0) {
      return res.status(404).send({ message: "Item not found or not yours" });
    }
    res.send({ message: "Item deleted" });
  } catch (error) {
    res.status(500).send({ message: "Failed to delete menu item" });
  }
});

// ---------- Order APIs ----------
// Turn "YYYY-MM-DD" (or an ISO string) into a Date at 00:00 UTC of that day
const parseDeliveryDate = (value) => {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || ""));
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
};

const startOfTodayUTC = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
};

// Aggregation stages that attach a user's public info (customer or vendor) to an order
const userLookupStages = (localField, as) => [
  {
    $lookup: {
      from: "users",
      localField,
      foreignField: "_id",
      as,
      pipeline: [{ $project: { name: 1, email: 1, image: 1, businessName: 1, phone: 1 } }],
    },
  },
  { $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: true } },
];

// POST /orders -> customer places an order (no payment for food orders)
app.post("/orders", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { itemId, deliveryDate, deliveryAddress, message } = req.body || {};

    if (!isValidId(itemId)) return res.status(400).send({ message: "Invalid item id" });

    const item = await menuItemsCollection.findOne({ _id: new ObjectId(itemId) });
    if (!item) return res.status(404).send({ message: "Item not found" });
    if (item.status !== "approved" || !item.isAvailable) {
      return res.status(400).send({ message: "This item is not available for ordering" });
    }

    // customerId comes from the token, vendorId comes from the item (never from the body)
    const customerId = req.user._id;
    const vendorId = item.vendorId;
    if (vendorId.equals(customerId)) {
      return res.status(403).send({ message: "You cannot order your own item" });
    }

    const date = parseDeliveryDate(deliveryDate);
    if (!date) return res.status(400).send({ message: "Please choose a valid delivery date" });
    if (date < startOfTodayUTC()) {
      return res.status(400).send({ message: "Delivery date cannot be in the past" });
    }

    const address = String(deliveryAddress || "").trim();
    if (address.length < 5) {
      return res.status(400).send({ message: "Please enter a full delivery address" });
    }
    const note = String(message || "").trim().slice(0, 500);

    // Same customer + same item + same date while still pending/accepted = duplicate
    const duplicate = await ordersCollection.findOne({
      customerId,
      itemId: item._id,
      deliveryDate: date,
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) {
      return res.status(409).send({ message: "You already have an active order for this item on that date" });
    }

    const now = new Date();
    const order = {
      itemId: item._id,
      vendorId,
      customerId,
      item: { itemName: item.itemName, image: item.images?.[0] || "", price: item.price },
      deliveryDate: date,
      deliveryAddress: address,
      message: note,
      status: "pending",
      statusHistory: [{ status: "pending", at: now }],
      createdAt: now,
    };

    const result = await ordersCollection.insertOne(order);
    res.status(201).send({ message: "Order placed successfully", insertedId: result.insertedId });
  } catch (error) {
    res.status(500).send({ message: "Failed to place order" });
  }
});

// GET /customer/orders -> my orders with vendor info
app.get("/customer/orders", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const orders = await ordersCollection
      .aggregate([
        { $match: { customerId: req.user._id } },
        { $sort: { createdAt: -1 } },
        ...userLookupStages("vendorId", "vendor"),
      ])
      .toArray();
    res.send(orders);
  } catch (error) {
    res.status(500).send({ message: "Failed to load your orders" });
  }
});

// GET /orders/:id -> visible to the customer who placed it, its vendor, or an admin
app.get("/orders/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid order id" });

    const [order] = await ordersCollection
      .aggregate([
        { $match: { _id: new ObjectId(id) } },
        ...userLookupStages("vendorId", "vendor"),
        ...userLookupStages("customerId", "customer"),
      ])
      .toArray();
    if (!order) return res.status(404).send({ message: "Order not found" });

    const userId = req.user._id;
    const allowed =
      req.user.role === "admin" || order.customerId.equals(userId) || order.vendorId.equals(userId);
    if (!allowed) return res.status(403).send({ message: "You cannot view this order" });

    res.send(order);
  } catch (error) {
    res.status(500).send({ message: "Failed to load order" });
  }
});

// GET /vendor/orders -> orders for my items, with customer info
app.get("/vendor/orders", verifyToken, verifyVendor, async (req, res) => {
  try {
    const orders = await ordersCollection
      .aggregate([
        { $match: { vendorId: req.user._id } },
        { $sort: { createdAt: -1 } },
        ...userLookupStages("customerId", "customer"),
      ])
      .toArray();
    res.send(orders);
  } catch (error) {
    res.status(500).send({ message: "Failed to load orders" });
  }
});

// PATCH /vendor/orders/:id -> accept or reject (only once, only while pending)
app.patch("/vendor/orders/:id", verifyToken, verifyVendor, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid order id" });
    if (!["accepted", "rejected"].includes(status)) {
      return res.status(400).send({ message: "Status must be accepted or rejected" });
    }

    // Atomic: the filter includes status "pending", so this can only succeed one time
    const result = await ordersCollection.updateOne(
      { _id: new ObjectId(id), vendorId: req.user._id, status: "pending" },
      { $set: { status, updatedAt: new Date() }, $push: { statusHistory: { status, at: new Date() } } }
    );

    if (result.matchedCount === 0) {
      const order = await ordersCollection.findOne({ _id: new ObjectId(id), vendorId: req.user._id });
      if (!order) return res.status(404).send({ message: "Order not found" });
      return res.status(400).send({ message: `This order is already ${order.status}` });
    }
    res.send({ message: `Order ${status}` });
  } catch (error) {
    res.status(500).send({ message: "Failed to update order" });
  }
});

// PATCH /customer/orders/:id/cancel -> customer cancels their own pending order
app.patch("/customer/orders/:id/cancel", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid order id" });

    const result = await ordersCollection.updateOne(
      { _id: new ObjectId(id), customerId: req.user._id, status: "pending" },
      {
        $set: { status: "cancelled", updatedAt: new Date() },
        $push: { statusHistory: { status: "cancelled", at: new Date() } },
      }
    );

    if (result.matchedCount === 0) {
      const order = await ordersCollection.findOne({ _id: new ObjectId(id), customerId: req.user._id });
      if (!order) return res.status(404).send({ message: "Order not found" });
      return res.status(400).send({ message: `Only pending orders can be cancelled. This order is ${order.status}.` });
    }
    res.send({ message: "Order cancelled" });
  } catch (error) {
    res.status(500).send({ message: "Failed to cancel order" });
  }
});

// ---------- Customer Favorites APIs (stored as an array on the user document) ----------
// GET /customer/favorites -> my favorite items (only ones still approved + available)
app.get("/customer/favorites", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const ids = req.user.favorites || [];
    const items = await menuItemsCollection
      .aggregate([
        { $match: { _id: { $in: ids }, status: "approved", isAvailable: true } },
        ...vendorLookupStages(),
      ])
      .toArray();
    res.send({ ids: ids.map(String), items });
  } catch (error) {
    res.status(500).send({ message: "Failed to load favorites" });
  }
});

// POST /customer/favorites/:itemId
app.post("/customer/favorites/:itemId", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { itemId } = req.params;
    if (!isValidId(itemId)) return res.status(400).send({ message: "Invalid item id" });

    const item = await menuItemsCollection.findOne({
      _id: new ObjectId(itemId),
      status: "approved",
      isAvailable: true,
    });
    if (!item) return res.status(404).send({ message: "Item not found" });

    await usersCollection.updateOne({ _id: req.user._id }, { $addToSet: { favorites: item._id } });
    res.send({ message: "Added to favorites" });
  } catch (error) {
    res.status(500).send({ message: "Failed to add favorite" });
  }
});

// DELETE /customer/favorites/:itemId
app.delete("/customer/favorites/:itemId", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { itemId } = req.params;
    if (!isValidId(itemId)) return res.status(400).send({ message: "Invalid item id" });

    await usersCollection.updateOne({ _id: req.user._id }, { $pull: { favorites: new ObjectId(itemId) } });
    res.send({ message: "Removed from favorites" });
  } catch (error) {
    res.status(500).send({ message: "Failed to remove favorite" });
  }
});

// ---------- Admin: User Management APIs ----------
// GET /admin/users?search=&role=
app.get("/admin/users", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { search = "", role = "" } = req.query;
    const query = {};
    if (search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [{ name: regex }, { email: regex }];
    }
    if (["admin", "vendor", "customer"].includes(role)) query.role = role;

    const users = await usersCollection.find(query).sort({ createdAt: -1 }).toArray();
    res.send(users.map((user) => ({ ...user, effectivePlan: getEffectivePlan(user) })));
  } catch (error) {
    res.status(500).send({ message: "Failed to load users" });
  }
});

// GET /admin/users/:id -> one user + a few numbers about them
app.get("/admin/users/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid user id" });

    const user = await usersCollection.findOne({ _id: new ObjectId(id) });
    if (!user) return res.status(404).send({ message: "User not found" });

    const [menuItemCount, vendorOrderCount, customerOrderCount] = await Promise.all([
      menuItemsCollection.countDocuments({ vendorId: user._id }),
      ordersCollection.countDocuments({ vendorId: user._id }),
      ordersCollection.countDocuments({ customerId: user._id }),
    ]);

    res.send({
      ...user,
      effectivePlan: getEffectivePlan(user),
      stats: { menuItemCount, vendorOrderCount, customerOrderCount },
    });
  } catch (error) {
    res.status(500).send({ message: "Failed to load user" });
  }
});

// PATCH /admin/users/:id/block -> { isBlocked: true | false }
app.patch("/admin/users/:id/block", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { isBlocked } = req.body || {};
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid user id" });
    if (typeof isBlocked !== "boolean") {
      return res.status(400).send({ message: "isBlocked must be true or false" });
    }

    const target = await usersCollection.findOne({ _id: new ObjectId(id) });
    if (!target) return res.status(404).send({ message: "User not found" });
    if (target._id.equals(req.user._id)) {
      return res.status(403).send({ message: "You cannot block yourself" });
    }
    if (target.role === "admin") {
      return res.status(403).send({ message: "Admins cannot be blocked" });
    }

    await usersCollection.updateOne(
      { _id: target._id },
      { $set: { isBlocked, updatedAt: new Date() } }
    );

    // Log the user out everywhere right away by removing their Better Auth sessions
    if (isBlocked) {
      await sessionsCollection.deleteMany({ userId: { $in: [target._id, String(target._id)] } });
    }

    res.send({ message: isBlocked ? "User blocked" : "User unblocked" });
  } catch (error) {
    res.status(500).send({ message: "Failed to update user" });
  }
});

// ---------- Admin: Menu Item Moderation APIs ----------
const ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"];

// GET /admin/menu-items?search=&status=&category=
app.get("/admin/menu-items", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { search = "", status = "", category = "" } = req.query;
    const query = {};
    if (search.trim()) query.itemName = { $regex: escapeRegex(search.trim()), $options: "i" };
    if (ITEM_STATUSES.includes(status)) query.status = status;
    if (CATEGORIES.includes(category)) query.category = category;

    const items = await menuItemsCollection
      .aggregate([{ $match: query }, ...vendorLookupStages(), { $sort: { createdAt: -1 } }])
      .toArray();
    res.send(items);
  } catch (error) {
    res.status(500).send({ message: "Failed to load menu items" });
  }
});

// PATCH /admin/menu-items/:id/status -> approve / reject / inactive / pending
app.patch("/admin/menu-items/:id/status", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid item id" });
    if (!ITEM_STATUSES.includes(status)) {
      return res.status(400).send({ message: "Invalid status" });
    }

    const result = await menuItemsCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { status, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return res.status(404).send({ message: "Item not found" });
    res.send({ message: `Item marked as ${status}` });
  } catch (error) {
    res.status(500).send({ message: "Failed to update item status" });
  }
});

// DELETE /admin/menu-items/:id
app.delete("/admin/menu-items/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).send({ message: "Invalid item id" });

    const result = await menuItemsCollection.deleteOne({ _id: new ObjectId(id) });
    if (result.deletedCount === 0) return res.status(404).send({ message: "Item not found" });
    res.send({ message: "Item deleted" });
  } catch (error) {
    res.status(500).send({ message: "Failed to delete item" });
  }
});

// ---------- Admin: Transactions API (READ-ONLY) ----------
// There is intentionally NO route to edit or delete a transaction.
app.get("/admin/transactions", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const transactions = await transactionsCollection
      .aggregate([{ $sort: { createdAt: -1 } }, ...userLookupStages("vendorId", "vendor")])
      .toArray();
    res.send(transactions);
  } catch (error) {
    res.status(500).send({ message: "Failed to load transactions" });
  }
});

// ---------- Vendor Subscription (Stripe) APIs ----------
// POST /vendor/subscription/checkout -> returns a Stripe Checkout URL
app.post("/vendor/subscription/checkout", verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!stripe || !process.env.STRIPE_PREMIUM_PRICE_ID) {
      return res.status(503).send({ message: "Payments are not configured yet" });
    }
    if (getEffectivePlan(req.user) === "premium") {
      return res.status(400).send({ message: "You already have an active Premium plan" });
    }

    const vendorId = String(req.user._id); // from the verified token, never from the body
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: process.env.STRIPE_PREMIUM_PRICE_ID, quantity: 1 }],
      ...(req.user.stripeCustomerId
        ? { customer: req.user.stripeCustomerId }
        : { customer_email: req.user.email }),
      client_reference_id: vendorId,
      metadata: { vendorId, plan: "premium" },
      subscription_data: { metadata: { vendorId, plan: "premium" } },
      success_url: `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${CLIENT_URL}/payment/cancel`,
    });

    res.send({ url: session.url });
  } catch (error) {
    console.error("Stripe checkout error:", error.message);
    res.status(500).send({ message: "Could not start checkout. Please try again." });
  }
});

// POST /vendor/subscription/cancel -> cancel my subscription at the end of the paid period
// "I paid but I'm still Free": find this vendor's paid checkouts in Stripe
// and activate any that were missed (e.g. the webhook was not configured)
app.post("/vendor/subscription/sync", verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!stripe) return res.status(503).send({ message: "Payments are not configured yet" });

    const vendorId = String(req.user._id);
    const sessions = await stripe.checkout.sessions.list({
      limit: 100,
      created: { gte: Math.floor(Date.now() / 1000) - 35 * 24 * 60 * 60 }, // last 35 days
    });
    const paid = sessions.data.filter(
      (s) =>
        (s.metadata?.vendorId || s.client_reference_id) === vendorId &&
        s.mode === "subscription" &&
        s.status === "complete" &&
        s.payment_status === "paid"
    );
    for (const session of paid) await handleCheckoutCompleted(session);

    const user = await usersCollection.findOne({ _id: req.user._id });
    const plan = getEffectivePlan(user);
    res.send({
      plan,
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
      message: plan === "premium" ? "Premium is active 🎉" : "No completed payment found yet",
    });
  } catch (error) {
    console.error("Subscription sync error:", error.message);
    res.status(500).send({ message: "Could not check your payment. Please try again." });
  }
});

app.post("/vendor/subscription/cancel", verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!stripe) return res.status(503).send({ message: "Payments are not configured yet" });
    if (!req.user.stripeSubscriptionId || getEffectivePlan(req.user) !== "premium") {
      return res.status(400).send({ message: "You do not have an active Premium subscription" });
    }

    await stripe.subscriptions.update(req.user.stripeSubscriptionId, { cancel_at_period_end: true });
    await usersCollection.updateOne(
      { _id: req.user._id },
      { $set: { subscriptionCancelAtPeriodEnd: true, updatedAt: new Date() } }
    );
    res.send({ message: "Your Premium plan will end at the end of the current period" });
  } catch (error) {
    console.error("Stripe cancel error:", error.message);
    res.status(500).send({ message: "Could not cancel the subscription" });
  }
});

// GET /payment/session/:sessionId -> display-only status for the success page
app.get("/payment/session/:sessionId", verifyToken, async (req, res) => {
  try {
    if (!stripe) return res.status(503).send({ message: "Payments are not configured yet" });

    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    const ownerId = session.metadata?.vendorId || session.client_reference_id;
    if (ownerId !== String(req.user._id)) {
      return res.status(403).send({ message: "This payment does not belong to you" });
    }

    // Stripe confirms the payment directly, so Premium turns on even if the
    // webhook is late or not set up. Same idempotent code as the webhook.
    let user = req.user;
    if (session.status === "complete" && session.payment_status === "paid") {
      await handleCheckoutCompleted(session);
      user = await usersCollection.findOne({ _id: req.user._id });
    }

    res.send({
      status: session.status,
      paymentStatus: session.payment_status,
      amount: (session.amount_total || 0) / 100,
      currency: session.currency,
      plan: getEffectivePlan(user),
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
    });
  } catch (error) {
    res.status(404).send({ message: "Payment session not found" });
  }
});

// ---------- Dashboard Statistics APIs ----------
// Turn [{ _id: "pending", count: 2 }] into [{ status: "pending", count: 2 }, ...] with every status present
const countByField = async (collection, match, field, allValues) => {
  const rows = await collection
    .aggregate([{ $match: match }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }])
    .toArray();
  return allValues.map((value) => ({
    name: value,
    count: rows.find((row) => row._id === value)?.count || 0,
  }));
};

const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const getCount = (list, name) => list.find((row) => row.name === name)?.count || 0;

// GET /vendor/stats
app.get("/vendor/stats", verifyToken, verifyVendor, async (req, res) => {
  try {
    const vendorId = req.user._id;
    const [itemsByStatus, ordersByStatus, activeItems, availableApproved] = await Promise.all([
      countByField(menuItemsCollection, { vendorId }, "status", ITEM_STATUSES),
      countByField(ordersCollection, { vendorId }, "status", ORDER_STATUSES),
      countActiveItems(vendorId),
      menuItemsCollection.countDocuments({ vendorId, status: "approved", isAvailable: true }),
    ]);

    const plan = getEffectivePlan(req.user);
    res.send({
      totalItems: itemsByStatus.reduce((sum, row) => sum + row.count, 0),
      activeItems, // pending/approved + available (what the free plan limit counts)
      liveItems: availableApproved, // visible to customers right now
      totalOrders: ordersByStatus.reduce((sum, row) => sum + row.count, 0),
      pendingOrders: getCount(ordersByStatus, "pending"),
      acceptedOrders: getCount(ordersByStatus, "accepted"),
      plan,
      subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
      itemLimit: plan === "premium" ? null : FREE_PLAN_LIMIT,
      itemsByStatus,
      ordersByStatus,
    });
  } catch (error) {
    res.status(500).send({ message: "Failed to load vendor stats" });
  }
});

// GET /customer/stats
app.get("/customer/stats", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const ordersByStatus = await countByField(
      ordersCollection,
      { customerId: req.user._id },
      "status",
      ORDER_STATUSES
    );
    res.send({
      totalOrders: ordersByStatus.reduce((sum, row) => sum + row.count, 0),
      pendingOrders: getCount(ordersByStatus, "pending"),
      acceptedOrders: getCount(ordersByStatus, "accepted"),
      rejectedOrders: getCount(ordersByStatus, "rejected"),
      cancelledOrders: getCount(ordersByStatus, "cancelled"),
      favoritesCount: (req.user.favorites || []).length,
      ordersByStatus,
    });
  } catch (error) {
    res.status(500).send({ message: "Failed to load customer stats" });
  }
});

// GET /admin/stats
app.get("/admin/stats", verifyToken, verifyAdmin, async (req, res) => {
  try {
    // First day of the month, 5 months ago -> last 6 months of revenue
    const now = new Date();
    const sixMonthsAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

    const [usersByRole, itemsByStatus, itemsByCategory, totalTransactions, revenueRows, monthlyRows] =
      await Promise.all([
        countByField(usersCollection, {}, "role", ["customer", "vendor", "admin"]),
        countByField(menuItemsCollection, {}, "status", ITEM_STATUSES),
        countByField(menuItemsCollection, {}, "category", CATEGORIES),
        transactionsCollection.countDocuments(),
        transactionsCollection
          .aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }])
          .toArray(),
        transactionsCollection
          .aggregate([
            { $match: { status: "paid", createdAt: { $gte: sixMonthsAgo } } },
            {
              $group: {
                _id: { year: { $year: "$createdAt" }, month: { $month: "$createdAt" } },
                revenue: { $sum: "$amount" },
                count: { $sum: 1 },
              },
            },
          ])
          .toArray(),
      ]);

    // Build all 6 months so the chart has no gaps
    const monthlyRevenue = [];
    for (let i = 0; i < 6; i++) {
      const date = new Date(Date.UTC(sixMonthsAgo.getUTCFullYear(), sixMonthsAgo.getUTCMonth() + i, 1));
      const row = monthlyRows.find(
        (r) => r._id.year === date.getUTCFullYear() && r._id.month === date.getUTCMonth() + 1
      );
      monthlyRevenue.push({
        month: date.toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
        revenue: Math.round((row?.revenue || 0) * 100) / 100,
        count: row?.count || 0,
      });
    }

    res.send({
      totalUsers: usersByRole.reduce((sum, row) => sum + row.count, 0),
      totalVendors: getCount(usersByRole, "vendor"),
      totalCustomers: getCount(usersByRole, "customer"),
      totalMenuItems: itemsByStatus.reduce((sum, row) => sum + row.count, 0),
      pendingItems: getCount(itemsByStatus, "pending"),
      totalOrders: await ordersCollection.countDocuments(),
      totalTransactions,
      totalRevenue: Math.round((revenueRows[0]?.total || 0) * 100) / 100,
      usersByRole,
      itemsByStatus,
      itemsByCategory,
      monthlyRevenue,
    });
  } catch (error) {
    res.status(500).send({ message: "Failed to load admin stats" });
  }
});

// ---------- Stripe Webhook Handlers ----------
// Newer Stripe API versions moved current_period_end from the subscription to its items
const getPeriodEnd = (subscription) => {
  const seconds =
    subscription.current_period_end || subscription.items?.data?.[0]?.current_period_end;
  return seconds ? new Date(seconds * 1000) : null;
};

// Newer API versions moved invoice.subscription to invoice.parent.subscription_details
const getInvoiceSubscriptionId = (invoice) => {
  const sub = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  return typeof sub === "string" ? sub : sub?.id || null;
};

// Find the vendor for a subscription (stored id first, then the metadata we set at checkout)
const findVendorForSubscription = async (subscriptionId, metadataVendorId) => {
  let user = subscriptionId ? await usersCollection.findOne({ stripeSubscriptionId: subscriptionId }) : null;
  if (!user && isValidId(metadataVendorId)) {
    user = await usersCollection.findOne({ _id: new ObjectId(metadataVendorId) });
  }
  return user;
};

const isDuplicateKeyError = (error) => error?.code === 11000;

const handleCheckoutCompleted = async (session) => {
  if (session.mode !== "subscription" || session.payment_status !== "paid") return;

  const vendorId = session.metadata?.vendorId || session.client_reference_id;
  if (!isValidId(vendorId)) return;

  // Idempotent: Stripe may send the same event more than once
  const existing = await transactionsCollection.findOne({ stripeSessionId: session.id });
  if (existing) return;

  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  // A cancelled subscription must never turn Premium back on
  if (!["active", "trialing"].includes(subscription.status)) return;
  const expiresAt = getPeriodEnd(subscription);

  try {
    await transactionsCollection.insertOne({
      vendorId: new ObjectId(vendorId),
      plan: "premium",
      amount: (session.amount_total || 0) / 100,
      currency: session.currency || "usd",
      stripeSessionId: session.id,
      stripeSubscriptionId: subscriptionId,
      status: "paid",
      createdAt: new Date(),
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) return; // already processed by a parallel delivery
    throw error;
  }

  await usersCollection.updateOne(
    { _id: new ObjectId(vendorId) },
    {
      $set: {
        subscriptionPlan: "premium",
        subscriptionExpiresAt: expiresAt,
        subscriptionCancelAtPeriodEnd: false,
        stripeCustomerId: typeof session.customer === "string" ? session.customer : session.customer?.id,
        stripeSubscriptionId: subscriptionId,
        updatedAt: new Date(),
      },
    }
  );
};

const handleCheckoutExpired = async (session) => {
  const vendorId = session.metadata?.vendorId || session.client_reference_id;
  if (session.mode !== "subscription" || !isValidId(vendorId)) return;
  try {
    await transactionsCollection.insertOne({
      vendorId: new ObjectId(vendorId),
      plan: "premium",
      amount: (session.amount_total || 0) / 100,
      currency: session.currency || "usd",
      stripeSessionId: session.id,
      stripeSubscriptionId: null,
      status: "expired",
      createdAt: new Date(),
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
  }
};

// Renewals: extend the expiry date (the first invoice is already handled by checkout)
const handleInvoicePaid = async (invoice) => {
  const subscriptionId = getInvoiceSubscriptionId(invoice);
  if (!subscriptionId) return;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const user = await findVendorForSubscription(subscriptionId, subscription.metadata?.vendorId);
  if (!user) return;

  await usersCollection.updateOne(
    { _id: user._id },
    {
      $set: {
        subscriptionPlan: "premium",
        subscriptionExpiresAt: getPeriodEnd(subscription),
        stripeSubscriptionId: subscriptionId,
        updatedAt: new Date(),
      },
    }
  );

  // Record renewal payments (not the first one, which checkout already recorded)
  if (invoice.billing_reason === "subscription_cycle") {
    const exists = await transactionsCollection.findOne({ stripeInvoiceId: invoice.id });
    if (!exists) {
      await transactionsCollection.insertOne({
        vendorId: user._id,
        plan: "premium",
        amount: (invoice.amount_paid || 0) / 100,
        currency: invoice.currency || "usd",
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: subscriptionId,
        status: "paid",
        createdAt: new Date(),
      });
    }
  }
};

const handleInvoiceFailed = async (invoice) => {
  const subscriptionId = getInvoiceSubscriptionId(invoice);
  const user = await findVendorForSubscription(
    subscriptionId,
    invoice.parent?.subscription_details?.metadata?.vendorId
  );
  if (!user) return;

  const exists = await transactionsCollection.findOne({ stripeInvoiceId: invoice.id, status: "failed" });
  if (exists) return;

  await transactionsCollection.insertOne({
    vendorId: user._id,
    plan: "premium",
    amount: (invoice.amount_due || 0) / 100,
    currency: invoice.currency || "usd",
    stripeInvoiceId: invoice.id,
    stripeSubscriptionId: subscriptionId,
    status: "failed",
    createdAt: new Date(),
  });
};

const handleSubscriptionDeleted = async (subscription) => {
  const user = await findVendorForSubscription(subscription.id, subscription.metadata?.vendorId);
  if (!user) return;

  await usersCollection.updateOne(
    { _id: user._id },
    {
      $set: {
        subscriptionPlan: "free",
        subscriptionExpiresAt: null,
        subscriptionCancelAtPeriodEnd: false,
        updatedAt: new Date(),
      },
    }
  );
};

// ---------- 404 + Error Handlers (must be last) ----------
app.use((req, res) => {
  res.status(404).send({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  // Broken JSON in the request body
  if (error.type === "entity.parse.failed") {
    return res.status(400).send({ message: "Invalid JSON body" });
  }
  console.error("Unhandled error:", error);
  res.status(error.status || 500).send({ message: "Something went wrong on the server" });
});

// ---------- Start Server ----------
// On Vercel the app is exported as a serverless function, so we only listen locally
if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => {
    console.log(`PizzaHub server running on port ${port}`);
  });
}

export default app;
