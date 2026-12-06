const router = require('express').Router();
const { query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');

// ---------- POST /api/ratings ----------  (customer)
// After a delivery the customer rates the order from 1 to 5, with an optional comment.
// One rating per order. The rating counts for the driver who delivered it.
router.post('/', auth, requireRole('customer'), async (req, res, next) => {
  try {
    const orderId = Number(req.body.order_id);
    const rating = Number(req.body.rating);
    const comment = req.body.comment === undefined || req.body.comment === null ? null : String(req.body.comment).trim();

    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'order_id is required' });
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'rating must be a whole number from 1 to 5' });
    if (comment !== null && comment.length > 500) return res.status(400).json({ error: 'comment must be at most 500 characters' });

    const o = await query('SELECT id, status FROM orders WHERE id = $1 AND customer_id = $2', [orderId, req.user.id]);
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'delivered' && order.status !== 'disputed') {
      return res.status(409).json({ error: 'You can rate an order only after it is delivered' });
    }

    const ins = await query(
      `INSERT INTO ratings (order_id, rating, comment) VALUES ($1, $2, $3)
       ON CONFLICT (order_id) DO NOTHING
       RETURNING id, order_id, rating, comment, created_at`,
      [orderId, rating, comment || null]
    );
    if (!ins.rowCount) return res.status(409).json({ error: 'This order is already rated' });
    res.status(201).json({ rating: ins.rows[0] });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/ratings/order/:orderId ----------  (the order's customer, its driver, or an admin)
router.get('/order/:orderId', auth, async (req, res, next) => {
  try {
    const r = await query(
      `SELECT r.id, r.order_id, r.rating, r.comment, r.created_at
         FROM ratings r JOIN orders o ON o.id = r.order_id
        WHERE r.order_id = $1 AND ($2::text = 'admin' OR o.customer_id = $3 OR o.driver_id = $3)`,
      [req.params.orderId, req.user.role, req.user.id]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'No rating found for this order' });
    res.json({ rating: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/ratings/driver/:id ----------  (a driver for himself with "me", or an admin for any driver)
// Returns the average rating, the number of ratings and the 10 most recent ones.
router.get('/driver/:id', auth, requireRole('driver', 'admin'), async (req, res, next) => {
  try {
    let driverId;
    if (req.params.id === 'me') {
      if (req.user.role !== 'driver') return res.status(400).json({ error: 'Use a driver id, or log in as a driver to use "me"' });
      driverId = req.user.id;
    } else {
      driverId = Number(req.params.id);
      if (!Number.isInteger(driverId) || driverId <= 0) return res.status(400).json({ error: 'driver id must be a number or "me"' });
      if (req.user.role === 'driver' && driverId !== req.user.id) return res.status(403).json({ error: 'You can only see your own ratings' });
    }

    const sum = await query(
      `SELECT ROUND(AVG(r.rating)::numeric, 2) AS average, COUNT(*)::int AS count
         FROM ratings r JOIN orders o ON o.id = r.order_id WHERE o.driver_id = $1`,
      [driverId]
    );
    const recent = await query(
      `SELECT r.order_id, r.rating, r.comment, r.created_at
         FROM ratings r JOIN orders o ON o.id = r.order_id
        WHERE o.driver_id = $1 ORDER BY r.id DESC LIMIT 10`,
      [driverId]
    );
    const row = sum.rows[0];
    res.json({
      driver_id: driverId,
      average: row.count ? Number(row.average) : null,
      count: row.count,
      recent: recent.rows,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
