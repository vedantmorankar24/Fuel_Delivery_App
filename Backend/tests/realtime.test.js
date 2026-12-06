const http = require('http');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');
const { attachRealtime } = require('../src/services/realtime');
const assignment = require('../src/services/assignment');
const { app, T, resetDb, closeDb, put, patch, post, q, placeOrder, register, start, deliver, setDriversAvailable, sleep } = require('./helpers/api');

let server, io, url;
const sockets = [];

beforeAll(async () => {
  server = http.createServer(app);
  io = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, resolve));
  url = 'http://localhost:' + server.address().port;
});
beforeEach(resetDb);
afterEach(() => { sockets.splice(0).forEach((s) => s.close()); });
afterAll(async () => { await new Promise((resolve) => io.close(resolve)); await closeDb(); });

// ----- helpers -----
const connect = (token) => new Promise((resolve, reject) => {
  const s = ioClient(url, { auth: token === undefined ? {} : { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
});
const refusal = (token) => connect(token).then(() => null, (e) => e.message);
const waitEvent = (s, name, ms = 2000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no "${name}" event`)), ms);
  s.once(name, (d) => { clearTimeout(t); resolve(d); });
});
const noEvent = (s, name, ms = 400) => new Promise((resolve, reject) => {
  const h = (d) => reject(new Error(`unexpected "${name}": ${JSON.stringify(d)}`));
  s.once(name, h);
  setTimeout(() => { s.off(name, h); resolve(); }, ms);
});
const track = (s, id) => new Promise((resolve) => s.emit('track:order', { order_id: id }, resolve));
const move = (token, lat, lng) => put('/api/drivers/location', token, { lat, lng });

describe('connecting', () => {
  test('needs a valid token', async () => {
    expect(await refusal(undefined)).toBe('Missing token');
    expect(await refusal('garbage')).toBe('Invalid or expired token');
    expect(await refusal(jwt.sign({ id: 5, role: 'customer' }, process.env.JWT_SECRET, { expiresIn: -10 }))).toBe('Invalid or expired token');
    expect(await refusal(jwt.sign({ id: 5, role: 'admin' }, 'another-secret'))).toBe('Invalid or expired token');
  });
  test('every role can connect with its token', async () => {
    for (const t of [T.customer, T.driver, T.owner, T.admin]) expect((await connect(t)).connected).toBe(true);
  });
});

describe('tracking an order', () => {
  test('the customer gets the status and the driver\'s position', async () => {
    const id = (await placeOrder()).body.order.id;
    const ack = await track(await connect(T.customer), id);
    expect(ack.ok).toBe(true);
    expect(ack.order).toMatchObject({ id, status: 'driver_assigned' });
    expect(ack.order.driver_location.lat).toBeCloseTo(12.972, 3);
    expect(ack.order.driver_location.lng).toBeCloseTo(77.595, 3);
  });
  test('the assigned driver and an admin can track it too', async () => {
    const id = (await placeOrder()).body.order.id;
    expect((await track(await connect(T.driver), id)).ok).toBe(true);
    expect((await track(await connect(T.admin), id)).ok).toBe(true);
  });
  test('other customers, other drivers and unknown orders are refused with the same message', async () => {
    const id = (await placeOrder()).body.order.id;
    const other = await register('live1@demo.com');
    for (const [token, orderId] of [[other.token, id], [T.driver2, id], [T.customer, 99999], [T.owner, id]]) {
      expect(await track(await connect(token), orderId)).toEqual({ ok: false, error: 'Order not found' });
    }
  });
  test('a missing or bad order id is refused', async () => {
    const s = await connect(T.customer);
    for (const payload of [undefined, {}, { order_id: 'abc' }, { order_id: -1 }]) {
      expect(await new Promise((resolve) => s.emit('track:order', payload, resolve))).toEqual({ ok: false, error: 'order_id is required' });
    }
  });
  test('after delivery the driver\'s position is no longer sent', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    await start(id); await deliver(id, o.body.order.otp);
    const ack = await track(await connect(T.customer), id);
    expect(ack.ok).toBe(true);
    expect(ack.order).toMatchObject({ status: 'delivered', driver_location: null });
  });
});

describe('the driver\'s position', () => {
  test('arrives while the customer is tracking, and only for that order', async () => {
    const id = (await placeOrder()).body.order.id;
    const c1 = await connect(T.customer);
    await track(c1, id);
    const arrives = waitEvent(c1, 'driver:location');
    await move(T.driver, 12.9705, 77.5905);
    const e = await arrives;
    expect(e).toMatchObject({ order_id: id, lat: 12.9705, lng: 77.5905 });
    expect(new Date(e.at).getTime()).toBeGreaterThan(Date.now() - 5000);
  });
  test('each tracker only gets the driver of his own order', async () => {
    const c2user = await register('live2@demo.com');
    const o1 = (await placeOrder()).body.order.id;               // driver 1
    const o2 = (await placeOrder(c2user.token)).body.order.id;   // driver 1 is busy, so driver 2
    const c1 = await connect(T.customer); const c2 = await connect(c2user.token);
    await track(c1, o1); await track(c2, o2);
    let got1 = waitEvent(c1, 'driver:location'); let none2 = noEvent(c2, 'driver:location');
    await move(T.driver, 12.9701, 77.5901);
    expect((await got1).order_id).toBe(o1); await none2;
    const got2 = waitEvent(c2, 'driver:location'); const none1 = noEvent(c1, 'driver:location');
    await move(T.driver2, 12.9811, 77.6011);
    expect(await got2).toMatchObject({ order_id: o2, lat: 12.9811 }); await none1;
  });
  test('a connected user who did not track gets no positions', async () => {
    await placeOrder();
    const c = await connect(T.customer);
    const none = noEvent(c, 'driver:location');
    await move(T.driver, 12.9702, 77.5902);
    await none;
  });
  test('stops after untrack', async () => {
    const id = (await placeOrder()).body.order.id;
    const c = await connect(T.customer);
    await track(c, id);
    c.emit('untrack:order', { order_id: id });
    await sleep(150);
    const none = noEvent(c, 'driver:location');
    await move(T.driver, 12.9703, 77.5903);
    await none;
  });
  test('is not sent once the order is finished', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    const c = await connect(T.customer);
    await track(c, id);
    await start(id); await deliver(id, o.body.order.otp);
    await sleep(150);
    const none = noEvent(c, 'driver:location');
    await move(T.driver, 12.9704, 77.5904);
    await none;
  });
  test('someone refused by "track:order" never receives positions', async () => {
    await placeOrder();
    const stranger = await register('live3@demo.com');
    const s = await connect(stranger.token);
    expect((await track(s, 1)).ok).toBe(false);
    const none = noEvent(s, 'driver:location');
    await move(T.driver, 12.9706, 77.5906);
    await none;
  });
});

describe('status messages', () => {
  test('a new order tells the customer and the driver', async () => {
    const c = await connect(T.customer); const d = await connect(T.driver);
    const status = waitEvent(c, 'order:status'); const job = waitEvent(d, 'job:assigned');
    const o = await placeOrder();
    expect(await status).toMatchObject({ order_id: o.body.order.id, status: 'driver_assigned', driver_id: 3 });
    expect((await job).order_id).toBe(o.body.order.id);
  });
  test('starting the trip and delivering reach the customer and the driver, without tracking', async () => {
    const o = await placeOrder();
    const id = o.body.order.id;
    const c = await connect(T.customer); const d = await connect(T.driver);
    let sc = waitEvent(c, 'order:status'); let sd = waitEvent(d, 'order:status');
    const started = await start(id);
    expect(Object.keys(started.body.order).sort()).toEqual(['id', 'status']);   // the REST answer is unchanged
    expect(await sc).toMatchObject({ order_id: id, status: 'on_the_way' });
    expect(await sd).toMatchObject({ order_id: id, status: 'on_the_way' });
    sc = waitEvent(c, 'order:status'); sd = waitEvent(d, 'order:status');
    await deliver(id, o.body.order.otp);
    expect(await sc).toMatchObject({ order_id: id, status: 'delivered' });
    expect(await sd).toMatchObject({ order_id: id, status: 'delivered' });
  });
  test('cancelling tells the customer and the driver', async () => {
    const id = (await placeOrder()).body.order.id;
    const c = await connect(T.customer); const d = await connect(T.driver);
    const sc = waitEvent(c, 'order:status'); const sd = waitEvent(d, 'order:status');
    await post(`/api/orders/${id}/cancel`, T.customer);
    expect(await sc).toMatchObject({ order_id: id, status: 'cancelled' });
    expect(await sd).toMatchObject({ order_id: id, status: 'cancelled' });
  });
  test('a waiting order tells the customer when a driver is found, and the driver gets the job', async () => {
    await setDriversAvailable(false);
    const c = await connect(T.customer); const d2 = await connect(T.driver2);
    const waiting = waitEvent(c, 'order:status');
    const id = (await placeOrder()).body.order.id;
    expect(await waiting).toMatchObject({ order_id: id, status: 'requested', driver_id: null });
    const assigned = waitEvent(c, 'order:status'); const job = waitEvent(d2, 'job:assigned');
    await put('/api/drivers/availability', T.driver2, { is_available: true });
    expect(await assigned).toMatchObject({ order_id: id, status: 'driver_assigned', driver_id: 4 });
    expect((await job).order_id).toBe(id);
  });
  test('an order that waited too long is reported as cancelled', async () => {
    await setDriversAvailable(false);
    const id = (await placeOrder()).body.order.id;
    await q("UPDATE orders SET created_at = now() - interval '20 minutes' WHERE id = $1", [id]);
    const c = await connect(T.customer);
    const cancelled = waitEvent(c, 'order:status');
    await assignment.expireWaitingOrders();
    expect(await cancelled).toMatchObject({ order_id: id, status: 'cancelled' });
  });
  test('other people get nothing about someone else\'s order', async () => {
    const stranger = await register('live4@demo.com');
    const s = await connect(stranger.token); const d2 = await connect(T.driver2);
    const noStatus = noEvent(s, 'order:status'); const noJob = noEvent(d2, 'job:assigned'); const noStatus2 = noEvent(d2, 'order:status');
    await placeOrder();
    await noStatus; await noJob; await noStatus2;
  });
});
