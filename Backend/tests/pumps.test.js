const { get, post, put, patch, T, resetDb, closeDb, q, q1, register, placeOrder, deliveredOrder } = require('./helpers/api');

beforeEach(resetDb);
afterAll(closeDb);

const NEAR = '/api/pumps/nearby?lat=12.9716&lng=77.5946&fuel_type=petrol&litres=3';

describe('nearby search', () => {
  test('returns the pumps nearest first, with price, stock and distance', async () => {
    const r = await get(NEAR);
    expect(r.status).toBe(200);
    expect(r.body.pumps.map((p) => p.id)).toEqual([1, 2]);
    const d = r.body.pumps.map((p) => Number(p.distance_km));
    expect(d[0]).toBeLessThan(d[1]);
    expect(r.body.pumps[0]).toMatchObject({ name: 'City Fuel Station', price_per_litre: '105.00', stock_litres: '500.00' });
  });
  test('the fuel type chooses the price', async () => {
    const r = await get('/api/pumps/nearby?lat=12.9716&lng=77.5946&fuel_type=diesel&litres=1');
    expect(r.body.pumps[0].price_per_litre).toBe('93.00');
  });
  test('a small radius keeps only the close pump', async () => {
    const r = await get(NEAR + '&radius_km=1');
    expect(r.body.pumps.map((p) => p.id)).toEqual([1]);
  });
  test('a pump without enough stock is left out', async () => {
    await q('UPDATE fuel_inventory SET stock_litres = 2 WHERE pump_id = 1 AND fuel_type = $1', ['petrol']);
    expect((await get(NEAR)).body.pumps.map((p) => p.id)).toEqual([2]);
    expect((await get(NEAR.replace('litres=3', 'litres=600'))).body.count).toBe(0);
  });
  test('a closed pump is left out', async () => {
    await q('UPDATE pumps SET is_open = false WHERE id = 1');
    expect((await get(NEAR)).body.pumps.map((p) => p.id)).toEqual([2]);
  });
  test.each([
    ['unknown fuel', '/api/pumps/nearby?lat=12.97&lng=77.59&fuel_type=gas&litres=1'],
    ['missing position', '/api/pumps/nearby?fuel_type=petrol&litres=1'],
    ['litres 0', '/api/pumps/nearby?lat=12.97&lng=77.59&fuel_type=petrol&litres=0'],
  ])('refuses %s', async (_label, url) => {
    expect((await get(url)).status).toBe(400);
  });
});

describe('pump owner', () => {
  test('adds a pump, which starts open', async () => {
    const r = await post('/api/pumps', T.owner, { name: 'New Pump', address: 'Test Road', lat: 12.975, lng: 77.6 });
    expect(r.status).toBe(201);
    expect(r.body.pump).toMatchObject({ name: 'New Pump', is_open: true });
    expect((await q1('SELECT owner_id FROM pumps WHERE id = $1', [r.body.pump.id])).owner_id).toBe(2);
  });
  test.each([
    ['no name', { lat: 12.9, lng: 77.5 }],
    ['latitude out of range', { name: 'X', lat: 95, lng: 77.5 }],
    ['longitude missing', { name: 'X', lat: 12.9 }],
  ])('refuses %s', async (_label, body) => {
    expect((await post('/api/pumps', T.owner, body)).status).toBe(400);
  });
  test('customers and drivers cannot add pumps', async () => {
    expect((await post('/api/pumps', T.customer, { name: 'X', lat: 1, lng: 1 })).status).toBe(403);
    expect((await post('/api/pumps', T.driver, { name: 'X', lat: 1, lng: 1 })).status).toBe(403);
  });
  test('"mine" lists only the owner\'s pumps with their stock', async () => {
    const r = await get('/api/pumps/mine', T.owner);
    expect(r.body.pumps).toHaveLength(2);
    expect(r.body.pumps[0].inventory).toHaveLength(2);
    const other = await register('owner2@demo.com', 'pump_owner');
    expect((await get('/api/pumps/mine', other.token)).body.pumps).toEqual([]);
    expect((await get('/api/pumps/mine', T.customer)).status).toBe(403);
  });
});

