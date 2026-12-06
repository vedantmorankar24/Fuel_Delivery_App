const assignment = require('../src/services/assignment');
const { get, post, put, T, resetDb, closeDb, q, q1, placeOrder, register, pay, seedRatings, setDriversAvailable, waitFor, sleep } = require('./helpers/api');

beforeEach(resetDb);
afterEach(() => {
  process.env.ASSIGN_WEIGHT_DISTANCE = '0.7'; process.env.ASSIGN_WEIGHT_RATING = '0.3'; process.env.ASSIGNMENT_TIMEOUT_MINUTES = '15';
});
afterAll(closeDb);

const statusOf = async (id) => (await q1('SELECT status FROM orders WHERE id = $1', [id])).status;
const age = (id, minutes = 20) => q(`UPDATE orders SET created_at = now() - interval '${minutes} minutes' WHERE id = $1`, [id]);

describe('scoring', () => {
  test('score = 0.7 x closeness + 0.3 x rating / 5, and a new driver starts at rating 4', async () => {
    const r = await placeOrder();
    const a = r.body.assignment;
    expect(r.body.order.driver_id).toBe(3);
    expect(a.rating).toBeCloseTo(4, 2);
    expect(a.score).toBeCloseTo(0.7 * (1 - a.distance_km / 15) + 0.3 * (a.rating / 5), 2);
  });
  test('a much better rated driver beats a nearer one', async () => {
    await seedRatings(3, 1, 20);
    await seedRatings(4, 5, 20);
    const r = await placeOrder();
    expect(r.body.order.driver_id).toBe(4);
    expect(r.body.assignment.rating).toBeCloseTo((20 * 5 + 4 * 3) / (20 + 3), 2);
  });
  test('one lucky 5-star rating is smoothed to 4.25', async () => {
    await seedRatings(3, 5, 1);
    const r = await placeOrder();
    expect(r.body.order.driver_id).toBe(3);
    expect(r.body.assignment.rating).toBeCloseTo(4.25, 2);
  });
  test('the weights can be changed: distance only picks the nearest even if rated badly', async () => {
    await seedRatings(3, 1, 20);
    await seedRatings(4, 5, 20);
    process.env.ASSIGN_WEIGHT_DISTANCE = '1';
    process.env.ASSIGN_WEIGHT_RATING = '0';
    expect((await placeOrder()).body.order.driver_id).toBe(3);
  });
  test('a busy driver is never chosen', async () => {
    await q('UPDATE drivers SET is_available = false WHERE user_id = 3');
    expect((await placeOrder()).body.order.driver_id).toBe(4);
  });
});

describe('waiting orders', () => {
  test('are assigned as soon as a driver goes online', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    expect(await statusOf(id)).toBe('requested');
    await put('/api/drivers/availability', T.driver2, { is_available: true });
    expect(await waitFor(async () => (await statusOf(id)) === 'driver_assigned')).toBe(true);
    expect((await q1('SELECT driver_id FROM orders WHERE id = $1', [id])).driver_id).toBe(4);
  });
  test('a driver without a position gets the order when the first position arrives', async () => {
    await setDriversAvailable(false);
    await q('UPDATE drivers SET current_location = NULL WHERE user_id = 3');
    const id = (await placeOrder()).body.order.id;
    await put('/api/drivers/availability', T.driver, { is_available: true });
    await sleep(300);
    expect(await statusOf(id)).toBe('requested');
    await put('/api/drivers/location', T.driver, { lat: 12.971, lng: 77.591 });
    expect(await waitFor(async () => (await statusOf(id)) === 'driver_assigned')).toBe(true);
  });
  test('a driver outside the search radius is not used', async () => {
    await setDriversAvailable(false);
    await q('UPDATE drivers SET is_available = true, current_location = ST_SetSRID(ST_MakePoint(77.6, 13.6), 4326)::geography WHERE user_id = 4');
    const id = (await placeOrder()).body.order.id;
    await sleep(300);
    expect(await statusOf(id)).toBe('requested');
  });
  test('the oldest order gets the only free driver', async () => {
    await setDriversAvailable(false);
    const c2 = await register('wait2@demo.com');
    const first = (await placeOrder()).body.order.id;
    const second = (await placeOrder(c2.token)).body.order.id;
    await q('UPDATE drivers SET is_available = true WHERE user_id = 3');
    const assigned = await assignment.assignWaitingOrders();
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toMatchObject({ order_id: first, driver_id: 3 });
    expect(await statusOf(second)).toBe('requested');
  });
});

describe('waiting too long', () => {
  test('an unpaid order is cancelled and its litres return', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    await age(id);
    expect(await assignment.expireWaitingOrders()).toEqual([id]);
    expect(await statusOf(id)).toBe('cancelled');
    expect((await q1("SELECT stock_litres FROM fuel_inventory WHERE pump_id = 1 AND fuel_type = 'petrol'")).stock_litres).toBe('500.00');
  });
  test('a paid order is also refunded', async () => {
    await setDriversAvailable(false);
    const o = await placeOrder();
    await pay(o.body.order.id, 'pay_w1');
    await age(o.body.order.id);
    await assignment.expireWaitingOrders();
    const p = await q1('SELECT status, refunded_amount FROM payments WHERE order_id = $1', [o.body.order.id]);
    expect(p.status).toBe('refunded');
    expect(Number(p.refunded_amount)).toBeCloseTo(Number(o.body.order.total), 2);
  });
  test('young orders and orders that have a driver are left alone', async () => {
    const withDriver = (await placeOrder()).body.order.id;
    await age(withDriver, 60);
    expect(await assignment.expireWaitingOrders()).toEqual([]);
    expect(await statusOf(withDriver)).toBe('driver_assigned');
    await resetDb();
    await setDriversAvailable(false);
    const young = (await placeOrder()).body.order.id;
    expect(await assignment.expireWaitingOrders()).toEqual([]);
    expect(await statusOf(young)).toBe('requested');
  });
  test('ASSIGNMENT_TIMEOUT_MINUTES=0 turns the timeout off', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    await age(id, 600);
    process.env.ASSIGNMENT_TIMEOUT_MINUTES = '0';
    expect(await assignment.expireWaitingOrders()).toEqual([]);
    expect(await statusOf(id)).toBe('requested');
  });
  test('one round cancels the old and assigns the rest', async () => {
    await setDriversAvailable(false);
    const old = (await placeOrder()).body.order.id;
    await age(old);
    const c2 = await register('wait3@demo.com');
    const fresh = (await placeOrder(c2.token)).body.order.id;
    await q('UPDATE drivers SET is_available = true WHERE user_id = 4');
    const r = await assignment.runAssignmentCycle();
    expect(r.cancelled).toEqual([old]);
    expect(r.assigned.map((a) => a.order_id)).toEqual([fresh]);
  });
});

describe('admin retry', () => {
  test('is for admins only', async () => {
    expect((await post('/api/admin/retry-assignment', null)).status).toBe(401);
    expect((await post('/api/admin/retry-assignment', T.customer)).status).toBe(403);
    expect((await post('/api/admin/retry-assignment', T.driver)).status).toBe(403);
  });
  test('assigns waiting orders and reports what it did', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    await q('UPDATE drivers SET is_available = true WHERE user_id = 3');
    const r = await post('/api/admin/retry-assignment', T.admin);
    expect(r.status).toBe(200);
    expect(r.body.assigned[0]).toMatchObject({ order_id: id, driver_id: 3 });
    expect(r.body).toMatchObject({ cancelled: [], still_waiting: 0 });
  });
});
