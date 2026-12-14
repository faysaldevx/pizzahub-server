// End-to-end smoke test for the API (run it while BOTH apps are running).
//
//   npm run smoke-test                 -> runs the checks, keeps the test data
//   npm run smoke-test -- --cleanup    -> deletes ONLY the smoke-test users and their data
//
// Optional env: SMOKE_CLIENT_URL (default CLIENT_URL), SMOKE_SERVER_URL (default http://localhost:PORT)
// Every test account uses an email like "smoke.<role>.<time>@pizzahub.test",
// so cleanup can never touch real users.
import { MongoClient, ObjectId } from "mongodb";
import "dotenv/config";

const CLIENT = (process.env.SMOKE_CLIENT_URL || process.env.CLIENT_URL || "").replace(/\/+$/, "");
const SERVER = (process.env.SMOKE_SERVER_URL || `http://localhost:${process.env.PORT || 8000}`).replace(/\/+$/, "");
const TEST_EMAIL = /^smoke\.[a-z0-9.]+@pizzahub\.test$/;
const PASSWORD = "Smoke123";

if (!process.env.MONGODB_URI || !CLIENT) {
  console.log("MONGODB_URI and CLIENT_URL (or SMOKE_CLIENT_URL) are required");
  process.exit(1);
}

const mongo = new MongoClient(process.env.MONGODB_URI);
const db = mongo.db(process.env.DB_NAME || "pizzahub");

// ---------- cleanup ----------
async function cleanup() {
  const users = await db.collection("users").find({ email: TEST_EMAIL }).project({ _id: 1, email: 1 }).toArray();
  const ids = users.map((u) => u._id);
  const strIds = ids.map(String);
  const either = { $in: [...ids, ...strIds] };

  const items = await db.collection("menuItems").find({ vendorId: either }).project({ _id: 1 }).toArray();
  const result = {
    users: ids.length,
    menuItems: (await db.collection("menuItems").deleteMany({ vendorId: either })).deletedCount,
    orders: (
      await db.collection("orders").deleteMany({
        $or: [{ customerId: either }, { vendorId: either }, { itemId: { $in: items.map((i) => i._id) } }],
      })
    ).deletedCount,
    transactions: (await db.collection("transactions").deleteMany({ vendorId: either })).deletedCount,
    sessions: (await db.collection("session").deleteMany({ userId: either })).deletedCount,
    accounts: (await db.collection("account").deleteMany({ userId: either })).deletedCount,
  };
  await db.collection("users").deleteMany({ _id: { $in: ids }, email: TEST_EMAIL });
  console.log("Deleted smoke-test data:", result);
}

// ---------- tiny test helpers ----------
let passed = 0;
let failed = 0;
const check = (label, ok, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !detail ? "" : `  -> ${detail}`}`);
};

const cookieOf = (res) => (res.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");

// Better Auth rate-limits auth routes in production (429), so wait and retry
const authCall = async (path, body, attempt = 1) => {
  const res = await fetch(`${CLIENT}/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: CLIENT },
    body: JSON.stringify(body),
  });
  if (res.status === 429 && attempt <= 3) {
    await new Promise((resolve) => setTimeout(resolve, 11000));
    return authCall(path, body, attempt + 1);
  }
  return { status: res.status, data: await res.json().catch(() => null), cookie: cookieOf(res) };
};

const getToken = async (cookie) => {
  const res = await fetch(`${CLIENT}/api/auth/token`, { headers: { cookie, Origin: CLIENT } });
  return (await res.json()).token;
};

const api = async (path, { method = "GET", body, token } = {}) => {
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};

const stamp = Date.now();
const emailFor = (role) => `smoke.${role}.${stamp}@pizzahub.test`;

const createUser = async (role, extra = {}) => {
  const email = emailFor(role);
  const res = await authCall("/sign-up/email", {
    name: `Smoke ${role}`,
    email,
    password: PASSWORD,
    role: role.startsWith("vendor") ? "vendor" : "customer",
    ...extra,
  });
  if (res.status !== 200) throw new Error(`sign up ${role} failed: ${res.status} ${JSON.stringify(res.data)}`);
  return { email, id: res.data.user.id, cookie: res.cookie, token: await getToken(res.cookie) };
};

