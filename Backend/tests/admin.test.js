const { get, post, patch, T, resetDb, closeDb, q1, placeOrder, deliveredOrder } = require('./helpers/api');

let o1, o2, o3;
beforeAll(async () => {
  await resetDb();
  o1 = await deliveredOrder({ paymentId: 'pay_adm1' });                       // delivered, paid, rated, complaint refunded
  await post('/api/ratings', T.customer, { order_id: o1.id, rating: 4, comment: 'Good' });
  const c = await post('/api/complaints', T.customer, { order_id: o1.id, type: 'wrong_quantity', description: 'Driver gave less than 3 litres' });
  await patch(`/api/complaints/${c.body.complaint.id}`, T.admin, { status: 'resolved', resolution: 'Short delivery confirmed', refund_amount: 100 });
  await post('/api/payments/refund', T.admin, { complaint_id: c.body.complaint.id });
  o2 = (await placeOrder()).body.order.id;                                    // cancelled
  await post(`/api/orders/${o2}/cancel`, T.customer);
  o3 = (await placeOrder()).body.order.id;                                    // still active
});
afterAll(closeDb);

const send = (method, url, token) => (method === 'get' ? get(url, token) : post(url, token));
const endpoints = [['get', '/api/admin/orders'], ['get', '/api/admin/orders/1'], ['get', '/api/admin/stats'],
  ['get', '/api/admin/stats/daily'], ['get', '/api/admin/users'], ['get', '/api/admin/pumps'], ['get', '/api/admin/feedback'], ['post', '/api/admin/retry-assignment']];

describe('access control', () => {
  test.each(endpoints)('%s %s needs a token, and only an admin gets in', async (method, url) => {
    expect((await send(method, url)).status).toBe(401);
    expect((await send(method, url, T.customer)).status).toBe(403);
    expect((await send(method, url, T.driver)).status).toBe(403);
    expect((await send(method, url, T.owner)).status).toBe(403);
    expect((await send(method, url, T.admin)).status).toBe(200);
  });
});

describe('orders list', () => {
  test('newest first, with names and the payment status', async () => {
    const r = await get('/api/admin/orders', T.admin);
    expect(r.body.total).toBe(3);
    expect(r.body.orders.map((o) => o.id)).toEqual([o3, o2, o1.id]);
    expect(r.body.orders[0]).toMatchObject({ customer_name: 'Demo Customer', pump_name: 'City Fuel Station', driver_name: 'Driver One' });
    const by = Object.fromEntries(r.body.orders.map((o) => [o.id, o.payment_status]));
    expect(by[o1.id]).toBe('paid');
    expect(by[o2]).toBeNull();
  });
  test.each([['cancelled', 1], ['delivered', 1], ['driver_assigned', 1], ['on_the_way', 0]])('filters by status %s', async (status, count) => {
    expect((await get(`/api/admin/orders?status=${status}`, T.admin)).body.total).toBe(count);
  });
  test('filters by date', async () => {
    const today = (await q1("SELECT to_char(current_date, 'YYYY-MM-DD') AS d")).d;
    expect((await get(`/api/admin/orders?from=${today}&to=${today}`, T.admin)).body.total).toBe(3);
    expect((await get('/api/admin/orders?from=2099-01-01', T.admin)).body.total).toBe(0);
    expect((await get('/api/admin/orders?to=2000-01-01', T.admin)).body.total).toBe(0);
  });
  test.each([
    ['an unknown status', '?status=bogus'], ['an impossible date', '?from=2026-13-45'], ['a text date', '?from=hello'],
    ['limit 0', '?limit=0'], ['a negative offset', '?offset=-1'],
  ])('refuses %s', async (_label, query) => {
    expect((await get('/api/admin/orders' + query, T.admin)).status).toBe(400);
  });
  test('pages with limit and offset, and caps the limit at 200', async () => {
    const first = await get('/api/admin/orders?limit=2', T.admin);
    expect(first.body.orders).toHaveLength(2);
    expect(first.body.total).toBe(3);
    expect((await get('/api/admin/orders?limit=2&offset=2', T.admin)).body.orders).toHaveLength(1);
    expect((await get('/api/admin/orders?limit=1000', T.admin)).body.limit).toBe(200);
  });
});

describe('order detail', () => {
  test('has the customer, driver, pump, payment, complaint and rating', async () => {
    const r = await get(`/api/admin/orders/${o1.id}`, T.admin);
    expect(r.status).toBe(200);
    expect(r.body.customer.name).toBe('Demo Customer');
    expect(r.body.driver.name).toBe('Driver One');
    expect(r.body.pump.name).toBe('City Fuel Station');
    expect(r.body.payments).toHaveLength(1);
    expect(r.body.payments[0]).toMatchObject({ status: 'paid', refunded_amount: '100.00' });
    expect(r.body.complaints).toHaveLength(1);
    expect(r.body.complaints[0]).toMatchObject({ status: 'resolved', refund_paid: true });
    expect(r.body.rating).toMatchObject({ rating: 4, comment: 'Good' });
  });
  test('never contains the OTP or a password hash', async () => {
    const text = JSON.stringify((await get(`/api/admin/orders/${o3}`, T.admin)).body);
    expect(text).not.toMatch(/otp_code/);
    expect(text).not.toMatch(/password/i);
  });
  test('unknown or bad ids are refused', async () => {
    expect((await get('/api/admin/orders/99999', T.admin)).status).toBe(404);
    expect((await get('/api/admin/orders/abc', T.admin)).status).toBe(400);
  });
});

