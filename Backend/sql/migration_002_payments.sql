-- Run once in pgAdmin on the fuel_delivery database (keeps all your existing data).
-- Adds what the Razorpay payment and refund feature needs.
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS refunded_amount    NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  ADD COLUMN IF NOT EXISTS razorpay_refund_id TEXT,
  ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT now();

-- one payment row per Razorpay order
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_razorpay_order ON payments (razorpay_order_id);

-- marks that the refund recorded on a resolved complaint has really been paid back
ALTER TABLE complaints
  ADD COLUMN IF NOT EXISTS refund_paid BOOLEAN NOT NULL DEFAULT false;
