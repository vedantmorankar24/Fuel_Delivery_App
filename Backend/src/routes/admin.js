const router = require('express').Router();
const { query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { runAssignmentCycle } = require('../services/assignment');

// Everything in this file is for admins only (the dashboard calls it).
router.use(auth, requireRole('admin'));

const ORDER_STATUSES = ['requested', 'driver_assigned', 'on_the_way', 'delivered', 'cancelled', 'disputed'];
const ROLES = ['customer', 'driver', 'pump_owner', 'admin'];
const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(n * 100) / 100;

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// limit (default 50, at most 200) and offset (default 0); answers 400 and returns null when invalid
function paging(req, res) {
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) {
    res.status(400).json({ error: 'limit must be 1 or more and offset must be 0 or more' });
    return null;
  }
  return { limit: Math.min(limit, 200), offset };
}

// ---------- GET /api/admin/orders?status=&from=&to=&limit=&offset= ----------
router.get('/orders', async (req, res, next) => {
  try {
    const status = req.query.status || null;
    const from = req.query.from || null;
    const to = req.query.to || null;
    if (status && !ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of ${ORDER_STATUSES.join(', ')}` });
    }
    if ((from && !validDate(from)) || (to && !validDate(to))) {
      return res.status(400).json({ error: 'from and to must be dates like 2026-11-10' });
    }
    const pg = paging(req, res);
    if (!pg) return;

    const where = `WHERE ($1::text IS NULL OR o.status = $1)
                     AND ($2::date IS NULL OR o.created_at >= $2::date)
                     AND ($3::date IS NULL OR o.created_at < ($3::date + 1))`;
    const params = [status, from, to];

    const total = await query(`SELECT COUNT(*)::int AS n FROM orders o ${where}`, params);
    const r = await query(
      `SELECT o.id, o.status, o.fuel_type, o.litres, o.fuel_cost, o.delivery_fee, o.total, o.created_at,
              c.name AS customer_name, d.name AS driver_name, p.name AS pump_name, pay.status AS payment_status
         FROM orders o
         JOIN users c ON c.id = o.customer_id
         JOIN pumps p ON p.id = o.pump_id
         LEFT JOIN users d ON d.id = o.driver_id
         LEFT JOIN LATERAL (SELECT status FROM payments WHERE order_id = o.id ORDER BY id DESC LIMIT 1) pay ON true
         ${where}
        ORDER BY o.id DESC LIMIT $4 OFFSET $5`,
      [...params, pg.limit, pg.offset]
    );
    res.json({ total: total.rows[0].n, limit: pg.limit, offset: pg.offset, orders: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/orders/:id ----------
// One order with its customer, driver, pump, payments, complaints, rating and last driver positions.
// The delivery OTP is never included.
router.get('/orders/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'order id must be a number' });

    const o = await query(
      `SELECT o.id, o.status, o.fuel_type, o.litres, o.fuel_cost, o.delivery_fee, o.total, o.otp_attempts,
              o.created_at, o.updated_at, o.customer_id, o.driver_id, o.pump_id,
              ST_Y(o.delivery_location::geometry) AS lat, ST_X(o.delivery_location::geometry) AS lng
         FROM orders o WHERE o.id = $1`, [id]);
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const user = async (uid) => (uid ? (await query('SELECT id, name, email, phone, role FROM users WHERE id = $1', [uid])).rows[0] || null : null);
    const [customer, driver, pump, payments, complaints, rating, tracking] = await Promise.all([
      user(order.customer_id),
      user(order.driver_id),
      query('SELECT id, name, address, owner_id, is_open, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM pumps WHERE id = $1', [order.pump_id]).then((r) => r.rows[0] || null),
      query(`SELECT id, amount, status, razorpay_order_id, razorpay_payment_id, refunded_amount, razorpay_refund_id, created_at, updated_at
               FROM payments WHERE order_id = $1 ORDER BY id`, [id]).then((r) => r.rows),
      query(`SELECT c.id, c.type, c.description, c.status, c.resolution, c.refund_amount, c.refund_paid, c.created_at, c.resolved_at,
                    u.name AS raised_by_name, u.role AS raised_by_role
               FROM complaints c JOIN users u ON u.id = c.raised_by WHERE c.order_id = $1 ORDER BY c.id`, [id]).then((r) => r.rows),
      query('SELECT rating, comment, created_at FROM ratings WHERE order_id = $1', [id]).then((r) => r.rows[0] || null),
      query(`SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, logged_at
               FROM tracking_logs WHERE order_id = $1 ORDER BY id DESC LIMIT 20`, [id]).then((r) => r.rows),
    ]);
    res.json({ order, customer, driver, pump, payments, complaints, rating, tracking });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/stats ----------
router.get('/stats', async (req, res, next) => {
  try {
    const [byStatus, today, pay, comp, pending, rate, drivers, pumps, users] = await Promise.all([
      query('SELECT status, COUNT(*)::int AS n FROM orders GROUP BY status'),
      query(`SELECT COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status <> 'cancelled'), 0) AS order_value
               FROM orders WHERE created_at >= date_trunc('day', now())`),
      query(`SELECT COALESCE(SUM(amount) FILTER (WHERE status IN ('paid', 'refunded')), 0) AS received,
                    COALESCE(SUM(refunded_amount), 0) AS refunded FROM payments`),
      query(`SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'in_review')::int AS in_review,
                    COUNT(*)::int AS total FROM complaints`),
      query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(p.amount - p.refunded_amount), 0) AS amount
               FROM payments p JOIN orders o ON o.id = p.order_id
              WHERE o.status = 'cancelled' AND p.status = 'paid' AND p.refunded_amount < p.amount`),
      query('SELECT ROUND(AVG(rating)::numeric, 2) AS average, COUNT(*)::int AS count FROM ratings'),
      query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_available)::int AS available FROM drivers'),
      query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_open)::int AS open FROM pumps'),
      query('SELECT role, COUNT(*)::int AS n FROM users GROUP BY role'),
    ]);

    const statuses = {};
    ORDER_STATUSES.forEach((s) => { statuses[s] = 0; });
    byStatus.rows.forEach((r) => { statuses[r.status] = r.n; });
    const roles = {};
    ROLES.forEach((r) => { roles[r] = 0; });
    users.rows.forEach((r) => { roles[r.role] = r.n; });

    const received = num(pay.rows[0].received);
    const refunded = num(pay.rows[0].refunded);
    res.json({
      orders: { total: Object.values(statuses).reduce((a, b) => a + b, 0), by_status: statuses },
      today: { orders: today.rows[0].orders, order_value: round2(num(today.rows[0].order_value)) },
      payments: { received: round2(received), refunded: round2(refunded), net: round2(received - refunded) },
      complaints: comp.rows[0],
      pending_refunds: { count: pending.rows[0].n, amount: round2(num(pending.rows[0].amount)) },
      ratings: { average: rate.rows[0].count ? Number(rate.rows[0].average) : null, count: rate.rows[0].count },
      drivers: drivers.rows[0],
      pumps: pumps.rows[0],
      users: roles,
    });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/stats/daily?days=7 ----------
