# PizzaHub Server 🍕

REST API for **PizzaHub — Pizza Ordering & Delivery Platform**. It handles menu items, orders, the admin panel, vendor subscriptions (Stripe) and dashboard statistics.

Authentication itself (sign up, sign in, Google, sessions) lives in the Next.js client with **Better Auth**. This server only **verifies the JWT** that Better Auth issues, then loads the real user from MongoDB.

- **Live API:** `https://<your-server>.vercel.app` _(add after deploying)_
- **Live site:** `https://<your-client>.vercel.app` _(add after deploying)_
- **Client repo:** https://github.com/faysaldevx/pizzahub-client
- **Server repo:** https://github.com/faysaldevx/pizzahub-server

## Tech stack

| Package | Why |
| --- | --- |
| `express` v5 | HTTP server and routing |
| `mongodb` | Native MongoDB driver (no ORM) |
| `jose` | Verifies Better Auth JWTs with the client's public keys (JWKS) |
| `stripe` | Subscription checkout + verified webhooks |
| `cors`, `dotenv` | CORS restricted to the client URL, env variables |
| `nodemon` (dev) | Auto-restart while developing |

## Key features

- JWT verification middleware with **401** for missing/invalid/expired tokens, and the user is re-read from the database on every request
- Role middlewares (`verifyAdmin`, `verifyVendor`, `verifyCustomer`) returning **403**
- Blocked users get **403 "Your account is blocked"** on every protected route
- IDs, emails and roles are **never** taken from the URL or body. The server always uses `req.user._id`
- Whitelisted fields + ownership checks on every update/delete
- Free plan limit: **3 active items**. Premium vendors get unlimited items and featured placement
- Premium is activated **only by the Stripe webhook** after signature verification (idempotent)
- Atomic order status updates (accept/reject/cancel can only happen once)
- Read-only transactions (there is no edit or delete route)
- Bonus: customer favorites stored on the user document

## Collections

