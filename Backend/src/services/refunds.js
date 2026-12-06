const Razorpay = require('razorpay');
const { pool } = require('../db');

const round2 = (n) => Math.round(n * 100) / 100;

let client = null;
function getClient() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  if (!client) client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return client;
}

// Pays back everything that is still refundable on the PAID payment of an order.
// It never throws. It returns one of:
//   { status: 'none' }                                   nothing was paid, so nothing to refund
//   { status: 'refunded', amount, refund_id }            the money was sent back through Razorpay
//   { status: 'pending',  amount, reason }               the refund could not be done now; an admin can
//                                                        retry it with POST /api/payments/refund
// Razorpay is asked first. Our database is changed only after Razorpay accepts the refund.
async function refundPaidOrder(orderId, reason) {
  let db;
  let amount = 0;
  try {
    db = await pool.connect();
    await db.query('BEGIN');

    const p = await db.query(
      `SELECT id, amount, refunded_amount, razorpay_payment_id FROM payments
        WHERE order_id = $1 AND status = 'paid' ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [orderId]
    );
    if (!p.rowCount) { await db.query('ROLLBACK'); return { status: 'none' }; }

    const pay = p.rows[0];
    amount = round2(Number(pay.amount) - Number(pay.refunded_amount));
    if (!(amount > 0)) { await db.query('ROLLBACK'); return { status: 'none' }; }

    const rp = getClient();
    if (!rp) {
      await db.query('ROLLBACK');
      return { status: 'pending', amount, reason: 'Payments are not configured on the server' };
    }

    const rf = await rp.payments.refund(pay.razorpay_payment_id, {
      amount: Math.round(amount * 100),
      notes: { order_id: String(orderId), reason: String(reason || '').slice(0, 100) },
    });

    await db.query(
      `UPDATE payments SET refunded_amount = $2, razorpay_refund_id = $3, status = 'refunded', updated_at = now() WHERE id = $1`,
      [pay.id, round2(Number(pay.refunded_amount) + amount), rf.id]
    );
    await db.query('COMMIT');
    return { status: 'refunded', amount, refund_id: rf.id };
  } catch (e) {
    if (db) await db.query('ROLLBACK').catch(() => {});
    const text = (e && e.error && e.error.description) || (e && e.message) || 'unknown error';
    console.error(`Automatic refund for order ${orderId} failed: ${text}`);
    return { status: 'pending', amount, reason: text };
  } finally {
    if (db) db.release();
  }
}

module.exports = { refundPaidOrder };
