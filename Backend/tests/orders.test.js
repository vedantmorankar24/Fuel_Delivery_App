const { get, post, patch, T, resetDb, closeDb, q, q1, placeOrder, register, pay, start, deliver, setDriversAvailable, signature } = require('./helpers/api');

beforeEach(resetDb);
afterEach(() => { delete process.env.REQUIRE_PAYMENT_BEFORE_START; process.env.REQUIRE_PAYMENT_BEFORE_START = 'false'; });
afterAll(closeDb);

const stock = async () => (await q1("SELECT stock_litres FROM fuel_inventory WHERE pump_id = 1 AND fuel_type = 'petrol'")).stock_litres;

describe('creating an order', () => {
  test('picks the nearest pump and driver, prices it and makes an OTP', async () => {
    const r = await placeOrder();
    expect(r.status).toBe(201);
    expect(r.body.driver_assigned).toBe(true);
    expect(r.body.pump.id).toBe(1);
    expect(r.body.order).toMatchObject({ status: 'driver_assigned', driver_id: 3, fuel_cost: '315.00', litres: '3.00' });
    expect(r.body.order.otp).toMatch(/^\d{4}$/);
  });
  test('delivery fee is 30 plus 8 per kilometre, and the total adds up', async () => {
    const r = await placeOrder();
    const fee = Number(r.body.order.delivery_fee);
    expect(fee).toBeCloseTo(30 + 8 * r.body.pump.distance_km, 1);
    expect(Number(r.body.order.total)).toBeCloseTo(315 + fee, 2);
  });
  test('reserves the litres', async () => {
    await placeOrder();
    expect(await stock()).toBe('497.00');
  });
  test.each([
    ['more than 5 litres', { litres: 6 }, /between 0 and 5/],
    ['0 litres', { litres: 0 }, /between 0 and 5/],
    ['litres that are not a number', { litres: 'abc' }, /between 0 and 5/],
    ['an unknown fuel', { fuel_type: 'gas' }, /fuel_type must be one of/],
    ['an impossible position', { lat: 999 }, /Valid lat and lng/],
  ])('refuses %s', async (_label, change, message) => {
    const r = await placeOrder(T.customer, { fuel_type: 'petrol', litres: 3, lat: 12.9716, lng: 77.5946, ...change });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(message);
  });
  test('a second active order is refused and names the first', async () => {
    const first = await placeOrder();
    const r = await placeOrder();
    expect(r.status).toBe(409);
    expect(r.body.order_id).toBe(first.body.order.id);
  });
  test('no stock nearby, or too far from any pump, gives 404', async () => {
    await q("UPDATE fuel_inventory SET stock_litres = 1 WHERE fuel_type = 'petrol'");
    expect((await placeOrder()).status).toBe(404);
    await resetDb();
    expect((await placeOrder(T.customer, { fuel_type: 'petrol', litres: 3, lat: 20, lng: 70 })).status).toBe(404);
  });
  test('without a free driver the order waits, with its litres reserved', async () => {
    await setDriversAvailable(false);
    const r = await placeOrder();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ driver_assigned: false, assignment: null });
    expect(r.body.order.status).toBe('requested');
    expect(await stock()).toBe('497.00');
  });
  test('only customers can order', async () => {
    expect((await placeOrder(T.driver)).status).toBe(403);
    expect((await placeOrder(null)).status).toBe(401);
  });
});

describe('reading orders', () => {
  test('only the customer sees the OTP', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    expect((await get(`/api/orders/${id}`, T.customer)).body.order.otp_code).toBe(o.body.order.otp);
    expect((await get(`/api/orders/${id}`, T.driver)).body.order.otp_code).toBeUndefined();
    const admin = await get(`/api/orders/${id}`, T.admin);
    expect(admin.status).toBe(200);
    expect(admin.body.order.otp_code).toBeUndefined();
  });
  test('strangers and unknown ids are refused', async () => {
    const o = await placeOrder();
    const other = await register('c2@demo.com');
    const r = await get(`/api/orders/${o.body.order.id}`, other.token);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('Not your order');
    expect((await get('/api/orders/9999', T.customer)).status).toBe(404);
  });
  test('"my" lists the customer\'s orders and the driver\'s orders', async () => {
    await placeOrder();
    expect((await get('/api/orders/my', T.customer)).body.orders).toHaveLength(1);
    expect((await get('/api/orders/my', T.driver)).body.orders).toHaveLength(1);
    expect((await get('/api/orders/my', T.driver2)).body.orders).toHaveLength(0);
  });
  test('tracking gives the status and the driver\'s position', async () => {
    const o = await placeOrder();
    const r = await get(`/api/orders/${o.body.order.id}/track`, T.customer);
    expect(r.status).toBe(200);
    expect(r.body.tracking.status).toBe('driver_assigned');
    expect(r.body.tracking.driver_lat).toBeCloseTo(12.972, 3);
    expect((await get(`/api/orders/${o.body.order.id}/track`, T.driver)).status).toBe(403);
  });
});

describe('starting the trip', () => {
  test('only the assigned driver can start, and only once', async () => {
    const id = (await placeOrder()).body.order.id;
    const wrong = await start(id, T.driver2);
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatch(/not in driver_assigned state/);
    expect((await start(id)).body.order.status).toBe('on_the_way');
    expect((await start(id)).status).toBe(409);
    expect((await start(id, T.customer)).status).toBe(403);
  });
  test('with REQUIRE_PAYMENT_BEFORE_START the trip waits for the payment', async () => {
    process.env.REQUIRE_PAYMENT_BEFORE_START = 'true';
    const id = (await placeOrder()).body.order.id;
    const blocked = await start(id);
    expect(blocked.status).toBe(402);
    expect(blocked.body.error).toMatch(/Payment is required/);
    await pay(id);
    expect((await start(id)).status).toBe(200);
  });
});