describe('statistics', () => {
  test('counts match the data', async () => {
    const s = (await get('/api/admin/stats', T.admin)).body;
    const total = Number((await q1('SELECT total FROM orders WHERE id = $1', [o1.id])).total);
    expect(s.orders.total).toBe(3);
    expect(s.orders.by_status).toMatchObject({ delivered: 1, cancelled: 1, driver_assigned: 1, on_the_way: 0, requested: 0 });
    expect(s.today.orders).toBe(3);
    expect(s.payments.received).toBeCloseTo(total, 2);
    expect(s.payments.refunded).toBe(100);
    expect(s.payments.net).toBeCloseTo(total - 100, 2);
    expect(s.pending_refunds).toEqual({ count: 0, amount: 0 });
    expect(s.complaints).toMatchObject({ total: 1, open: 0, in_review: 0 });
    expect(s.ratings).toEqual({ average: 4, count: 1 });
    expect(s.drivers.total).toBe(2);
    expect(s.pumps).toMatchObject({ total: 2, open: 2 });
    expect(s.users).toMatchObject({ customer: 1, driver: 2, pump_owner: 1, admin: 1 });
  });
  test('daily orders cover the last days, ending today', async () => {
    const today = (await q1("SELECT to_char(current_date, 'YYYY-MM-DD') AS d")).d;
    const r = (await get('/api/admin/stats/daily', T.admin)).body;
    expect(r.daily).toHaveLength(7);
    expect(r.daily[6]).toMatchObject({ date: today, orders: 3 });
    expect(r.daily[0].orders).toBe(0);
    expect(r.daily[6].order_value).toBeGreaterThan(600);             // the delivered and the active order, not the cancelled one
    expect((await get('/api/admin/stats/daily?days=3', T.admin)).body.daily).toHaveLength(3);
  });
  test.each(['0', '91', 'abc'])('refuses days=%s', async (days) => {
    expect((await get(`/api/admin/stats/daily?days=${days}`, T.admin)).status).toBe(400);
  });
});

describe('customer feedback', () => {
  test('lists the ratings with names and an overall summary', async () => {
    const r = await get('/api/admin/feedback', T.admin);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(1);
    expect(r.body.summary).toEqual({ count: 1, average: 4, distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 } });
    expect(r.body.feedback[0]).toMatchObject({ order_id: o1.id, rating: 4, comment: 'Good', customer_name: 'Demo Customer', driver_name: 'Driver One', pump_name: 'City Fuel Station' });
  });
  test('can be filtered by stars, and bad filters are refused', async () => {
    expect((await get('/api/admin/feedback?rating=4', T.admin)).body.total).toBe(1);
    expect((await get('/api/admin/feedback?rating=5', T.admin)).body.total).toBe(0);
    expect((await get('/api/admin/feedback?rating=9', T.admin)).status).toBe(400);
    expect((await get('/api/admin/feedback?limit=0', T.admin)).status).toBe(400);
  });
});

describe('users and pumps', () => {
  test('users never include password hashes and can be filtered', async () => {
    const all = await get('/api/admin/users', T.admin);
    expect(all.body.total).toBe(5);
    expect(JSON.stringify(all.body)).not.toMatch(/password/i);
    const drivers = await get('/api/admin/users?role=driver', T.admin);
    expect(drivers.body.total).toBe(2);
    expect(drivers.body.users[0]).toHaveProperty('is_available');
    expect((await get('/api/admin/users?role=driver&limit=1', T.admin)).body.users).toHaveLength(1);
    expect((await get('/api/admin/users?role=boss', T.admin)).status).toBe(400);
  });
  test('pumps come with owner and stock', async () => {
    const r = await get('/api/admin/pumps', T.admin);
    expect(r.body.count).toBe(2);
    expect(r.body.pumps[0]).toMatchObject({ name: 'City Fuel Station', owner_name: 'Demo Owner' });
    expect(r.body.pumps[0].inventory).toHaveLength(2);
  });
  test('the retry endpoint reports its result', async () => {
    const r = await post('/api/admin/retry-assignment', T.admin);
    expect(r.body).toHaveProperty('assigned');
    expect(r.body).toHaveProperty('cancelled');
    expect(r.body).toHaveProperty('still_waiting');
  });
});
