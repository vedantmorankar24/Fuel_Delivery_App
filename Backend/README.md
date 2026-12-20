# Fuel Delivery Backend (Member 1)

Node.js + Express + PostgreSQL/PostGIS REST API.

## 1. Setup

1. Install Node.js (LTS), PostgreSQL and the **PostGIS** extension (on Windows, tick PostGIS in Stack Builder).
2. Create the database:
   ```
   psql -U postgres -c "CREATE DATABASE fuel_delivery;"
   psql -U postgres -d fuel_delivery -f sql/schema.sql
   psql -U postgres -d fuel_delivery -f sql/seed.sql
   ```
3. Copy `.env.example` to `.env` and fill in `DATABASE_URL` and `JWT_SECRET`.
4. Install and run:
   ```
   npm install
   npm run dev
   ```
5. Open http://localhost:5000/api/health - you should see `{"status":"ok"}`.

Seed users (password for all: `password123`): `customer@demo.com`, `driver1@demo.com`,
`driver2@demo.com`, `owner@demo.com`, `admin@demo.com`.
Seed coordinates are placeholders - change them in `sql/seed.sql` to points near your college, then re-run the schema and seed files.

## 2. API list (share this with Members 2 and 3)

Send `Authorization: Bearer <token>` on every protected route.

| Method | Endpoint | Role | Body / query |
|---|---|---|---|
| POST | /api/auth/register | public | name, email, phone, password, role (customer / driver / pump_owner) |
| POST | /api/auth/login | public | email, password |
| GET | /api/auth/me | any | - |
| GET | /api/pumps/nearby | public | lat, lng, fuel_type, litres, radius_km |
| POST | /api/pumps | pump_owner | name, address, lat, lng |
| GET | /api/pumps/mine | pump_owner | - |
| PUT | /api/pumps/:id/inventory | pump_owner | fuel_type, price_per_litre, stock_litres |
| PATCH | /api/pumps/:id | pump_owner | is_open (true or false) |
| PUT | /api/drivers/location | driver | lat, lng |
| PUT | /api/drivers/availability | driver | is_available (true/false) |
| POST | /api/orders | customer | fuel_type, litres, lat, lng |
| GET | /api/orders/my | customer, driver | - |
| GET | /api/orders/:id | customer, driver, admin | - |
| GET | /api/orders/:id/track | customer | - |
| PATCH | /api/orders/:id/start | driver | - |
| POST | /api/orders/:id/deliver | driver | otp, lat, lng |
| POST | /api/orders/:id/cancel | customer | - |
| POST | /api/orders/:id/resend-otp | customer | - |
| POST | /api/complaints | customer, driver | order_id, type, description |
| GET | /api/complaints/my | customer, driver | - |
| GET | /api/complaints?status=open | admin | optional status filter |
| GET | /api/complaints/:id | owner of the complaint, admin | - |
| PATCH | /api/complaints/:id | admin | status (in_review / resolved / rejected), resolution, refund_amount |
| POST | /api/payments/create | customer | order_id |
| POST | /api/payments/verify | customer | razorpay_order_id, razorpay_payment_id, razorpay_signature |
| GET | /api/payments/order/:orderId | customer (own order), admin | - |
| POST | /api/payments/refund | admin | complaint_id, or order_id with amount |
| GET | /api/payments/pending-refunds | admin | - |
| POST | /api/ratings | customer | order_id, rating (1 to 5), comment (optional) |
| GET | /api/ratings/order/:orderId | customer, driver of the order, admin | - |
| GET | /api/ratings/driver/:id | driver (`me` or own id), admin | - |
| GET | /api/pumps/mine/orders | pump_owner | limit (query) |
| GET | /api/pumps/mine/feedback | pump_owner | limit (query) |
| GET | /api/admin/orders | admin | status, from, to, limit, offset (query) |
| GET | /api/admin/orders/:id | admin | - |
| GET | /api/admin/stats | admin | - |
| GET | /api/admin/stats/daily | admin | days (query, 1 to 90) |
| GET | /api/admin/users | admin | role, limit, offset (query) |
| GET | /api/admin/pumps | admin | - |
| GET | /api/admin/feedback | admin | rating, limit, offset (query) |
| POST | /api/admin/retry-assignment | admin | - |

Order status flow: `requested` -> `driver_assigned` -> `on_the_way` -> `delivered` (or `cancelled`).

## 3. Test the whole flow in Postman (about 10 minutes)

