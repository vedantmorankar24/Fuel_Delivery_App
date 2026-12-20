const router = require('express').Router();
const { query } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { FUEL_TYPES, validCoords, POINT } = require('../utils');

// GET /api/pumps/nearby?lat=..&lng=..&fuel_type=petrol&litres=3&radius_km=15
// Public: shows open pumps that have enough stock, nearest first.
router.get('/nearby', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const litres = Number(req.query.litres || 1);
    const radiusKm = Number(req.query.radius_km || process.env.PUMP_SEARCH_RADIUS_KM || 15);
    const fuelType = req.query.fuel_type;

    if (!validCoords(lat, lng)) return res.status(400).json({ error: 'Valid lat and lng are required' });
    if (!FUEL_TYPES.includes(fuelType)) return res.status(400).json({ error: `fuel_type must be one of ${FUEL_TYPES.join(', ')}` });
    if (!(litres > 0)) return res.status(400).json({ error: 'litres must be greater than 0' });

    const r = await query(
      `SELECT p.id, p.name, p.address,
              ST_Y(p.location::geometry) AS lat, ST_X(p.location::geometry) AS lng,
              i.price_per_litre, i.stock_litres,
              ROUND((ST_Distance(p.location, ${POINT('$2', '$1')}) / 1000)::numeric, 2) AS distance_km
         FROM pumps p
         JOIN fuel_inventory i ON i.pump_id = p.id
        WHERE p.is_open
          AND i.fuel_type = $3
          AND i.stock_litres >= $4
          AND ST_DWithin(p.location, ${POINT('$2', '$1')}, $5)
        ORDER BY distance_km`,
      [lat, lng, fuelType, litres, radiusKm * 1000]
    );
    res.json({ count: r.rowCount, pumps: r.rows });
  } catch (e) {
    next(e);
  }
});

// POST /api/pumps  { name, address, lat, lng }   (pump owner)
router.post('/', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const { name, address } = req.body;
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!name || !validCoords(lat, lng)) return res.status(400).json({ error: 'name, lat and lng are required' });

    const r = await query(
      `INSERT INTO pumps (owner_id, name, address, location)
       VALUES ($1, $2, $3, ${POINT('$5', '$4')}) RETURNING id, name, address, is_open`,
      [req.user.id, name, address || null, lat, lng]
    );
    res.status(201).json({ pump: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// GET /api/pumps/mine   (pump owner)
router.get('/mine', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT p.id, p.name, p.address, p.is_open,
              COALESCE(json_agg(json_build_object('fuel_type', i.fuel_type,
                       'price_per_litre', i.price_per_litre, 'stock_litres', i.stock_litres))
                       FILTER (WHERE i.id IS NOT NULL), '[]') AS inventory
         FROM pumps p LEFT JOIN fuel_inventory i ON i.pump_id = p.id
        WHERE p.owner_id = $1 GROUP BY p.id ORDER BY p.id`,
      [req.user.id]
    );
    res.json({ pumps: r.rows });
  } catch (e) {
    next(e);
  }
});

// GET /api/pumps/mine/orders?limit=50   (pump owner)
// Recent orders supplied by the owner's pumps. Customer details are not included.
router.get('/mine/orders', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'limit must be 1 or more' });
    const r = await query(
      `SELECT o.id, p.name AS pump_name, o.fuel_type, o.litres, o.total, o.status, o.created_at
         FROM orders o JOIN pumps p ON p.id = o.pump_id
        WHERE p.owner_id = $1 ORDER BY o.id DESC LIMIT $2`,
      [req.user.id, Math.min(limit, 200)]
    );
    res.json({ count: r.rowCount, orders: r.rows });
  } catch (e) {
    next(e);
  }
});

// GET /api/pumps/mine/feedback?limit=50   (pump owner)
// Customer feedback on orders supplied by the owner's pumps. Customers appear by first name only.
router.get('/mine/feedback', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'limit must be 1 or more' });
    const sum = await query(
      `SELECT COUNT(*)::int AS count, ROUND(AVG(r.rating)::numeric, 2) AS average,
              COUNT(*) FILTER (WHERE r.rating = 1)::int AS r1, COUNT(*) FILTER (WHERE r.rating = 2)::int AS r2, COUNT(*) FILTER (WHERE r.rating = 3)::int AS r3,
              COUNT(*) FILTER (WHERE r.rating = 4)::int AS r4, COUNT(*) FILTER (WHERE r.rating = 5)::int AS r5 FROM ratings r JOIN orders o ON o.id = r.order_id JOIN pumps p ON p.id = o.pump_id WHERE p.owner_id = $1`, [req.user.id]);
    const row = sum.rows[0];
    const summary = { count: row.count, average: row.count ? Number(row.average) : null, distribution: { 1: row.r1, 2: row.r2, 3: row.r3, 4: row.r4, 5: row.r5 } };
    const r = await query(
      `SELECT r.id, r.order_id, r.rating, r.comment, r.created_at, split_part(c.name, ' ', 1) AS customer_name, d.name AS driver_name, p.name AS pump_name
         FROM ratings r JOIN orders o ON o.id = r.order_id JOIN pumps p ON p.id = o.pump_id
         JOIN users c ON c.id = o.customer_id LEFT JOIN users d ON d.id = o.driver_id
        WHERE p.owner_id = $1 ORDER BY r.id DESC LIMIT $2`, [req.user.id, Math.min(limit, 200)]);
    res.json({ summary, feedback: r.rows });
  } catch (e) {
    next(e);
  }
});

// PATCH /api/pumps/:id  { is_open: true | false }   (pump owner)
// Opens or closes one of the owner's pumps. A closed pump is not offered to customers.
router.patch('/:id', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Pump not found for this owner' });
    if (typeof req.body.is_open !== 'boolean') return res.status(400).json({ error: 'is_open must be true or false' });
    const r = await query(
      'UPDATE pumps SET is_open = $3 WHERE id = $1 AND owner_id = $2 RETURNING id, name, address, is_open',
      [id, req.user.id, req.body.is_open]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Pump not found for this owner' });
    res.json({ pump: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

// PUT /api/pumps/:id/inventory  { fuel_type, price_per_litre, stock_litres }   (pump owner)
router.put('/:id/inventory', auth, requireRole('pump_owner'), async (req, res, next) => {
  try {
    const { fuel_type } = req.body;
    const price = Number(req.body.price_per_litre);
    const stock = Number(req.body.stock_litres);
    if (!FUEL_TYPES.includes(fuel_type) || !(price > 0) || !(stock >= 0)) {
      return res.status(400).json({ error: 'fuel_type, price_per_litre (>0) and stock_litres (>=0) are required' });
    }
    const own = await query('SELECT 1 FROM pumps WHERE id = $1 AND owner_id = $2', [req.params.id, req.user.id]);
    if (!own.rowCount) return res.status(404).json({ error: 'Pump not found for this owner' });

    const r = await query(
      `INSERT INTO fuel_inventory (pump_id, fuel_type, price_per_litre, stock_litres)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (pump_id, fuel_type)
       DO UPDATE SET price_per_litre = EXCLUDED.price_per_litre, stock_litres = EXCLUDED.stock_litres
       RETURNING fuel_type, price_per_litre, stock_litres`,
      [req.params.id, fuel_type, price, stock]
    );
    res.json({ inventory: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
