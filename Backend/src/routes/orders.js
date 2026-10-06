const router = require('express').Router();
const crypto = require('crypto');
const { pool, query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { FUEL_TYPES, validCoords, POINT } = require('../utils');

const MAX_LITRES = Number(process.env.MAX_LITRES_PER_ORDER || 5);
const BASE_FEE = Number(process.env.DELIVERY_BASE_FEE || 30);
const PER_KM = Number(process.env.DELIVERY_FEE_PER_KM || 8);
const SEARCH_M = Number(process.env.PUMP_SEARCH_RADIUS_KM || 15) * 1000;
const DELIVERY_M = Number(process.env.DELIVERY_PROXIMITY_M || 100);
const OTP_MINUTES = 30;
const MAX_OTP_ATTEMPTS = 5;

const round2 = (n) => Math.round(n * 100) / 100;

// Columns that are safe to send to clients (otp_code is added only for the customer)
const ORDER_COLS = `o.id, o.customer_id, o.pump_id, o.driver_id, o.fuel_type, o.litres,
  o.fuel_cost, o.delivery_fee, o.total, o.status, o.created_at, o.updated_at,
  ST_Y(o.delivery_location::geometry) AS lat, ST_X(o.delivery_location::geometry) AS lng`;

// ---------- POST /api/orders ----------
// Customer requests fuel. In ONE transaction we: pick the nearest pump with stock,
// reserve the litres, calculate price, pick the nearest free driver, and create the order.
router.post('/', auth, requireRole('customer'), async (req, res, next) => {
  const fuelType = req.body.fuel_type;
  const litres = Number(req.body.litres);
  const lat = Number(req.body.lat);
  const lng = Number(req.body.lng);

  if (!FUEL_TYPES.includes(fuelType)) return res.status(400).json({ error: `fuel_type must be one of ${FUEL_TYPES.join(', ')}` });
  if (!(litres > 0) || litres > MAX_LITRES) return res.status(400).json({ error: `litres must be between 0 and ${MAX_LITRES}` });
  if (!validCoords(lat, lng)) return res.status(400).json({ error: 'Valid lat and lng are required' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // one active order per customer (prevents duplicate requests)
    const dup = await client.query(
      `SELECT id FROM orders WHERE customer_id = $1 AND status IN ('requested','driver_assigned','on_the_way')`,
      [req.user.id]
    );
    if (dup.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'You already have an active order', order_id: dup.rows[0].id });
    }

    // 1) nearest open pump with enough stock (row locked so two orders cannot take the same litres)
    const pumpRes = await client.query(
      `SELECT p.id AS pump_id, p.name, i.id AS inv_id, i.price_per_litre,
              ST_Distance(p.location, ${POINT('$2', '$1')}) / 1000 AS distance_km
         FROM pumps p JOIN fuel_inventory i ON i.pump_id = p.id
        WHERE p.is_open AND i.fuel_type = $3 AND i.stock_litres >= $4
          AND ST_DWithin(p.location, ${POINT('$2', '$1')}, $5)
        ORDER BY distance_km LIMIT 1
        FOR UPDATE OF i`,
      [lat, lng, fuelType, litres, SEARCH_M]
    );
    if (!pumpRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No pump with enough stock found nearby' });
    }
    const pump = pumpRes.rows[0];

    // 2) price = fuel + delivery fee (base + per km)
    const fuelCost = round2(Number(pump.price_per_litre) * litres);
    const deliveryFee = round2(BASE_FEE + PER_KM * Number(pump.distance_km));
    const total = round2(fuelCost + deliveryFee);

    // 3) reserve the stock
    await client.query('UPDATE fuel_inventory SET stock_litres = stock_litres - $1 WHERE id = $2', [litres, pump.inv_id]);

    // 4) nearest available driver to the pump (SKIP LOCKED: two orders cannot grab the same driver)
    const drv = await client.query(
      `SELECT d.user_id FROM drivers d
        WHERE d.is_available AND d.current_location IS NOT NULL
          AND ST_DWithin(d.current_location, (SELECT location FROM pumps WHERE id = $1), $2)
        ORDER BY ST_Distance(d.current_location, (SELECT location FROM pumps WHERE id = $1))
        LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [pump.pump_id, SEARCH_M]
    );
    const driverId = drv.rowCount ? drv.rows[0].user_id : null;
    if (driverId) await client.query('UPDATE drivers SET is_available = false WHERE user_id = $1', [driverId]);

    // 5) create the order with a 4-digit delivery OTP
    const otp = String(crypto.randomInt(1000, 10000));
    const ins = await client.query(
      `INSERT INTO orders (customer_id, pump_id, driver_id, fuel_type, litres, fuel_cost, delivery_fee,
                           total, status, delivery_location, otp_code, otp_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, ${POINT('$12', '$11')}, $10, now() + interval '${OTP_MINUTES} minutes')
       RETURNING id`,
      [req.user.id, pump.pump_id, driverId, fuelType, litres, fuelCost, deliveryFee, total,
       driverId ? 'driver_assigned' : 'requested', otp, lat, lng]
    );
    await client.query('COMMIT');

    const o = await query(`SELECT ${ORDER_COLS} FROM orders o WHERE o.id = $1`, [ins.rows[0].id]);
    res.status(201).json({
      order: { ...o.rows[0], otp },  // only the customer ever sees the OTP
      pump: { id: pump.pump_id, name: pump.name, distance_km: round2(Number(pump.distance_km)) },
      driver_assigned: Boolean(driverId),
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});

// ---------- GET /api/orders/my ----------
router.get('/my', auth, requireRole('customer', 'driver'), async (req, res, next) => {
  try {
    const col = req.user.role === 'customer' ? 'customer_id' : 'driver_id';
    const r = await query(`SELECT ${ORDER_COLS} FROM orders o WHERE o.${col} = $1 ORDER BY o.id DESC`, [req.user.id]);
    res.json({ orders: r.rows });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/orders/:id ----------
router.get('/:id', auth, async (req, res, next) => {
  try {
    const r = await query(`SELECT ${ORDER_COLS}, o.otp_code FROM orders o WHERE o.id = $1`, [req.params.id]);
    const o = r.rows[0];
    if (!o) return res.status(404).json({ error: 'Order not found' });

    const isCustomer = o.customer_id === req.user.id;
    if (!isCustomer && o.driver_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not your order' });
    }
    if (!isCustomer) delete o.otp_code;
    res.json({ order: o });
  } catch (e) {
    next(e);
  }
});

// ---------- GET /api/orders/:id/track  (customer live map: last driver position) ----------
router.get('/:id/track', auth, requireRole('customer'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT o.status, ST_Y(d.current_location::geometry) AS driver_lat,
              ST_X(d.current_location::geometry) AS driver_lng, d.updated_at
         FROM orders o LEFT JOIN drivers d ON d.user_id = o.driver_id
        WHERE o.id = $1 AND o.customer_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Order not found' });
    res.json({ tracking: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// ---------- PATCH /api/orders/:id/start  (driver: driver_assigned -> on_the_way) ----------
router.patch('/:id/start', auth, requireRole('driver'), async (req, res, next) => {
  try {
    const r = await query(
      `UPDATE orders SET status = 'on_the_way', updated_at = now()
        WHERE id = $1 AND driver_id = $2 AND status = 'driver_assigned' RETURNING id, status`,
      [req.params.id, req.user.id]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'Order is not in driver_assigned state for you' });
    res.json({ order: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// ---------- POST /api/orders/:id/deliver  { otp, lat, lng }  (driver) ----------
// Delivery is confirmed only if: order is on_the_way, OTP matches and is not expired,
// attempts are not exhausted, and the driver's GPS is near the customer's location.
router.post('/:id/deliver', auth, requireRole('driver'), async (req, res, next) => {
  try {
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    const otp = String(req.body.otp || '');
    if (!validCoords(lat, lng) || !otp) return res.status(400).json({ error: 'otp, lat and lng are required' });

    const r = await query(
      `SELECT status, otp_code, otp_attempts, otp_expires_at < now() AS expired,
              ST_Distance(delivery_location, ${POINT('$4', '$3')}) AS dist_m
         FROM orders WHERE id = $1 AND driver_id = $2`,
      [req.params.id, req.user.id, lat, lng]
    );
    const o = r.rows[0];
    if (!o) return res.status(404).json({ error: 'Order not found for this driver' });
    if (o.status !== 'on_the_way') return res.status(409).json({ error: `Order is ${o.status}, not on_the_way` });
    if (o.otp_attempts >= MAX_OTP_ATTEMPTS) return res.status(429).json({ error: 'Too many wrong OTP attempts. Contact support.' });
    if (o.expired) return res.status(410).json({ error: 'OTP expired. Contact support.' });
    if (o.dist_m > DELIVERY_M) {
      return res.status(403).json({ error: `You are too far from the customer (${Math.round(o.dist_m)} m). Must be within ${DELIVERY_M} m.` });
    }
    if (otp !== o.otp_code) {
      await query('UPDATE orders SET otp_attempts = otp_attempts + 1 WHERE id = $1', [req.params.id]);
      return res.status(400).json({ error: 'Wrong OTP', attempts_left: MAX_OTP_ATTEMPTS - o.otp_attempts - 1 });
    }

    await query(`UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1`, [req.params.id]);
    await query('UPDATE drivers SET is_available = true WHERE user_id = $1', [req.user.id]);
    res.json({ ok: true, status: 'delivered' });
  } catch (e) {
    next(e);
  }
});

// ---------- POST /api/orders/:id/cancel  (customer, before the driver is on the way) ----------
router.post('/:id/cancel', auth, requireRole('customer'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `UPDATE orders SET status = 'cancelled', updated_at = now()
        WHERE id = $1 AND customer_id = $2 AND status IN ('requested','driver_assigned')
        RETURNING pump_id, fuel_type, litres, driver_id`,
      [req.params.id, req.user.id]
    );
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Order cannot be cancelled now' });
    }
    const o = r.rows[0];
    await client.query(
      'UPDATE fuel_inventory SET stock_litres = stock_litres + $1 WHERE pump_id = $2 AND fuel_type = $3',
      [o.litres, o.pump_id, o.fuel_type]
    );
    if (o.driver_id) await client.query('UPDATE drivers SET is_available = true WHERE user_id = $1', [o.driver_id]);
    await client.query('COMMIT');
    res.json({ ok: true, status: 'cancelled' });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});

module.exports = router;
