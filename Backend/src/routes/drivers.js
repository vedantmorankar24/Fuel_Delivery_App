const router = require('express').Router();
const { query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { validCoords, POINT } = require('../utils');
const { assignWaitingOrders } = require('../services/assignment');
const { emitDriverLocation } = require('../services/realtime');

router.use(auth, requireRole('driver'));

// PUT /api/drivers/location  { lat, lng }
// The driver app calls this every few seconds. If the driver has an active order,
// the point is also saved in tracking_logs (the customer's live map reads this).
router.put('/location', async (req, res, next) => {
  try {
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!validCoords(lat, lng)) return res.status(400).json({ error: 'Valid lat and lng are required' });

    await query(
      `UPDATE drivers SET current_location = ${POINT('$3', '$2')}, updated_at = now() WHERE user_id = $1`,
      [req.user.id, lat, lng]
    );
    const logged = await query(
      `INSERT INTO tracking_logs (order_id, driver_id, location)
       SELECT id, $1, ${POINT('$3', '$2')} FROM orders
        WHERE driver_id = $1 AND status IN ('driver_assigned', 'on_the_way') RETURNING order_id`,
      [req.user.id, lat, lng]
    );
    logged.rows.forEach((row) => emitDriverLocation(row.order_id, lat, lng));   // live: people tracking these orders
    assignWaitingOrders().catch(() => {}); // a waiting order may now have a driver in range
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

// PUT /api/drivers/availability  { is_available: true|false }
router.put('/availability', async (req, res, next) => {
  try {
    if (typeof req.body.is_available !== 'boolean') {
      return res.status(400).json({ error: 'is_available must be true or false' });
    }
    const active = await query(
      `SELECT 1 FROM orders WHERE driver_id = $1 AND status IN ('driver_assigned', 'on_the_way')`,
      [req.user.id]
    );
    if (active.rowCount && req.body.is_available) {
      return res.status(409).json({ error: 'You have an active delivery' });
    }
    await query('UPDATE drivers SET is_available = $2 WHERE user_id = $1', [req.user.id, req.body.is_available]);
    if (req.body.is_available) assignWaitingOrders().catch(() => {}); // give waiting orders to this driver
    res.json({ ok: true, is_available: req.body.is_available });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