1. Login as `driver1@demo.com`, save the token. `PUT /api/drivers/availability` with `{"is_available": true}`
   and `PUT /api/drivers/location` with `{"lat": 12.9720, "lng": 77.5950}`.
2. Login as `customer@demo.com`. `GET /api/pumps/nearby?lat=12.9716&lng=77.5946&fuel_type=petrol&litres=3`.
3. `POST /api/orders` with `{"fuel_type":"petrol","litres":3,"lat":12.9716,"lng":77.5946}`.
   The response shows the price, the nearest pump, the assigned driver flag, and the **OTP**.
4. As the driver: `PATCH /api/orders/<id>/start`.
5. As the driver: `POST /api/orders/<id>/deliver` with the OTP and a lat/lng **far away** -> you get "too far".
   Try again with the customer's lat/lng and a wrong OTP -> "Wrong OTP".
   Then use the right OTP and location -> `delivered`.

Complaint types: wrong_quantity, late_delivery, payment_issue, driver_behaviour, fuel_quality, other.
A complaint on a delivered order sets the order to `disputed` until every complaint on it is resolved or rejected.
If you already have a database, run `sql/migration_001_complaints.sql` once in pgAdmin to add the new columns.

### Razorpay payment (test mode)

1. Create a free Razorpay account, switch the dashboard to **Test Mode**, and generate API keys.
2. Put them in your `.env` (never on GitHub): `RAZORPAY_KEY_ID=rzp_test_...` and `RAZORPAY_KEY_SECRET=...`
3. Run `sql/migration_002_payments.sql` once in pgAdmin on your existing database, then `npm install`.
4. Payment flow: the app calls `POST /api/payments/create`, opens Razorpay Checkout with the returned values, then sends
   the three values Razorpay returns to `POST /api/payments/verify`. Only a valid signature marks the order paid.
5. Optional: set `REQUIRE_PAYMENT_BEFORE_START=true` so the driver cannot start a trip until the order is paid.
6. Try it in the browser: set `ENABLE_TEST_PAGE=true`, restart, and open `http://localhost:5000/tools/razorpay-test.html`.
   Test payment: UPI ID `success@razorpay`, or a Razorpay test card with any future expiry date and any CVV.
7. Cancelling a **paid** order refunds the whole remaining amount automatically (`POST /api/orders/:id/cancel`).
   The response then has a `refund` block: `refunded` (money sent back), or `pending` with a `reason` if Razorpay
   could not be reached. Pending refunds are listed by `GET /api/payments/pending-refunds`; retry them with
   `POST /api/payments/refund` using `order_id` and `amount`. If a customer pays after cancelling (the Razorpay
   window was still open), `/api/payments/verify` refunds that payment straight away.
8. Refund: `POST /api/payments/refund` with `complaint_id` (pays back the refund amount recorded on a resolved
   complaint) or with `order_id` and `amount`. A payment can be refunded in parts but never for more than was paid.

Resend OTP: `POST /api/orders/:id/resend-otp` gives the customer a new OTP (another 30 minutes, wrong-attempt counter reset)
while the order is assigned or on the way. The old OTP stops working.
Ratings: a customer rates a delivered order 1 to 5 (one rating per order). A driver sees his average and recent ratings at
`GET /api/ratings/driver/me`.

### Admin dashboard

Open `http://localhost:5000/dashboard/` and sign in with `admin@demo.com` and `password123` (only admin accounts are accepted).
Overview: statistics cards and orders per day. Orders: filter by status and dates, click a row for the order's payments,
complaints, rating and last driver position.
Complaints: filter by status, open a complaint to mark it in review, resolve it (with an optional refund amount) or reject it,
and pay a recorded refund back through Razorpay with one button. Refunds: paid orders that were cancelled but not fully
paid back yet, with a Refund button for each. The Overview cards for open complaints and pending refunds open these tabs.
The complaints endpoints now also return `refund_paid`.

Pump owner panel: sign in at the same address with a pump owner account (demo: `owner@demo.com` and `password123`).
My pumps: edit the price and stock of each fuel, open or close a pump (a closed pump is not offered to customers) and add a new
pump. Orders: the orders at the owner's pumps, without customer details. The page loads React from a CDN, so it needs an internet connection and no install.
Using it from another address (for example Live Server): open `dashboard/index.html?api=http://localhost:5000`.

### Driver assignment

