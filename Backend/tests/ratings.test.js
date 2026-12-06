const { get, post, T, resetDb, closeDb, placeOrder, register, deliveredOrder, q } = require('./helpers/api');

beforeEach(resetDb);
afterAll(closeDb);

const rate = (orderId, rating, token = T.customer, extra = {}) => post('/api/ratings', token, { order_id: orderId, rating, ...extra });

describe('rating an order', () => {
  test('is possible only after delivery', async () => {
    const o = await placeOrder();
    const r = await rate(o.body.order.id, 5);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/after it is delivered/);
  });
  test('a delivered order gets one rating, with an optional comment', async () => {
    const o = await deliveredOrder();
    const r = await rate(o.id, 5, T.customer, { comment: 'Quick and polite driver' });
    expect(r.status).toBe(201);
    expect(r.body.rating).toMatchObject({ order_id: o.id, rating: 5, comment: 'Quick and polite driver' });
    const again = await rate(o.id, 1);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already rated/);
  });
  test('an order with a complaint (disputed) can still be rated', async () => {
    const o = await deliveredOrder();
    await q("UPDATE orders SET status = 'disputed' WHERE id = $1", [o.id]);
    expect((await rate(o.id, 3)).status).toBe(201);
  });
  test.each([
    ['0', 0, /1 to 5/], ['6', 6, /1 to 5/], ['4.5', 4.5, /whole number/], ['text', 'good', /1 to 5/],
  ])('refuses the rating %s', async (_label, rating, message) => {
    const o = await deliveredOrder();
    const r = await rate(o.id, rating);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(message);
  });
  test('refuses a missing order, a long comment, other customers and drivers', async () => {
    const o = await deliveredOrder();
    expect((await post('/api/ratings', T.customer, { rating: 5 })).status).toBe(400);
    expect((await rate(o.id, 5, T.customer, { comment: 'x'.repeat(501) })).status).toBe(400);
    const other = await register('r1@demo.com');
    expect((await rate(o.id, 5, other.token)).status).toBe(404);
    expect((await rate(o.id, 5, T.driver)).status).toBe(403);
  });
});

describe('reading ratings', () => {
  test('the customer, the driver and an admin can read it; others cannot', async () => {
    const o = await deliveredOrder();
    await rate(o.id, 4, T.customer, { comment: 'Good' });
    expect((await get(`/api/ratings/order/${o.id}`, T.customer)).body.rating.comment).toBe('Good');
    expect((await get(`/api/ratings/order/${o.id}`, T.driver)).status).toBe(200);
    expect((await get(`/api/ratings/order/${o.id}`, T.admin)).status).toBe(200);
    const stranger = await register('r2@demo.com');
    expect((await get(`/api/ratings/order/${o.id}`, stranger.token)).status).toBe(404);
    expect((await get(`/api/ratings/order/${o.id}`, T.driver2)).status).toBe(404);
  });
  test('an unrated order has no rating to read', async () => {
    const o = await deliveredOrder();
    expect((await get(`/api/ratings/order/${o.id}`, T.customer)).status).toBe(404);
  });
});

describe('driver rating summary', () => {
  beforeEach(async () => {
    const a = await deliveredOrder(); await rate(a.id, 5, T.customer, { comment: 'Quick and polite driver' });
    const b = await deliveredOrder(); await rate(b.id, 3);
  });
  test('a driver sees his average, count and recent ratings', async () => {
    const r = await get('/api/ratings/driver/me', T.driver);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ driver_id: 3, average: 4, count: 2 });
    expect(r.body.recent).toHaveLength(2);
    expect(r.body.recent.map((x) => x.comment)).toContain('Quick and polite driver');
    expect((await get('/api/ratings/driver/3', T.driver)).body.count).toBe(2);
  });
  test('an admin sees any driver, and a driver without ratings has no average', async () => {
    expect((await get('/api/ratings/driver/3', T.admin)).body.average).toBe(4);
    expect((await get('/api/ratings/driver/4', T.admin)).body).toMatchObject({ average: null, count: 0 });
  });
  test('a driver cannot see another driver, and customers cannot see any', async () => {
    const r = await get('/api/ratings/driver/4', T.driver);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/your own/);
    expect((await get('/api/ratings/driver/me', T.customer)).status).toBe(403);
  });
  test('bad ids are refused', async () => {
    expect((await get('/api/ratings/driver/abc', T.admin)).status).toBe(400);
    expect((await get('/api/ratings/driver/me', T.admin)).body.error).toMatch(/log in as a driver/);
  });
});