// Orders per day for the last N days (1 to 90), with the value of the orders that were not cancelled.
router.get('/stats/daily', async (req, res, next) => {
  try {
    const days = req.query.days === undefined ? 7 : Number(req.query.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) return res.status(400).json({ error: 'days must be a whole number from 1 to 90' });
    const r = await query(
      `SELECT to_char(g.d, 'YYYY-MM-DD') AS date, COALESCE(x.orders, 0)::int AS orders, COALESCE(x.order_value, 0) AS order_value
         FROM generate_series(current_date - ($1::int - 1), current_date, interval '1 day') AS g(d)
         LEFT JOIN (SELECT created_at::date AS day, COUNT(*) AS orders,
                           SUM(total) FILTER (WHERE status <> 'cancelled') AS order_value
                      FROM orders GROUP BY 1) x ON x.day = g.d::date
        ORDER BY g.d`,
      [days]
    );
    res.json({ days, daily: r.rows.map((row) => ({ date: row.date, orders: row.orders, order_value: round2(num(row.order_value)) })) });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/users?role=&limit=&offset= ----------  (never returns password hashes)
router.get('/users', async (req, res, next) => {
  try {
    const role = req.query.role || null;
    if (role && !ROLES.includes(role)) return res.status(400).json({ error: `role must be one of ${ROLES.join(', ')}` });
    const pg = paging(req, res);
    if (!pg) return;
    const total = await query('SELECT COUNT(*)::int AS n FROM users WHERE ($1::text IS NULL OR role::text = $1)', [role]);
    const r = await query(
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.created_at, d.is_available
         FROM users u LEFT JOIN drivers d ON d.user_id = u.id
        WHERE ($1::text IS NULL OR u.role::text = $1)
        ORDER BY u.id LIMIT $2 OFFSET $3`,
      [role, pg.limit, pg.offset]
    );
    res.json({ total: total.rows[0].n, limit: pg.limit, offset: pg.offset, users: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/pumps ----------  (all pumps with their owner and fuel stock)
router.get('/pumps', async (req, res, next) => {
  try {
    const r = await query(
      `SELECT p.id, p.name, p.address, p.is_open, u.name AS owner_name,
              COALESCE(json_agg(json_build_object('fuel_type', i.fuel_type, 'price_per_litre', i.price_per_litre,
                       'stock_litres', i.stock_litres) ORDER BY i.fuel_type) FILTER (WHERE i.id IS NOT NULL), '[]') AS inventory
         FROM pumps p JOIN users u ON u.id = p.owner_id LEFT JOIN fuel_inventory i ON i.pump_id = p.id
        GROUP BY p.id, u.name ORDER BY p.id`
    );
    res.json({ count: r.rowCount, pumps: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/admin/feedback?rating=&limit=&offset= ----------
// Customer feedback (the ratings and comments), newest first, with an overall summary.
router.get('/feedback', async (req, res, next) => {
  try {
    const rating = req.query.rating === undefined ? null : Number(req.query.rating);
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      return res.status(400).json({ error: 'rating must be a whole number from 1 to 5' });
    }
    const pg = paging(req, res);
    if (!pg) return;
    const sum = await query(`SELECT COUNT(*)::int AS count, ROUND(AVG(r.rating)::numeric, 2) AS average,
              COUNT(*) FILTER (WHERE r.rating = 1)::int AS r1, COUNT(*) FILTER (WHERE r.rating = 2)::int AS r2, COUNT(*) FILTER (WHERE r.rating = 3)::int AS r3,
              COUNT(*) FILTER (WHERE r.rating = 4)::int AS r4, COUNT(*) FILTER (WHERE r.rating = 5)::int AS r5 FROM ratings r`);
    const row = sum.rows[0];
    const summary = { count: row.count, average: row.count ? Number(row.average) : null, distribution: { 1: row.r1, 2: row.r2, 3: row.r3, 4: row.r4, 5: row.r5 } };
    const total = await query('SELECT COUNT(*)::int AS n FROM ratings WHERE ($1::int IS NULL OR rating = $1)', [rating]);
    const r = await query(
      `SELECT r.id, r.order_id, r.rating, r.comment, r.created_at, c.name AS customer_name, d.name AS driver_name, p.name AS pump_name
         FROM ratings r JOIN orders o ON o.id = r.order_id JOIN users c ON c.id = o.customer_id
         LEFT JOIN users d ON d.id = o.driver_id JOIN pumps p ON p.id = o.pump_id
        WHERE ($1::int IS NULL OR r.rating = $1) ORDER BY r.id DESC LIMIT $2 OFFSET $3`,
      [rating, pg.limit, pg.offset]
    );
    res.json({ total: total.rows[0].n, limit: pg.limit, offset: pg.offset, summary, feedback: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- POST /api/admin/retry-assignment ----------
// Runs one assignment round now: cancels (and refunds) orders that waited too long, then gives waiting orders to free drivers.
router.post('/retry-assignment', async (req, res, next) => {
  try {
    const result = await runAssignmentCycle();
    const waiting = await query(`SELECT COUNT(*)::int AS n FROM orders WHERE status = 'requested' AND driver_id IS NULL`);
    res.json({ assigned: result.assigned, cancelled: result.cancelled, still_waiting: waiting.rows[0].n });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