The driver with the best score gets an order: `score = 0.7 x closeness to the pump + 0.3 x rating / 5`, where closeness is
`1 - distance / search radius`. The rating is smoothed, `(sum of ratings + 4 x 3) / (number of ratings + 3)`, so one lucky 5-star
rating cannot beat many good ones and a new driver starts at 4. `POST /api/orders` returns the `assignment` details
(distance_km, rating, score). The weights, the starting rating and its weight are settings in `.env` (see `.env.example`).

Waiting orders (no free driver) are retried when a driver goes online or sends a position, every `ASSIGNMENT_RETRY_SECONDS`
(default 30, 0 turns the timer off), and on demand with `POST /api/admin/retry-assignment`. An order that waits longer than
`ASSIGNMENT_TIMEOUT_MINUTES` (default 15) is cancelled, its fuel returns to stock, and a payment already made is refunded.

### Security

- **Login:** 10 failed attempts for one account (any capitalisation) lock that account for 15 minutes, and 30 failed attempts from one
  place block that place for 15 minutes. Successful logins are never counted. Restarting the server clears the counters.
- **Sign-up:** 20 new accounts per hour per place. Passwords must be 8 to 72 characters, and the email must look valid.
- **Requests:** 300 per minute per place (the health check is exempt). Bodies larger than 100 KB get 413, and invalid JSON gets 400.
- **Headers:** security headers (helmet), API answers are never cached, and the server name is hidden. The content security policy
  is off because the dashboard uses inline scripts and a CDN.
- **CORS:** open by default. Set `CORS_ORIGINS` to a comma separated list to allow only those website addresses.
  Mobile apps and curl send no Origin and always work.
- **Behind a hosting proxy** set `TRUST_PROXY=1`, so limits count each visitor and not the proxy.
- **Start-up:** the server stops with a clear message if `DATABASE_URL` or `JWT_SECRET` is missing, and warns if the secret is short.
- All numbers are settings in `.env` (see `.env.example`). Run `npm install` once after updating.
- Known limit: the delivery OTP is stored as plain text, because the customer must be able to see it again. It expires after 30 minutes
  and allows 5 wrong attempts.

### Automated tests

`npm test` runs 250+ tests (Jest and Supertest) in about 30 seconds: login and roles, pumps, orders, OTP delivery,
driver assignment, payments and refunds, complaints, ratings, the admin API and the security rules. `npm run test:coverage`
also prints how much of the code the tests run (about 91%).

- PostgreSQL with PostGIS must be running, and `DATABASE_URL` must be set in `.env`.
- The tests use their **own database**, your `DATABASE_URL` with `_test` added to the name (`fuel_delivery_test`). It is created
  automatically, and your real data is never touched. To use another one set `TEST_DATABASE_URL` in `.env` (the name must end with `_test`).
- Every test file starts from a fresh copy of `sql/schema.sql` and `sql/seed.sql`.
- Razorpay is replaced by a stand-in (`tests/helpers/razorpay-mock.js`), so no real payment or refund is ever made.
- The settings that matter (fees, limits, scoring weights) are fixed by `tests/setup-env.js`, so the results do not depend on your `.env`.
- `.github/workflows/backend-tests.yml` runs the same tests on GitHub for every push (copy it to the root of the repository).

### Live tracking (Socket.IO)

The apps no longer have to ask for the driver's position. The server pushes it over a WebSocket on the same port as the API
(the REST endpoint `GET /api/orders/:id/track` still works, for example as a fallback).

- **Connect** with the JWT from login: `io('http://<server>:5000', { auth: { token } })`. A missing or bad token is refused.
- **Ask to follow an order:** `socket.emit('track:order', { order_id: 12 }, (answer) => ...)` gives
  `{ ok, order: { id, status, driver_location } }`. A customer may follow his own orders, a driver the orders assigned to him,
  and an admin any order. Anyone else gets `Order not found`. `socket.emit('untrack:order', { order_id: 12 })` stops it.
- **Messages received:**

| Message | Contents | Who gets it |
|---|---|---|
| `driver:location` | `order_id, lat, lng, at` | People who followed the order, while it is active |
| `order:status` | `order_id, status, driver_id, at` | The order's customer and driver (no need to follow it), and people who follow it |
| `job:assigned` | `order_id, at` | The driver, when an order is given to him |

- The driver's position is never sent once an order is delivered or cancelled, and not to anyone who is not allowed to follow it.
- Try it: set `ENABLE_TEST_PAGE=true` in `.env`, open `http://localhost:5000/tools/live-tracking.html` in two windows (a customer and the driver).
- Flutter example (check the details against the `socket_io_client` package documentation):

