-- Run once in pgAdmin on the fuel_delivery database (keeps all your existing data).
-- Adds the columns the complaints feature needs.
ALTER TABLE complaints
  ADD COLUMN IF NOT EXISTS refund_amount NUMERIC(10,2) CHECK (refund_amount >= 0),
  ADD COLUMN IF NOT EXISTS resolved_by   INT REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS resolved_at   TIMESTAMPTZ;
