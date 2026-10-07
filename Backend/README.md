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
| PUT | /api/drivers/location | driver | lat, lng |
| PUT | /api/drivers/availability | driver | is_available (true/false) |
| POST | /api/orders | customer | fuel_type, litres, lat, lng |
| GET | /api/orders/my | customer, driver | - |
| GET | /api/orders/:id | customer, driver, admin | - |
| GET | /api/orders/:id/track | customer | - |
| PATCH | /api/orders/:id/start | driver | - |
| POST | /api/orders/:id/deliver | driver | otp, lat, lng |
| POST | /api/orders/:id/cancel | customer | - |
| POST | /api/complaints | customer, driver | order_id, type, description |
| GET | /api/complaints/my | customer, driver | - |
| GET | /api/complaints?status=open | admin | optional status filter |
| GET | /api/complaints/:id | owner of the complaint, admin | - |
| PATCH | /api/complaints/:id | admin | status (in_review / resolved / rejected), resolution, refund_amount |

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

## 4. Business rules (all editable in `.env`)

- Max litres per order: `MAX_LITRES_PER_ORDER`
- Delivery fee = `DELIVERY_BASE_FEE` + `DELIVERY_FEE_PER_KM` x distance from pump to customer
- Driver must be within `DELIVERY_PROXIMITY_M` metres of the customer to complete delivery
- OTP: 4 digits, valid 30 minutes, 5 wrong attempts allowed

## 5. Next tasks

- Retry driver assignment for orders stuck in `requested`, plus a scoring function (distance, ETA, rating)
- Razorpay test payment and refund (`payments` table is ready)
- Ratings route (table is ready)
- Socket.IO for live tracking, then the React dashboard
- Move the OTP to a hashed value and add rate limiting before any real-world use