describe('delivery with OTP and GPS', () => {
  let id, otp;
  beforeEach(async () => { const o = await placeOrder(); id = o.body.order.id; otp = o.body.order.otp; await start(id); });

  test('the right OTP at the customer\'s position delivers the order and frees the driver', async () => {
    const r = await deliver(id, otp);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('delivered');
    expect((await q1('SELECT is_available FROM drivers WHERE user_id = 3')).is_available).toBe(true);
    expect((await deliver(id, otp)).status).toBe(409);
  });
  test('a wrong OTP is refused and counts the attempt', async () => {
    const wrong = otp === '0000' ? '1111' : '0000';
    const r = await deliver(id, wrong);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: 'Wrong OTP', attempts_left: 4 });
  });
  test('a driver who is too far away is refused, even with the right OTP', async () => {
    const r = await deliver(id, otp, T.driver, 12.99, 77.62);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/too far/);
    expect((await q1('SELECT status FROM orders WHERE id = $1', [id])).status).toBe('on_the_way');
  });
  test('five wrong attempts lock the order', async () => {
    const wrong = otp === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i++) await deliver(id, wrong);
    const r = await deliver(id, otp);
    expect(r.status).toBe(429);
  });
  test('an expired OTP gives 410', async () => {
    await q("UPDATE orders SET otp_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
    expect((await deliver(id, otp)).status).toBe(410);
  });
  test('another driver, missing fields and a trip that did not start are refused', async () => {
    expect((await deliver(id, otp, T.driver2)).status).toBe(404);
    expect((await post(`/api/orders/${id}/deliver`, T.driver, { otp })).status).toBe(400);
    await resetDb();
    const o = await placeOrder();
    const early = await deliver(o.body.order.id, o.body.order.otp);
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/not on_the_way/);
  });
});

describe('resend OTP', () => {
  test('gives a new OTP, saves it, resets the attempts and extends the time', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    await q("UPDATE orders SET otp_attempts = 4, otp_expires_at = now() - interval '5 minutes' WHERE id = $1", [id]);
    const r = await post(`/api/orders/${id}/resend-otp`, T.customer);
    expect(r.status).toBe(200);
    expect(r.body.otp).toMatch(/^\d{4}$/);
    const row = await q1('SELECT otp_code, otp_attempts, otp_expires_at > now() + interval \'25 minutes\' AS fresh FROM orders WHERE id = $1', [id]);
    expect(row).toMatchObject({ otp_code: r.body.otp, otp_attempts: 0, fresh: true });
  });
  test('rescues a delivery whose OTP expired', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    await start(id);
    await q("UPDATE orders SET otp_expires_at = now() - interval '5 minutes' WHERE id = $1", [id]);
    expect((await deliver(id, o.body.order.otp)).status).toBe(410);
    const fresh = await post(`/api/orders/${id}/resend-otp`, T.customer);
    expect((await deliver(id, fresh.body.otp)).status).toBe(200);
  });
  test('only the order\'s customer, and not after delivery', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    const other = await register('c3@demo.com');
    expect((await post(`/api/orders/${id}/resend-otp`, other.token)).status).toBe(404);
    expect((await post(`/api/orders/${id}/resend-otp`, T.driver)).status).toBe(403);
    expect((await post('/api/orders/9999/resend-otp', T.customer)).status).toBe(404);
    await start(id); await deliver(id, o.body.order.otp);
    const r = await post(`/api/orders/${id}/resend-otp`, T.customer);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/delivered/);
  });
});

describe('cancelling', () => {
  test('returns the litres, frees the driver and needs no refund when unpaid', async () => {
    const id = (await placeOrder()).body.order.id;
    const r = await post(`/api/orders/${id}/cancel`, T.customer);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, status: 'cancelled' });
    expect(await stock()).toBe('500.00');
    expect((await q1('SELECT is_available FROM drivers WHERE user_id = 3')).is_available).toBe(true);
  });
  test('is not possible twice, for strangers, or once the trip started', async () => {
    const id = (await placeOrder()).body.order.id;
    const other = await register('c4@demo.com');
    expect((await post(`/api/orders/${id}/cancel`, other.token)).status).toBe(409);
    await start(id);
    const r = await post(`/api/orders/${id}/cancel`, T.customer);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/cannot be cancelled/);
  });
  test('a cancelled order does not block a new order', async () => {
    const id = (await placeOrder()).body.order.id;
    await post(`/api/orders/${id}/cancel`, T.customer);
    expect((await placeOrder()).status).toBe(201);
  });
});

describe('order detail: pump and driver contact', () => {
  test('the order shows the pickup pump and the driver, for the customer and the driver', async () => {
    const id = (await placeOrder()).body.order.id;
    for (const token of [T.customer, T.driver, T.admin]) {
      const o = (await get(`/api/orders/${id}`, token)).body.order;
      expect(o).toMatchObject({ pump_name: 'City Fuel Station', driver_name: 'Driver One' });
      expect(o.pump_lat).toBeCloseTo(12.97, 2);
      expect(o.pump_lng).toBeCloseTo(77.59, 2);
    }
  });
  test('a waiting order has no driver yet', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    const o = (await get(`/api/orders/${id}`, T.customer)).body.order;
    expect(o.pump_name).toBe('City Fuel Station');
    expect(o.driver_name).toBeNull();
  });
});
