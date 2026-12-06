const router = require('express').Router();
const crypto = require('crypto');
const Razorpay = require('razorpay');
const { pool, query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { refundPaidOrder } = require('../services/refunds');

const round2 = (n) => Math.round(n * 100) / 100;

// Creates the Razorpay client once. If the keys are missing the endpoints answer 503
// instead of crashing the whole server.
let client = null;
function gateway(res) {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    res.status(503).json({ error: 'Payments are not configured on the server (Razorpay keys are missing)' });
    return null;
  }
  if (!client) client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return client;
}

// The Razorpay SDK rejects with a plain object { statusCode, error: { description } }
const isGatewayError = (e) => e && e.statusCode && e.error;
const sendGatewayError = (res, e) =>
  res.status(502).json({ error: 'Payment gateway error: ' + (e.error.description || 'unknown error') });

// ---------- POST /api/payments/create ----------
// Step 1 of paying: the customer asks to pay for an order. The server creates a Razorpay order
// for the order total (in paise) and returns what the app needs to open Razorpay Checkout.
router.post('/create', auth, requireRole('customer'), async (req, res, next) => {
  const orderId = Number(req.body.order_id);
  if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'order_id is required' });
  const rp = gateway(res);
  if (!rp) return;

  try {
    const o = await query('SELECT id, status, total FROM orders WHERE id = $1 AND customer_id = $2', [orderId, req.user.id]);
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status === 'cancelled') return res.status(409).json({ error: 'A cancelled order cannot be paid' });

    const paid = await query(`SELECT id FROM payments WHERE order_id = $1 AND status IN ('paid', 'refunded')`, [orderId]);
    if (paid.rowCount) return res.status(409).json({ error: 'This order is already paid' });

    const amountPaise = Math.round(Number(order.total) * 100);

    // If an unpaid Razorpay order already exists for the same amount, reuse it (no duplicate orders).
    const open = await query(
      `SELECT id, razorpay_order_id, amount FROM payments WHERE order_id = $1 AND status = 'created' ORDER BY id DESC LIMIT 1`,
      [orderId]
    );
    if (open.rowCount && Math.round(Number(open.rows[0].amount) * 100) === amountPaise) {
      return res.json({
        payment_id: open.rows[0].id, key_id: process.env.RAZORPAY_KEY_ID,
        razorpay_order_id: open.rows[0].razorpay_order_id, amount: amountPaise, currency: 'INR',
      });
    }

    const rz = await rp.orders.create({
      amount: amountPaise, currency: 'INR', receipt: `order_${orderId}`, notes: { order_id: String(orderId) },
    });
    const ins = await query(
      'INSERT INTO payments (order_id, razorpay_order_id, amount) VALUES ($1, $2, $3) RETURNING id',
      [orderId, rz.id, order.total]
    );
    res.status(201).json({
      payment_id: ins.rows[0].id, key_id: process.env.RAZORPAY_KEY_ID,
      razorpay_order_id: rz.id, amount: amountPaise, currency: 'INR',
    });
  } catch (e) {
    if (isGatewayError(e)) return sendGatewayError(res, e);
    next(e);
  }
});