// ---------- the checks ----------
async function run() {
  check("GET / responds", (await api("/")).status === 200);

  // sign up rules
  const weak = await authCall("/sign-up/email", { name: "Weak", email: emailFor("weak"), password: "abc", role: "customer" });
  check("weak password is rejected", weak.status >= 400, weak.status);
  const asAdmin = await authCall("/sign-up/email", { name: "Sneaky", email: emailFor("sneaky"), password: PASSWORD, role: "admin" });
  check("cannot sign up as admin", asAdmin.status >= 400, asAdmin.status);

  const vendor = await createUser("vendor", { businessName: "Smoke Pizza Co" });
  const vendor2 = await createUser("vendor2", { businessName: "Other Pizza Co" });
  const customer = await createUser("customer");
  const admin = await createUser("admin");
  await db.collection("users").updateOne({ email: admin.email }, { $set: { role: "admin" } });
  check("roles are saved", (await api("/me", { token: vendor.token })).data?.role === "vendor");

  // tokens
  check("no token -> 401", (await api("/me")).status === 401);
  check("random token -> 401", (await api("/me", { token: "not.a.jwt" })).status === 401);
  check("customer on admin route -> 403", (await api("/admin/users", { token: customer.token })).status === 403);
  check("vendor on admin route -> 403", (await api("/admin/stats", { token: vendor.token })).status === 403);
  check("admin route works for admin", (await api("/admin/users", { token: admin.token })).status === 200);

  // menu items + free plan limit
  const item = (n) => ({
    itemName: `Smoke Pizza ${n}`,
    category: "Classic Pizzas",
    description: "Smoke test pizza with extra cheese",
    price: 10 + n,
    location: "Dhanmondi",
    images: ["https://images.unsplash.com/photo-1513104890138-7c749659a591"],
  });
  check("invalid item -> 400", (await api("/vendor/menu-items", { method: "POST", token: vendor.token, body: { itemName: "x" } })).status === 400);
  const ids = [];
  for (let n = 1; n <= 3; n++) {
    ids.push((await api("/vendor/menu-items", { method: "POST", token: vendor.token, body: item(n) })).data?.insertedId);
  }
  check("free vendor adds 3 items", ids.every(Boolean));
  check("4th item blocked on free plan", (await api("/vendor/menu-items", { method: "POST", token: vendor.token, body: item(4) })).status === 403);
  check("customer cannot add items", (await api("/vendor/menu-items", { method: "POST", token: customer.token, body: item(5) })).status === 403);
  check("other vendor cannot edit", (await api(`/vendor/menu-items/${ids[0]}`, { method: "PATCH", token: vendor2.token, body: { price: 1 } })).status === 403);
  check("pending item hidden from customers", (await api(`/menu-items/${ids[0]}`, { token: customer.token })).status === 404);

  // admin moderation
  check("vendor cannot approve", (await api(`/admin/menu-items/${ids[0]}/status`, { method: "PATCH", token: vendor.token, body: { status: "approved" } })).status === 403);
  check("admin approves", (await api(`/admin/menu-items/${ids[0]}/status`, { method: "PATCH", token: admin.token, body: { status: "approved" } })).status === 200);
  check("admin rejects", (await api(`/admin/menu-items/${ids[1]}/status`, { method: "PATCH", token: admin.token, body: { status: "rejected" } })).status === 200);
  const publicList = await api(`/menu-items?search=Smoke%20Pizza&limit=50`);
  const names = (publicList.data?.items || []).map((i) => i.itemName);
  check("only approved items are public", names.includes("Smoke Pizza 1") && !names.includes("Smoke Pizza 2"), names.join(","));

  // orders
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const order = { itemId: ids[0], deliveryDate: day(1), deliveryAddress: "House 1, Road 2, Dhaka", message: "Smoke test" };
  check("vendor cannot order", (await api("/orders", { method: "POST", token: vendor.token, body: order })).status === 403);
  check("past date rejected", (await api("/orders", { method: "POST", token: customer.token, body: { ...order, deliveryDate: "2020-01-01" } })).status === 400);
  const o1 = await api("/orders", { method: "POST", token: customer.token, body: order });
  check("customer places order", o1.status === 201, o1.status);
  check("duplicate order blocked", (await api("/orders", { method: "POST", token: customer.token, body: order })).status === 409);
  const o2 = await api("/orders", { method: "POST", token: customer.token, body: { ...order, deliveryDate: day(2) } });
  check("other vendor cannot accept", (await api(`/vendor/orders/${o1.data?.insertedId}`, { method: "PATCH", token: vendor2.token, body: { status: "accepted" } })).status === 404);
  check("vendor accepts", (await api(`/vendor/orders/${o1.data?.insertedId}`, { method: "PATCH", token: vendor.token, body: { status: "accepted" } })).status === 200);
  check("accepted order cannot be cancelled", (await api(`/customer/orders/${o1.data?.insertedId}/cancel`, { method: "PATCH", token: customer.token })).status === 400);
  check("pending order can be cancelled", (await api(`/customer/orders/${o2.data?.insertedId}/cancel`, { method: "PATCH", token: customer.token })).status === 200);

  // stats
  check("vendor stats", (await api("/vendor/stats", { token: vendor.token })).status === 200);
  check("customer stats", (await api("/customer/stats", { token: customer.token })).status === 200);
  check("admin stats", (await api("/admin/stats", { token: admin.token })).status === 200);

  // checkout session (real Stripe test mode, no payment)
  const checkout = await api("/vendor/subscription/checkout", { method: "POST", token: vendor.token });
  check("Stripe checkout session created", checkout.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(checkout.data?.url || ""), checkout.status);

  // block / unblock
  check("admin cannot block self", (await api(`/admin/users/${new ObjectId(admin.id)}/block`, { method: "PATCH", token: admin.token, body: { isBlocked: true } })).status === 403);
  check("admin blocks customer", (await api(`/admin/users/${customer.id}/block`, { method: "PATCH", token: admin.token, body: { isBlocked: true } })).status === 200);
  check("blocked user API -> 403", (await api("/me", { token: customer.token })).status === 403);
  check("blocked user cannot log in", (await authCall("/sign-in/email", { email: customer.email, password: PASSWORD })).status >= 400);
  check("admin unblocks customer", (await api(`/admin/users/${customer.id}/block`, { method: "PATCH", token: admin.token, body: { isBlocked: false } })).status === 200);
  check("unblocked user can log in", (await authCall("/sign-in/email", { email: customer.email, password: PASSWORD })).status === 200);
}

try {
  await mongo.connect();
  if (process.argv.includes("--cleanup")) {
    await cleanup();
  } else {
    await run();
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
} catch (error) {
  console.error("Smoke test crashed:", error.message);
  process.exitCode = 1;
} finally {
  await mongo.close();
}
