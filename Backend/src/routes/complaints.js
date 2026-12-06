const router = require('express').Router();
const { pool, query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');

const TYPES = ['wrong_quantity', 'late_delivery', 'payment_issue', 'driver_behaviour', 'fuel_quality', 'other'];
const STATUSES = ['open', 'in_review', 'resolved', 'rejected'];

const COLS = `c.id, c.order_id, c.raised_by, c.type, c.description, c.status, c.resolution,
  c.refund_amount, c.refund_paid, c.resolved_by, c.resolved_at, c.created_at`;

// ---------- POST /api/complaints ----------
// A customer or a driver raises a complaint about one of their own orders.
// If the order is already delivered, it is marked "disputed" until the complaint is closed.
router.post('/', auth, requireRole('customer', 'driver'), async (req, res, next) => {
  const orderId = Number(req.body.order_id);
  const { type } = req.body;
  const description = String(req.body.description || '').trim();

  if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'order_id is required' });
  if (!TYPES.includes(type)) return res.status(400).json({ error: `type must be one of ${TYPES.join(', ')}` });
  if (description.length < 5 || description.length > 1000) {
    return res.status(400).json({ error: 'description must be 5 to 1000 characters' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const o = await client.query(
      'SELECT id, customer_id, driver_id, status FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    const order = o.rows[0];
    if (!order || (order.customer_id !== req.user.id && order.driver_id !== req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found' });
    }

    const dup = await client.query(
      `SELECT id FROM complaints WHERE order_id = $1 AND raised_by = $2 AND status IN ('open', 'in_review')`,
      [orderId, req.user.id]
    );
    if (dup.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'You already have an open complaint for this order', complaint_id: dup.rows[0].id });
    }

    const ins = await client.query(
      'INSERT INTO complaints (order_id, raised_by, type, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [orderId, req.user.id, type, description]
    );

    // Only a delivered order becomes disputed. A running delivery must not be blocked.
    let orderStatus = order.status;
    if (order.status === 'delivered') {
      await client.query(`UPDATE orders SET status = 'disputed', updated_at = now() WHERE id = $1`, [orderId]);
      orderStatus = 'disputed';
    }
    await client.query('COMMIT');

    const r = await query(`SELECT ${COLS} FROM complaints c WHERE c.id = $1`, [ins.rows[0].id]);
    res.status(201).json({ complaint: r.rows[0], order_status: orderStatus });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});

// ---------- GET /api/complaints/my ----------
router.get('/my', auth, requireRole('customer', 'driver'), async (req, res, next) => {
  try {
    const r = await query(`SELECT ${COLS} FROM complaints c WHERE c.raised_by = $1 ORDER BY c.id DESC`, [req.user.id]);
    res.json({ complaints: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/complaints?status=open ----------  (admin)
router.get('/', auth, requireRole('admin'), async (req, res, next) => {
  try {
    const status = req.query.status || null;
    if (status && !STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')}` });
    }
    const r = await query(
      `SELECT ${COLS}, u.name AS raised_by_name, u.role AS raised_by_role,
              o.total AS order_total, o.status AS order_status
         FROM complaints c
         JOIN users u ON u.id = c.raised_by
         JOIN orders o ON o.id = c.order_id
        WHERE ($1::text IS NULL OR c.status = $1)
        ORDER BY c.id DESC LIMIT 200`,
      [status]
    );
    res.json({ count: r.rowCount, complaints: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/complaints/:id ----------  (the person who raised it, or an admin)
router.get('/:id', auth, async (req, res, next) => {
  try {
    const r = await query(
      `SELECT ${COLS}, o.total AS order_total, o.status AS order_status
         FROM complaints c JOIN orders o ON o.id = c.order_id WHERE c.id = $1`,
      [req.params.id]
    );
    const c = r.rows[0];
    if (!c) return res.status(404).json({ error: 'Complaint not found' });
    if (c.raised_by !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not your complaint' });
    }
    res.json({ complaint: c });
  } catch (e) {
    next(e);
  }
});

// ---------- PATCH /api/complaints/:id ----------  (admin)
// body: { status: "in_review" | "resolved" | "rejected", resolution: "note", refund_amount: 100 }
// resolved and rejected are final. A refund can be recorded only when resolving.
router.patch('/:id', auth, requireRole('admin'), async (req, res, next) => {
  const { status } = req.body;
  const resolution = req.body.resolution === undefined ? null : String(req.body.resolution).trim();
  const hasRefund = req.body.refund_amount !== undefined && req.body.refund_amount !== null;
  const refund = hasRefund ? Number(req.body.refund_amount) : null;

  if (!['in_review', 'resolved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'status must be in_review, resolved or rejected' });
  }
  const isFinal = status !== 'in_review';
  if (isFinal && (!resolution || resolution.length < 3)) {
    return res.status(400).json({ error: 'A resolution note is required when resolving or rejecting' });
  }
  if (hasRefund) {
    if (status !== 'resolved') return res.status(400).json({ error: 'refund_amount can only be set when status is resolved' });
    if (!Number.isFinite(refund) || refund < 0) return res.status(400).json({ error: 'refund_amount must be 0 or more' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const r = await client.query(
      `SELECT c.id, c.order_id, c.status, o.total AS order_total
         FROM complaints c JOIN orders o ON o.id = c.order_id
        WHERE c.id = $1 FOR UPDATE OF c`,
      [req.params.id]
    );
    const c = r.rows[0];
    if (!c) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Complaint not found' });
    }
    if (c.status === 'resolved' || c.status === 'rejected') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Complaint is already ${c.status}` });
    }
    if (c.status === status) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Complaint is already ${status}` });
    }
    if (hasRefund && refund > Number(c.order_total)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `refund_amount cannot be more than the order total (${c.order_total})` });
    }

    await client.query(
      `UPDATE complaints
          SET status = $2,
              resolution = COALESCE($3, resolution),
              refund_amount = $4,
              resolved_by = CASE WHEN $6::boolean THEN $5::int ELSE NULL END,
              resolved_at = CASE WHEN $6::boolean THEN now() ELSE NULL END
        WHERE id = $1`,
      [c.id, status, resolution, refund, req.user.id, isFinal]
    );

    // When the last open complaint on a disputed order is closed, the order goes back to delivered.
    if (isFinal) {
      const others = await client.query(
        `SELECT 1 FROM complaints WHERE order_id = $1 AND id <> $2 AND status IN ('open', 'in_review')`,
        [c.order_id, c.id]
      );
      if (!others.rowCount) {
        await client.query(
          `UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1 AND status = 'disputed'`,
          [c.order_id]
        );
      }
    }
    await client.query('COMMIT');

    const out = await query(
      `SELECT ${COLS}, o.status AS order_status FROM complaints c JOIN orders o ON o.id = c.order_id WHERE c.id = $1`,
      [c.id]
    );
    res.json({ complaint: out.rows[0] });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});

module.exports = router;