Only four business collections (plus Better Auth's own `session`, `account`, `verification`, `jwks`):

| Collection | Notes |
| --- | --- |
| `users` | Written by Better Auth (client). Extra fields: `role`, `businessName`, `isBlocked`, `subscriptionPlan`, `subscriptionExpiresAt`, `stripeCustomerId`, `stripeSubscriptionId`, `phone`, `address`, `favorites` |
| `menuItems` | `vendorId, itemName, category, description, price, location, images[], status, isAvailable, vendor{name,businessName,image}, createdAt, updatedAt` |
| `orders` | `itemId, vendorId, customerId, item{itemName,image,price}, deliveryDate, deliveryAddress, message, status, statusHistory[{status,at}], createdAt` |
| `transactions` | `vendorId, plan, amount, currency, stripeSessionId (unique), stripeSubscriptionId, status, createdAt` |

Indexes are created automatically on start: `transactions.stripeSessionId` (unique), `menuItems {status, category}`, text index on `menuItems.itemName`, `orders.customerId`, `orders.vendorId`.

## Environment variables

Copy `.env.example` to `.env`:

```
PORT=8000
MONGODB_URI=
DB_NAME=pizzahub
CLIENT_URL=http://localhost:3000
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
STRIPE_PREMIUM_PRICE_ID=
```

> `MONGODB_URI` and `DB_NAME` **must be the same** as in the client (Better Auth writes users there, this server reads them).
> `CLIENT_URL` must be the exact client origin (no trailing slash). It is used for CORS **and** as the JWT issuer/audience.

## Run locally

```bash
npm install
cp .env.example .env      # then fill in the values
npm run dev               # http://localhost:8000
```

Start the client too (the server downloads the JWT public keys from `CLIENT_URL/api/auth/jwks`).

### Create an admin

Admins cannot sign up publicly. Sign up normally on the website, then:

```bash
npm run make-admin -- someone@email.com
```

Sign in again and you'll land on `/dashboard/admin`.

### Seed sample menu items

Sign up a vendor account first, then:

```bash
npm run seed -- vendor@email.com     # or the vendor's user id
```

This adds 12 approved items across all 6 categories. It never deletes anything and running it twice adds no duplicates.

### Test Stripe locally

```bash
stripe listen --forward-to localhost:8000/stripe/webhook
# copy the printed whsec_... into STRIPE_WEBHOOK_SECRET and restart the server
```

Test card: **4242 4242 4242 4242**, any future expiry date, any CVC, any ZIP.

### Smoke test (both apps running)

```bash
npm run smoke-test               # 37 checks: sign up rules, 401/403, free limit, moderation, orders, Stripe checkout, block/unblock
npm run smoke-test -- --cleanup  # deletes ONLY the smoke.*@pizzahub.test users and their items, orders, sessions
```

Use `SMOKE_CLIENT_URL` / `SMOKE_SERVER_URL` to point it at other URLs (for example the deployed apps).

## Challenge implementation notes

### 1. Advanced search + sort (`GET /menu-items`)

| Query param | Example | Effect |
| --- | --- | --- |
| `search` | `?search=pepperoni` | Case-insensitive match on `itemName` (user input is regex-escaped) |
| `category` | `?category=Meat%20Lovers` | Exact category (must be one of the 6 categories) |
| `location` | `?location=Gulshan` | Case-insensitive exact location |
| `sort` | `price_asc` / `price_desc` / `newest` | Price low→high, high→low, or newest (Premium vendors first) |
| `page` | `?page=2` | Page number (default 1) |
| `limit` | `?limit=9` | Items per page (1–50, default 9) |

Only `status: "approved"` **and** `isAvailable: true` items are returned. Response: `{ items, total, page, totalPages }`.

### 2. JWT verification middleware

```
Request
  └─ verifyToken
       ├─ no "Authorization: Bearer" header ............... 401
       ├─ jwtVerify(token, JWKS, { issuer, audience }) ..... 401 if invalid / expired
       │    (JWKS = createRemoteJWKSet(CLIENT_URL/api/auth/jwks), created ONCE and cached)
       ├─ load user from MongoDB by token "sub" ............ 401 if not found
       ├─ user.isBlocked === true .......................... 403 "Your account is blocked"
       └─ req.user = database user
  └─ verifyAdmin / verifyVendor / verifyCustomer ........... 403 if wrong role
  └─ ownership check inside the handler (vendorId / customerId === req.user._id) ... 403/404
  └─ handler
```

## API routes

🔓 public · 🔑 any logged-in user · 🧑‍🍳 vendor · 🛒 customer · 🛡️ admin

| Method | Route | Access | Description |
| --- | --- | --- | --- |
| GET | `/` | 🔓 | Health check |
| GET | `/menu-items` | 🔓 | Approved items with search/filter/sort/pagination |
| GET | `/menu-items/featured` | 🔓 | 6–12 approved items, Premium vendors first |
| GET | `/locations` | 🔓 | Distinct locations of approved items |
| GET | `/menu-items/:id` | 🔑 | Item details (unapproved items only for the owner/admin) |
| GET | `/me` | 🔑 | Current user from the database |
| PATCH | `/me` | 🔑 | Update `name, image, businessName (vendor), phone, address` only |
| GET | `/orders/:id` | 🔑 | Order details (its customer, its vendor, or admin) |
| GET | `/payment/session/:sessionId` | 🔑 | Display-only Stripe session status (owner only) |
| GET | `/vendor/stats` | 🧑‍🍳 | Vendor dashboard numbers + chart data |
| GET | `/vendor/menu-items` | 🧑‍🍳 | My items |
| POST | `/vendor/menu-items` | 🧑‍🍳 | Create item (pending). Free plan limit = 3 active |
| PATCH | `/vendor/menu-items/:id` | 🧑‍🍳 | Edit my item / toggle availability |
| DELETE | `/vendor/menu-items/:id` | 🧑‍🍳 | Delete my item |
| GET | `/vendor/orders` | 🧑‍🍳 | Orders for my items (with customer info) |
| PATCH | `/vendor/orders/:id` | 🧑‍🍳 | `{ status: "accepted" \| "rejected" }`, only while pending |
| POST | `/vendor/subscription/checkout` | 🧑‍🍳 | Create Stripe Checkout session (`mode: subscription`) → `{ url }` |
| POST | `/vendor/subscription/sync` | 🧑‍🍳 | Re-check paid Stripe checkouts and activate Premium if the webhook was missed |
| POST | `/vendor/subscription/cancel` | 🧑‍🍳 | Cancel at period end |
| GET | `/customer/stats` | 🛒 | Customer dashboard numbers + chart data |
| POST | `/orders` | 🛒 | Place an order |
| GET | `/customer/orders` | 🛒 | My orders (with vendor info) |
| PATCH | `/customer/orders/:id/cancel` | 🛒 | Cancel my pending order |
| GET | `/customer/favorites` | 🛒 | My favorite items |
| POST | `/customer/favorites/:itemId` | 🛒 | Add favorite |
| DELETE | `/customer/favorites/:itemId` | 🛒 | Remove favorite |
| GET | `/admin/stats` | 🛡️ | Platform numbers, revenue + monthly chart |
| GET | `/admin/users?search=&role=` | 🛡️ | Users list |
| GET | `/admin/users/:id` | 🛡️ | One user + counts |
| PATCH | `/admin/users/:id/block` | 🛡️ | `{ isBlocked }`. Can't block yourself or another admin. Deletes their sessions |
| GET | `/admin/menu-items?search=&status=&category=` | 🛡️ | All items |
| PATCH | `/admin/menu-items/:id/status` | 🛡️ | `approved \| rejected \| inactive \| pending` |
| DELETE | `/admin/menu-items/:id` | 🛡️ | Delete any item |
| GET | `/admin/transactions` | 🛡️ | All transactions (**read-only**) |
| POST | `/stripe/webhook` | Stripe | Signature-verified webhook |

### Order rules (`POST /orders`)

| Case | Response |
| --- | --- |
| Invalid / missing item | 400 / 404 |
| Item not approved or not available | 400 |
| Vendor ordering own item, any vendor, any admin | 403 |
| Delivery date in the past / invalid | 400 |
| Empty address | 400 |
| Same customer + item + date already pending/accepted | 409 |

### Stripe webhook events

| Event | What happens |
| --- | --- |
| `checkout.session.completed` | (paid subscription) insert `paid` transaction once per session, set `subscriptionPlan: "premium"` + `subscriptionExpiresAt` |
| `invoice.paid` | Renewal: extend `subscriptionExpiresAt` (records renewal payments) |
| `invoice.payment_failed` | Insert a `failed` transaction |
| `customer.subscription.deleted` | Back to `free`, `subscriptionExpiresAt: null` |
| `checkout.session.expired` | Insert an `expired` transaction |

**Without the webhook:** `GET /payment/session/:id` (success page) and `POST /vendor/subscription/sync` ("Check payment" button) retrieve the checkout from Stripe and, if it is `complete` + `paid`, run the same idempotent `handleCheckoutCompleted`. A cancelled subscription never re-activates Premium.

A Premium plan whose `subscriptionExpiresAt` is in the past is always treated as **free** (`getEffectivePlan`).

All errors are JSON `{ message }` with the right status code (400, 401, 403, 404, 409, 500).

## Deploy on Vercel

1. Push this repo to GitHub and import it in Vercel (no build command needed, `vercel.json` routes everything to `index.js`).
2. Add all environment variables. `CLIENT_URL` = your live client URL, no trailing slash.
3. In Stripe → Developers → Webhooks, add `https://<server-domain>/stripe/webhook` with the 5 events above and put its signing secret in `STRIPE_WEBHOOK_SECRET`. Redeploy.
4. MongoDB Atlas → Network Access → allow `0.0.0.0/0`.