// ---------- POST /api/payments/verify ----------
// Step 2: after the customer pays in Razorpay Checkout, the app sends the three values Razorpay
// returned. The server checks the signature (HMAC-SHA256 of "order_id|payment_id" with the key
// secret). Only a valid signature marks the payment as paid. Never trust the app on its own.
router.post('/verify', auth, requireRole('customer'), async (req, res, next) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const ok = [razorpay_order_id, razorpay_payment_id, razorpay_signature]
    .every((v) => typeof v === 'string' && v.length > 0 && v.length <= 100);
  if (!ok) return res.status(400).json({ error: 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required' });

  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) return res.status(503).json({ error: 'Payments are not configured on the server (Razorpay keys are missing)' });

  const expected = crypto.createHmac('sha256', secret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(razorpay_signature);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(400).json({ error: 'Invalid payment signature' });
  }

  try {
    const p = await query(
      `SELECT p.id, p.order_id, p.status, p.razorpay_payment_id
         FROM payments p JOIN orders o ON o.id = p.order_id
        WHERE p.razorpay_order_id = $1 AND o.customer_id = $2`,
      [razorpay_order_id, req.user.id]
    );
    const pay = p.rows[0];
    if (!pay) return res.status(404).json({ error: 'Payment not found' });

    if (pay.status === 'paid' || pay.status === 'refunded') {
      if (pay.razorpay_payment_id === razorpay_payment_id) {
        return res.json({ ok: true, status: pay.status, order_id: pay.order_id, already_verified: true });
      }
      return res.status(409).json({ error: 'This order is already paid with a different payment' });
    }

    await query(
      `UPDATE payments SET status = 'paid', razorpay_payment_id = $2, updated_at = now() WHERE id = $1 AND status = 'created'`,
      [pay.id, razorpay_payment_id]
    );

    // Safety net: if the customer cancelled while the Razorpay window was still open and then paid,
    // the money must not stay with a cancelled order, so it is refunded straight away.
    const ord = await query('SELECT status FROM orders WHERE id = $1', [pay.order_id]);
    if (ord.rows[0] && ord.rows[0].status === 'cancelled') {
      const refund = await refundPaidOrder(pay.order_id, 'payment received after the order was cancelled');
      return res.json({
        ok: true, status: refund.status === 'refunded' ? 'refunded' : 'paid',
        order_id: pay.order_id, order_cancelled: true, refund,
      });
    }
    res.json({ ok: true, status: 'paid', order_id: pay.order_id });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/payments/pending-refunds ----------  (admin)
// Cancelled orders whose money has not been fully paid back yet (for example when Razorpay was
// unreachable at the time). Retry each one with POST /api/payments/refund { order_id, amount }.
router.get('/pending-refunds', auth, requireRole('admin'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT p.id AS payment_id, p.order_id, p.amount, p.refunded_amount,
              (p.amount - p.refunded_amount) AS to_refund, p.razorpay_payment_id, o.customer_id, p.updated_at
         FROM payments p JOIN orders o ON o.id = p.order_id
        WHERE o.status = 'cancelled' AND p.status = 'paid' AND p.refunded_amount < p.amount
        ORDER BY p.id`
    );
    res.json({ count: r.rowCount, pending: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/payments/order/:orderId ----------  (the order's customer, or an admin)
router.get('/order/:orderId', auth, requireRole('customer', 'admin'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT p.id, p.order_id, p.amount, p.status, p.razorpay_order_id, p.razorpay_payment_id,
              p.refunded_amount, p.razorpay_refund_id, p.created_at, p.updated_at
         FROM payments p JOIN orders o ON o.id = p.order_id
        WHERE p.order_id = $1 AND ($2::text = 'admin' OR o.customer_id = $3)
        ORDER BY p.id DESC LIMIT 1`,
      [req.params.orderId, req.user.role, req.user.id]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'No payment found for this order' });
    res.json({ payment: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// ---------- POST /api/payments/refund ----------  (admin)
// Either { complaint_id }  -> pays back the refund_amount recorded on that resolved complaint
// or     { order_id, amount } -> refunds an amount for an order directly.
// A payment can be refunded in parts, but never for more than was paid.
router.post('/refund', auth, requireRole('admin'), async (req, res, next) => {
  const hasComplaint = req.body.complaint_id !== undefined && req.body.complaint_id !== null;
  const hasOrder = req.body.order_id !== undefined && req.body.order_id !== null;
  if (hasComplaint === hasOrder) {
    return res.status(400).json({ error: 'Send either complaint_id, or order_id together with amount' });
  }
  const complaintId = hasComplaint ? Number(req.body.complaint_id) : null;
  let orderId = hasOrder ? Number(req.body.order_id) : null;
  let amount = hasOrder ? Number(req.body.amount) : null;

  if (hasComplaint && (!Number.isInteger(complaintId) || complaintId <= 0)) return res.status(400).json({ error: 'complaint_id must be a valid id' });
  if (hasOrder && (!Number.isInteger(orderId) || orderId <= 0)) return res.status(400).json({ error: 'order_id must be a valid id' });
  if (hasOrder && !(Number.isFinite(amount) && amount > 0)) return res.status(400).json({ error: 'amount must be greater than 0' });

  const rp = gateway(res);
  if (!rp) return;

  const db = await pool.connect();
  try {
    await db.query('BEGIN');

    if (hasComplaint) {
      const c = await db.query(
        'SELECT id, order_id, status, refund_amount, refund_paid FROM complaints WHERE id = $1 FOR UPDATE',
        [complaintId]
      );
      const cm = c.rows[0];
      if (!cm) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Complaint not found' }); }
      if (cm.status !== 'resolved' || !(Number(cm.refund_amount) > 0)) {
        await db.query('ROLLBACK');
        return res.status(409).json({ error: 'Only a resolved complaint with a refund amount can be refunded' });
      }
      if (cm.refund_paid) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'The refund for this complaint was already paid' }); }
      orderId = cm.order_id;
      amount = Number(cm.refund_amount);
    }

    const p = await db.query(
      `SELECT id, amount, refunded_amount, razorpay_payment_id FROM payments
        WHERE order_id = $1 AND status = 'paid' ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [orderId]
    );
    const pay = p.rows[0];
    if (!pay) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'No paid payment found for this order' }); }

    const remaining = round2(Number(pay.amount) - Number(pay.refunded_amount));
    if (amount > remaining) {
      await db.query('ROLLBACK');
      return res.status(400).json({ error: `Refund amount is more than what is left to refund (${remaining})` });
    }

    // Ask Razorpay first. If this fails, nothing was changed in our database.
    const notes = { order_id: String(orderId) };
    if (hasComplaint) notes.complaint_id = String(complaintId);
    const rf = await rp.payments.refund(pay.razorpay_payment_id, { amount: Math.round(amount * 100), notes });

    const newRefunded = round2(Number(pay.refunded_amount) + amount);
    const full = newRefunded >= Number(pay.amount);
    await db.query(
      'UPDATE payments SET refunded_amount = $2, razorpay_refund_id = $3, status = $4, updated_at = now() WHERE id = $1',
      [pay.id, newRefunded, rf.id, full ? 'refunded' : 'paid']
    );
    if (hasComplaint) await db.query('UPDATE complaints SET refund_paid = true WHERE id = $1', [complaintId]);
    await db.query('COMMIT');

    res.json({
      ok: true, payment_id: pay.id, refund_id: rf.id, refunded_amount: newRefunded,
      payment_status: full ? 'refunded' : 'paid',
    });
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    if (isGatewayError(e)) return sendGatewayError(res, e);
    next(e);
  } finally {
    db.release();
  }
});

module.exports = router;