describe('inventory', () => {
  const url = '/api/pumps/1/inventory';
  test('updates price and stock', async () => {
    const r = await put(url, T.owner, { fuel_type: 'petrol', price_per_litre: 110, stock_litres: 450 });
    expect(r.status).toBe(200);
    expect(r.body.inventory).toMatchObject({ price_per_litre: '110.00', stock_litres: '450.00' });
    expect((await get(NEAR)).body.pumps[0].price_per_litre).toBe('110.00');
  });
  test('adds a fuel to a new pump', async () => {
    const p = await post('/api/pumps', T.owner, { name: 'N', lat: 12.97, lng: 77.59 });
    const r = await put(`/api/pumps/${p.body.pump.id}/inventory`, T.owner, { fuel_type: 'diesel', price_per_litre: 90, stock_litres: 10 });
    expect(r.status).toBe(200);
    expect((await get(`/api/pumps/mine`, T.owner)).body.pumps.find((x) => x.id === p.body.pump.id).inventory).toHaveLength(1);
  });
  test.each([
    ['negative stock', { fuel_type: 'petrol', price_per_litre: 100, stock_litres: -1 }],
    ['price 0', { fuel_type: 'petrol', price_per_litre: 0, stock_litres: 10 }],
    ['unknown fuel', { fuel_type: 'gas', price_per_litre: 100, stock_litres: 10 }],
  ])('refuses %s', async (_label, body) => {
    expect((await put(url, T.owner, body)).status).toBe(400);
  });
  test('another owner cannot change it, and neither can a customer', async () => {
    const other = await register('owner3@demo.com', 'pump_owner');
    const body = { fuel_type: 'petrol', price_per_litre: 1, stock_litres: 1 };
    expect((await put(url, other.token, body)).status).toBe(404);
    expect((await put(url, T.customer, body)).status).toBe(403);
    expect((await q1("SELECT price_per_litre FROM fuel_inventory WHERE pump_id = 1 AND fuel_type = 'petrol'")).price_per_litre).toBe('105.00');
  });
});

describe('open and close', () => {
  test('closing hides the pump from customers and opening brings it back', async () => {
    const closed = await patch('/api/pumps/1', T.owner, { is_open: false });
    expect(closed.status).toBe(200);
    expect(closed.body.pump.is_open).toBe(false);
    expect((await get(NEAR)).body.pumps.map((p) => p.id)).toEqual([2]);
    expect((await patch('/api/pumps/1', T.owner, { is_open: true })).status).toBe(200);
    expect((await get(NEAR)).body.pumps.map((p) => p.id)).toEqual([1, 2]);
  });
  test('needs a true or false value', async () => {
    expect((await patch('/api/pumps/1', T.owner, {})).status).toBe(400);
    expect((await patch('/api/pumps/1', T.owner, { is_open: 'yes' })).status).toBe(400);
  });
  test('other owners, unknown pumps and customers are refused', async () => {
    const other = await register('owner4@demo.com', 'pump_owner');
    expect((await patch('/api/pumps/1', other.token, { is_open: false })).status).toBe(404);
    expect((await patch('/api/pumps/9999', T.owner, { is_open: false })).status).toBe(404);
    expect((await patch('/api/pumps/abc', T.owner, { is_open: false })).status).toBe(404);
    expect((await patch('/api/pumps/1', T.customer, { is_open: false })).status).toBe(403);
    expect((await q1('SELECT is_open FROM pumps WHERE id = 1')).is_open).toBe(true);
  });
});

describe('orders at my pumps', () => {
  test('the owner sees orders at his pumps, without customer details', async () => {
    await placeOrder();
    const r = await get('/api/pumps/mine/orders', T.owner);
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(1);
    expect(r.body.orders[0]).toMatchObject({ pump_name: 'City Fuel Station', status: 'driver_assigned' });
    expect(Object.keys(r.body.orders[0]).join()).not.toMatch(/customer|otp|driver/);
  });
  test('another owner sees nothing, and bad limits or roles are refused', async () => {
    await placeOrder();
    const other = await register('owner5@demo.com', 'pump_owner');
    expect((await get('/api/pumps/mine/orders', other.token)).body.count).toBe(0);
    expect((await get('/api/pumps/mine/orders?limit=0', T.owner)).status).toBe(400);
    expect((await get('/api/pumps/mine/orders', T.admin)).status).toBe(403);
  });
});

describe('customer feedback at my pumps', () => {
  test('the owner sees the feedback on his pumps, customers by first name only', async () => {
    const o = await deliveredOrder();
    await post('/api/ratings', T.customer, { order_id: o.id, rating: 5, comment: 'Quick and polite driver' });
    const r = await get('/api/pumps/mine/feedback', T.owner);
    expect(r.status).toBe(200);
    expect(r.body.summary).toEqual({ count: 1, average: 5, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } });
    expect(r.body.feedback[0]).toMatchObject({ order_id: o.id, rating: 5, comment: 'Quick and polite driver', customer_name: 'Demo', pump_name: 'City Fuel Station' });
    expect(JSON.stringify(r.body)).not.toMatch(/Customer/);
  });
  test('another owner sees none, and other roles and bad limits are refused', async () => {
    const o = await deliveredOrder();
    await post('/api/ratings', T.customer, { order_id: o.id, rating: 4 });
    const other = await register('owner6@demo.com', 'pump_owner');
    expect((await get('/api/pumps/mine/feedback', other.token)).body.summary.count).toBe(0);
    expect((await get('/api/pumps/mine/feedback', T.customer)).status).toBe(403);
    expect((await get('/api/pumps/mine/feedback', T.admin)).status).toBe(403);
    expect((await get('/api/pumps/mine/feedback?limit=0', T.owner)).status).toBe(400);
  });
});