```dart
import 'package:socket_io_client/socket_io_client.dart' as IO;

final socket = IO.io('http://<server>:5000',
    IO.OptionBuilder().setTransports(['websocket']).setAuth({'token': token}).build());
socket.onConnect((_) => socket.emitWithAck('track:order', {'order_id': orderId}, ack: (answer) => print(answer)));
socket.on('driver:location', (data) => print(data));   // { order_id, lat, lng, at }
socket.on('order:status', (data) => print(data));      // { order_id, status, driver_id, at }
```

### Deployment

Full step-by-step guide: `Deployment_Guide.docx`. In short:

- **Render (free) with the included Blueprint:** put `render.yaml` in the root of the repository, then on Render choose New > Blueprint.
  It creates the web service and a PostgreSQL database (PostGIS is supported). The server creates its own tables on the first start
  (`AUTO_DB_SETUP=true`), and `AUTO_SEED=true` adds the demo accounts. Set `TRUST_PROXY=1` (the Blueprint does).
- **Docker:** `docker compose up --build` runs the API and PostgreSQL with PostGIS. First time only:
  `docker compose run --rm api npm run db:setup -- --seed`.
- **Database tools:** `npm run db:setup` creates the tables (`-- --seed` adds the demo data). It refuses to run on a database that
  already has users, unless you add `--force`, because it deletes everything. `npm run user:create -- --email ... --name ... --role admin`
  creates an account (set the password in `NEW_USER_PASSWORD`). Use it to make your own admin on a public server.
- Settings for hosting: `DATABASE_SSL=true` when the database needs an encrypted connection, `TRUST_PROXY=1` behind a hosting proxy,
  `NODE_ENV=production`, a long random `JWT_SECRET`, and `ENABLE_TEST_PAGE=false`.
- Free hosting sleeps after about 15 minutes without traffic and needs about a minute to wake up. Open `/api/health` before a demo.

### Fuel Relay dashboard (all four roles)

`http://localhost:5000/dashboard/` has one sign-in for four roles, with quick demo buttons (Admin, Pump owner, Customer, Driver):

- **Customer:** track the order (map, delivery progress, driver card with call and message, delivery OTP, pay, cancel), order fuel, my orders and **feedback** (stars and a comment after delivery).
- **Driver:** go online or offline, the active delivery (pickup pump, destination, directions, start trip, verify the delivery OTP, a demo drive), and completed deliveries with his rating.
- **Pump owner:** pump status, inventory (update stock and price), pump orders, add a pump, and the customer feedback on his pumps.
- **Admin:** overview, orders (with a tracking panel), complaints, refunds, and the **customer feedback** (average, star bars, filter, comments).
- **Bright and dark mode:** the moon or sun button in the header; the choice is remembered. The page follows the device setting at first.
- Customer feedback endpoints: `GET /api/admin/feedback` and `GET /api/pumps/mine/feedback` (customers appear by first name only). `GET /api/orders/:id` now also returns `pump_name`, `pump_address`, `pump_lat`, `pump_lng`, `driver_name` and `driver_phone`.

### Live Demo Console (for presentations)

Open `http://localhost:5000/dashboard/demo.html` (or use the link in the admin dashboard header). One screen with the customer, the driver,
a live map, and the admin and pump owner. Press **Sign in demo accounts**, then use the buttons from left to right: find pumps, driver online,
place order, pay (Razorpay test), start trip, safety tests (wrong OTP, too far), drive, deliver, complaint, admin refund, cancel, a waiting order
and the owner's price and open/close buttons. It uses the real API and live tracking. The map and Razorpay Checkout load from the internet.
`?fast=1` makes the driver drive quickly (used by the automated test).

## 4. Business rules (all editable in `.env`)

- Max litres per order: `MAX_LITRES_PER_ORDER`
- Delivery fee = `DELIVERY_BASE_FEE` + `DELIVERY_FEE_PER_KM` x distance from pump to customer
- Driver must be within `DELIVERY_PROXIMITY_M` metres of the customer to complete delivery
- OTP: 4 digits, valid 30 minutes, 5 wrong attempts allowed

## 5. Next tasks

- Retry driver assignment for orders stuck in `requested`, plus a scoring function (distance, ETA, rating)
- A Razorpay webhook as a backup to /verify, and hashing the OTP
- Ratings route (table is ready)
- Socket.IO for live tracking, then the React dashboard
- Move the OTP to a hashed value and add rate limiting before any real-world use
