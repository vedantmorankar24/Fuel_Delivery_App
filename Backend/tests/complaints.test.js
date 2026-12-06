const { get, post, patch, T, resetDb, closeDb, q1, placeOrder, register, deliveredOrder, start, deliver } = require('./helpers/api');

beforeEach(resetDb);
afterAll(closeDb);

const raise = (orderId, token = T.customer, body = {}) =>
  post('/api/complaints', token, { order_id: orderId, type: 'wrong_quantity', description: 'Driver gave less than 3 litres', ...body });
const orderStatus = async (id) => (await q1('SELECT status FROM orders WHERE id = $1', [id])).status;

describe('raising a complaint', () => {
  test('on a delivered order it opens the complaint and marks the order disputed', async () => {
    const o = await deliveredOrder();
    const r = await raise(o.id);
    expect(r.status).toBe(201);
    expect(r.body.order_status).toBe('disputed');
    expect(r.body.complaint).toMatchObject({ status: 'open', refund_paid: false, order_id: o.id });
    expect(await orderStatus(o.id)).toBe('disputed');
  });
  test('on an order still in progress it does not stop the delivery', async () => {
    const o = await placeOrder();
    const r = await raise(o.body.order.id);
    expect(r.status).toBe(201);
    expect(r.body.order_status).toBe('driver_assigned');
    await start(o.body.order.id);
    expect((await deliver(o.body.order.id, o.body.order.otp)).status).toBe(200);
  });
  test('only one open complaint per person per order, but the driver may add his own', async () => {
    const o = await deliveredOrder();
    const first = await raise(o.id);
    const dup = await raise(o.id);
    expect(dup.status).toBe(409);
    expect(dup.body.complaint_id).toBe(first.body.complaint.id);
    expect((await raise(o.id, T.driver, { type: 'payment_issue', description: 'Customer disputes the fee' })).status).toBe(201);
  });
  test.each([
    ['an unknown type', { type: 'bad' }, /type must be one of/],
    ['a description that is too short', { description: 'no' }, /5 to 1000/],
    ['a missing order id', { order_id: undefined }, /order_id is required/],
  ])('refuses %s', async (_label, change, message) => {
    const o = await deliveredOrder();
    const r = await post('/api/complaints', T.customer, { order_id: o.id, type: 'other', description: 'Something went wrong', ...change });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(message);
  });
  test('strangers, the other driver and admins cannot raise one', async () => {
    const o = await deliveredOrder();
    const stranger = await register('cc1@demo.com');
    expect((await raise(o.id, stranger.token)).status).toBe(404);
    expect((await raise(o.id, T.driver2)).status).toBe(404);
    expect((await raise(o.id, T.admin)).status).toBe(403);
  });
});

describe('reading complaints', () => {
  test('"my" shows only your own', async () => {
    const o = await deliveredOrder();
    await raise(o.id);
    await raise(o.id, T.driver, { description: 'The driver complaint here' });
    expect((await get('/api/complaints/my', T.customer)).body.complaints).toHaveLength(1);
    expect((await get('/api/complaints/my', T.driver)).body.complaints).toHaveLength(1);
    expect((await get('/api/complaints/my', T.driver2)).body.complaints).toHaveLength(0);
  });
  test('the admin lists all, can filter, and nobody else can', async () => {
    const o = await deliveredOrder();
    await raise(o.id);
    const all = await get('/api/complaints', T.admin);
    expect(all.body.count).toBe(1);
    expect(all.body.complaints[0]).toMatchObject({ raised_by_name: 'Demo Customer', raised_by_role: 'customer' });
    expect((await get('/api/complaints?status=resolved', T.admin)).body.count).toBe(0);
    expect((await get('/api/complaints?status=bogus', T.admin)).status).toBe(400);
    expect((await get('/api/complaints', T.customer)).status).toBe(403);
  });
  test('one complaint is visible to its owner and the admin only', async () => {
    const o = await deliveredOrder();
    const id = (await raise(o.id)).body.complaint.id;
    expect((await get(`/api/complaints/${id}`, T.customer)).status).toBe(200);
    expect((await get(`/api/complaints/${id}`, T.admin)).status).toBe(200);
    const other = await register('cc2@demo.com');
    const r = await get(`/api/complaints/${id}`, other.token);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('Not your complaint');
    expect((await get('/api/complaints/9999', T.admin)).status).toBe(404);
  });
});

describe('the admin deals with a complaint', () => {
  let o, id;
  beforeEach(async () => { o = await deliveredOrder(); id = (await raise(o.id)).body.complaint.id; });
  const act = (body, token = T.admin) => patch(`/api/complaints/${id}`, token, body);

  test('only an admin can change it', async () => {
    expect((await act({ status: 'resolved', resolution: 'I resolve it myself' }, T.customer)).status).toBe(403);
  });
  test.each([
    ['an unknown status', { status: 'done' }, /status must be/],
    ['resolving without a note', { status: 'resolved' }, /resolution note is required/],
    ['a refund while only reviewing', { status: 'in_review', refund_amount: 50 }, /only be set when status is resolved/],
    ['a refund above the order total', { status: 'resolved', resolution: 'Refund approved', refund_amount: 99999 }, /cannot be more than the order total/],
    ['a negative refund', { status: 'resolved', resolution: 'Refund approved', refund_amount: -5 }, /0 or more/],
  ])('refuses %s', async (_label, body, message) => {
    const r = await act(body);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(message);
  });
  test('review, then resolve with a refund: the order goes back to delivered', async () => {
    const review = await act({ status: 'in_review', resolution: 'Checking the pump records' });
    expect(review.body.complaint.status).toBe('in_review');
    expect((await act({ status: 'in_review' })).status).toBe(409);
    const r = await act({ status: 'resolved', resolution: 'Short delivery confirmed', refund_amount: 100 });
    expect(r.status).toBe(200);
    expect(r.body.complaint).toMatchObject({ status: 'resolved', refund_amount: '100.00', refund_paid: false, order_status: 'delivered' });
    expect(await orderStatus(o.id)).toBe('delivered');
    expect((await q1('SELECT resolved_by FROM complaints WHERE id = $1', [id])).resolved_by).toBe(1);
  });
  test('a closed complaint cannot be changed again', async () => {
    await act({ status: 'rejected', resolution: 'Driver followed the rules' });
    const r = await act({ status: 'resolved', resolution: 'Changed my mind' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/already rejected/);
  });
  test('the order stays disputed until every complaint on it is closed', async () => {
    const second = (await raise(o.id, T.driver, { description: 'The driver complaint here' })).body.complaint.id;
    await act({ status: 'resolved', resolution: 'Handled the first one' });
    expect(await orderStatus(o.id)).toBe('disputed');
    await patch(`/api/complaints/${second}`, T.admin, { status: 'rejected', resolution: 'Handled the second one' });
    expect(await orderStatus(o.id)).toBe('delivered');
  });
});
