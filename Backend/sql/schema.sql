-- Run once on an empty database:  psql -U postgres -d fuel_delivery -f sql/schema.sql
CREATE EXTENSION IF NOT EXISTS postgis;

DROP TABLE IF EXISTS ratings, complaints, payments, tracking_logs, orders,
                     fuel_inventory, pumps, drivers, users CASCADE;
DROP TYPE IF EXISTS user_role;

CREATE TYPE user_role AS ENUM ('customer', 'driver', 'pump_owner', 'admin');

CREATE TABLE users (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT,
  password_hash TEXT NOT NULL,
  role          user_role NOT NULL DEFAULT 'customer',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE drivers (
  user_id          INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  is_available     BOOLEAN NOT NULL DEFAULT false,
  current_location GEOGRAPHY(Point, 4326),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_drivers_location ON drivers USING GIST (current_location);

CREATE TABLE pumps (
  id        SERIAL PRIMARY KEY,
  owner_id  INT NOT NULL REFERENCES users(id),
  name      TEXT NOT NULL,
  address   TEXT,
  location  GEOGRAPHY(Point, 4326) NOT NULL,
  is_open   BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX idx_pumps_location ON pumps USING GIST (location);

CREATE TABLE fuel_inventory (
  id              SERIAL PRIMARY KEY,
  pump_id         INT NOT NULL REFERENCES pumps(id) ON DELETE CASCADE,
  fuel_type       TEXT NOT NULL CHECK (fuel_type IN ('petrol', 'diesel')),
  price_per_litre NUMERIC(8,2) NOT NULL CHECK (price_per_litre > 0),
  stock_litres    NUMERIC(10,2) NOT NULL CHECK (stock_litres >= 0),  -- stock can never go negative
  UNIQUE (pump_id, fuel_type)
);

CREATE TABLE orders (
  id                SERIAL PRIMARY KEY,
  customer_id       INT NOT NULL REFERENCES users(id),
  pump_id           INT NOT NULL REFERENCES pumps(id),
  driver_id         INT REFERENCES users(id),
  fuel_type         TEXT NOT NULL,
  litres            NUMERIC(6,2) NOT NULL CHECK (litres > 0),
  fuel_cost         NUMERIC(10,2) NOT NULL,
  delivery_fee      NUMERIC(10,2) NOT NULL,
  total             NUMERIC(10,2) NOT NULL,
  status            TEXT NOT NULL DEFAULT 'requested'
                    CHECK (status IN ('requested','driver_assigned','on_the_way',
                                      'delivered','cancelled','disputed')),
  delivery_location GEOGRAPHY(Point, 4326) NOT NULL,
  otp_code          TEXT NOT NULL,
  otp_expires_at    TIMESTAMPTZ NOT NULL,
  otp_attempts      INT NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_orders_customer ON orders(customer_id);
CREATE INDEX idx_orders_driver ON orders(driver_id);

CREATE TABLE tracking_logs (
  id         SERIAL PRIMARY KEY,
  order_id   INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  driver_id  INT NOT NULL REFERENCES users(id),
  location   GEOGRAPHY(Point, 4326) NOT NULL,
  logged_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tables below are used in later weeks (payment, complaints, ratings)
CREATE TABLE payments (
  id                   SERIAL PRIMARY KEY,
  order_id             INT NOT NULL REFERENCES orders(id),
  razorpay_order_id    TEXT,
  razorpay_payment_id  TEXT,
  amount               NUMERIC(10,2) NOT NULL,
  status               TEXT NOT NULL DEFAULT 'created'
                       CHECK (status IN ('created','paid','failed','refunded')),
  refunded_amount      NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  razorpay_refund_id   TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_payments_razorpay_order ON payments (razorpay_order_id);

CREATE TABLE complaints (
  id          SERIAL PRIMARY KEY,
  order_id    INT NOT NULL REFERENCES orders(id),
  raised_by   INT NOT NULL REFERENCES users(id),
  type        TEXT NOT NULL,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_review','resolved','rejected')),
  resolution  TEXT,
  refund_amount NUMERIC(10,2) CHECK (refund_amount >= 0),
  resolved_by   INT REFERENCES users(id),
  resolved_at   TIMESTAMPTZ,
  refund_paid   BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ratings (
  id         SERIAL PRIMARY KEY,
  order_id   INT NOT NULL UNIQUE REFERENCES orders(id),
  rating     INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
