const { pool, query } = require('../db');
const { refundPaidOrder } = require('./refunds');
const { emitOrderStatus, emitJobAssigned } = require('./realtime');

// ---------------------------------------------------------------------------------------------
// Driver assignment
//
//   score = W_DISTANCE x (1 - distance_to_pump / search_radius)  +  W_RATING x (rating / 5)
//
// The driver with the highest score gets the order. A closer driver has a higher distance part and
// a better-rated driver has a higher rating part. The rating is a "smoothed" average, so one lucky
// 5-star rating cannot beat many good ratings, and a new driver starts at a fair default:
//
//   rating = (sum of the driver's ratings + PRIOR_RATING x PRIOR_WEIGHT) / (number of ratings + PRIOR_WEIGHT)
//
// All numbers can be changed in .env (see .env.example).
// ---------------------------------------------------------------------------------------------
const cfg = () => ({
  radiusM: Number(process.env.PUMP_SEARCH_RADIUS_KM || 15) * 1000,
  wDistance: Number(process.env.ASSIGN_WEIGHT_DISTANCE ?? 0.7),
  wRating: Number(process.env.ASSIGN_WEIGHT_RATING ?? 0.3),
  priorRating: Number(process.env.ASSIGN_PRIOR_RATING ?? 4),
  priorWeight: Number(process.env.ASSIGN_PRIOR_WEIGHT ?? 3),
});

// Picks the best free driver for a pump and locks the driver row (so two orders cannot take the same driver).
// `db` is a pg client that is inside a transaction. Returns null when no driver is free.
async function pickDriver(db, pumpId) {
  const c = cfg();
  const r = await db.query(
    `WITH pump AS (SELECT location FROM pumps WHERE id = $1)
     SELECT d.user_id,
            ST_Distance(d.current_location, pump.location) / 1000 AS distance_km,
            (COALESCE(r.total, 0) + $4::float8 * $5::float8) / (COALESCE(r.cnt, 0) + $5::float8) AS rating,
            $2::float8 * (1 - LEAST(ST_Distance(d.current_location, pump.location), $6::float8) / $6::float8)
              + $3::float8 * ((COALESCE(r.total, 0) + $4::float8 * $5::float8) / (COALESCE(r.cnt, 0) + $5::float8)) / 5 AS score
       FROM drivers d CROSS JOIN pump
       LEFT JOIN (SELECT o.driver_id, SUM(rt.rating)::float8 AS total, COUNT(*)::float8 AS cnt
                    FROM ratings rt JOIN orders o ON o.id = rt.order_id GROUP BY o.driver_id) r ON r.driver_id = d.user_id
      WHERE d.is_available AND d.current_location IS NOT NULL
        AND ST_DWithin(d.current_location, pump.location, $6::float8)
      ORDER BY score DESC, distance_km ASC
      LIMIT 1
      FOR UPDATE OF d SKIP LOCKED`,
    [pumpId, c.wDistance, c.wRating, c.priorRating, c.priorWeight, c.radiusM]
  );
  if (!r.rowCount) return null;
  const row = r.rows[0];
  return { driverId: row.user_id, distance_km: Number(row.distance_km), rating: Number(row.rating), score: Number(row.score) };
}

let busy = false;
let again = false;   // set when a call arrives while a pass is running, so one more pass runs afterwards

// Tries to give every waiting order (status requested, no driver) to the best free driver, oldest first.
// Never throws. Returns the list of assignments that were made.
async function assignWaitingOrders(limit = 20) {
  if (busy) { again = true; return []; }
  busy = true;
  const assigned = [];
  try {
    for (let pass = 0; pass < 3; pass++) {
    again = false;
    const waiting = await query(`SELECT id FROM orders WHERE status = 'requested' AND driver_id IS NULL ORDER BY id LIMIT $1`, [limit]);
    for (const w of waiting.rows) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const o = await db.query(
          `SELECT id, pump_id, customer_id FROM orders WHERE id = $1 AND status = 'requested' AND driver_id IS NULL FOR UPDATE SKIP LOCKED`, [w.id]);
        if (!o.rowCount) { await db.query('ROLLBACK'); continue; }
        const pick = await pickDriver(db, o.rows[0].pump_id);
        if (!pick) { await db.query('ROLLBACK'); continue; }
        await db.query('UPDATE drivers SET is_available = false WHERE user_id = $1', [pick.driverId]);
        await db.query(`UPDATE orders SET driver_id = $2, status = 'driver_assigned', updated_at = now() WHERE id = $1`, [w.id, pick.driverId]);
        await db.query('COMMIT');
        emitOrderStatus({ id: w.id, status: 'driver_assigned', customer_id: o.rows[0].customer_id, driver_id: pick.driverId });
        emitJobAssigned(pick.driverId, w.id);
        assigned.push({ order_id: w.id, driver_id: pick.driverId, distance_km: Math.round(pick.distance_km * 100) / 100, score: Math.round(pick.score * 1000) / 1000 });
      } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        console.error(`Assigning order ${w.id} failed: ${e.message}`);
      } finally {
        db.release();
      }
    }
    if (!again) break;
    }
  } catch (e) {
    console.error('Assigning waiting orders failed:', e.message);
  } finally {
    busy = false;
  }
  return assigned;
}

// Cancels orders that have waited for a driver longer than ASSIGNMENT_TIMEOUT_MINUTES (default 15).
// The fuel goes back to stock, and a payment that was already made is refunded. Returns the cancelled order ids.
async function expireWaitingOrders() {
  const minutes = Number(process.env.ASSIGNMENT_TIMEOUT_MINUTES ?? 15);
  const cancelled = [];
  if (!(minutes > 0)) return cancelled;
  try {
    const old = await query(
      `SELECT id FROM orders WHERE status = 'requested' AND driver_id IS NULL
          AND created_at < now() - interval '1 minute' * $1::float8 ORDER BY id`, [minutes]);
    for (const row of old.rows) {
      const db = await pool.connect();
      let done = false;
      let customerId = null;
      try {
        await db.query('BEGIN');
        const r = await db.query(
          `UPDATE orders SET status = 'cancelled', updated_at = now()
            WHERE id = $1 AND status = 'requested' AND driver_id IS NULL RETURNING pump_id, fuel_type, litres, customer_id`, [row.id]);
        if (r.rowCount) {
          const o = r.rows[0];
          await db.query('UPDATE fuel_inventory SET stock_litres = stock_litres + $1 WHERE pump_id = $2 AND fuel_type = $3', [o.litres, o.pump_id, o.fuel_type]);
          done = true;
          customerId = o.customer_id;
        }
        await db.query('COMMIT');
      } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        console.error(`Cancelling waiting order ${row.id} failed: ${e.message}`);
      } finally {
        db.release();
      }
      if (done) {
        emitOrderStatus({ id: row.id, status: 'cancelled', customer_id: customerId, driver_id: null });
        await refundPaidOrder(row.id, 'no driver was found in time');
        cancelled.push(row.id);
      }
    }
  } catch (e) {
    console.error('Cancelling old waiting orders failed:', e.message);
  }
  return cancelled;
}

// One round: cancel the orders that waited too long, then try to assign the rest.
async function runAssignmentCycle() {
  const cancelled = await expireWaitingOrders();
  const assigned = await assignWaitingOrders();
  return { cancelled, assigned };
}

module.exports = { pickDriver, assignWaitingOrders, expireWaitingOrders, runAssignmentCycle };
