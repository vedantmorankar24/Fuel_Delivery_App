const { get, post, patch, T, resetDb, closeDb, q, q1, placeOrder, register, pay, signature, deliveredOrder, start, deliver } = require('./helpers/api');

beforeEach(resetDb);
afterAll(closeDb);

const stock = async () => (await q1("SELECT stock_litres FROM fuel_inventory WHERE pump_id = 1 AND fuel_type = 'petrol'")).stock_litres;
const complaint = (orderId) => post('/api/complaints', T.customer, { order_id: orderId, type: 'wrong_quantity', description: 'Driver gave less than 3 litres' });
const money = (n) => Number(n).toFixed(2);

describe('creating a payment', () => {
  test('asks Razorpay for an order for the total, in paise', async () => {
    const o = await placeOrder();
    const r = await post('/api/payments/create', T.customer, { order_id: o.body.order.id });
    expect(r.status).toBe(201);
    expect(r.body.razorpay_order_id).toMatch(/^order_mock/);
    expect(r.body).toMatchObject({ key_id: 'rzp_test_mock', currency: 'INR', amount: Math.round(Number(o.body.order.total) * 100) });
    expect((await q1('SELECT status FROM payments WHERE id = $1', [r.body.payment_id])).status).toBe('created');
  });
  test('asking again reuses the same Razorpay order', async () => {
    const id = (await placeOrder()).body.order.id;
    const a = await post('/api/payments/create', T.customer, { order_id: id });
    const b = await post('/api/payments/create', T.customer, { order_id: id });
    expect(b.status).toBe(200);
    expect(b.body.razorpay_order_id).toBe(a.body.razorpay_order_id);
    expect(b.body.payment_id).toBe(a.body.payment_id);
  });
  test('refuses other people\'s orders, unknown orders, drivers, cancelled and paid orders', async () => {
    const id = (await placeOrder()).body.order.id;
    const other = await register('p2@demo.com');
    expect((await post('/api/payments/create', other.token, { order_id: id })).status).toBe(404);
    expect((await post('/api/payments/create', T.customer, { order_id: 9999 })).status).toBe(404);
    expect((await post('/api/payments/create', T.customer, {})).status).toBe(400);
    expect((await post('/api/payments/create', T.driver, { order_id: id })).status).toBe(403);
    await pay(id);
    const again = await post('/api/payments/create', T.customer, { order_id: id });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already paid/);
    await resetDb();
    const c = (await placeOrder()).body.order.id;
    await post(`/api/orders/${c}/cancel`, T.customer);
    expect((await post('/api/payments/create', T.customer, { order_id: c })).body.error).toMatch(/cancelled/);
  });
});

describe('verifying a payment', () => {
  let id, rz;
  beforeEach(async () => {
    id = (await placeOrder()).body.order.id;
    rz = (await post('/api/payments/create', T.customer, { order_id: id })).body.razorpay_order_id;
  });
  const verify = (token, body) => post('/api/payments/verify', token, body);

  test('a valid signature marks the payment paid', async () => {
    const r = await verify(T.customer, { razorpay_order_id: rz, razorpay_payment_id: 'pay_1', razorpay_signature: signature(rz, 'pay_1') });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: 'paid', order_id: id });
    const p = await q1('SELECT status, razorpay_payment_id FROM payments WHERE order_id = $1', [id]);
    expect(p).toMatchObject({ status: 'paid', razorpay_payment_id: 'pay_1' });
  });
  test('a wrong or forged signature is refused and nothing changes', async () => {
    const r = await verify(T.customer, { razorpay_order_id: rz, razorpay_payment_id: 'pay_1', razorpay_signature: 'deadbeef' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Invalid payment signature/);
    const forged = await verify(T.customer, { razorpay_order_id: rz, razorpay_payment_id: 'pay_1', razorpay_signature: signature(rz, 'pay_OTHER') });
    expect(forged.status).toBe(400);
    expect((await q1('SELECT status FROM payments WHERE order_id = $1', [id])).status).toBe('created');
  });
  test('missing fields are refused', async () => {
    expect((await verify(T.customer, { razorpay_order_id: rz })).status).toBe(400);
  });
  test('verifying twice is safe, but another payment id for the same order is refused', async () => {
    const ok = { razorpay_order_id: rz, razorpay_payment_id: 'pay_1', razorpay_signature: signature(rz, 'pay_1') };
    await verify(T.customer, ok);
    const again = await verify(T.customer, ok);
    expect(again.status).toBe(200);
    expect(again.body.already_verified).toBe(true);
    const other = await verify(T.customer, { razorpay_order_id: rz, razorpay_payment_id: 'pay_2', razorpay_signature: signature(rz, 'pay_2') });
    expect(other.status).toBe(409);
  });
  test('only the order\'s customer can verify it', async () => {
    const stranger = await register('p3@demo.com');
    const r = await verify(stranger.token, { razorpay_order_id: rz, razorpay_payment_id: 'pay_1', razorpay_signature: signature(rz, 'pay_1') });
    expect(r.status).toBe(404);
  });
});

describe('payment status', () => {
  test('the customer and an admin can read it, others cannot', async () => {
    const id = (await placeOrder()).body.order.id;
    await pay(id);
    expect((await get(`/api/payments/order/${id}`, T.customer)).body.payment.status).toBe('paid');
    expect((await get(`/api/payments/order/${id}`, T.admin)).status).toBe(200);
    const stranger = await register('p4@demo.com');
    expect((await get(`/api/payments/order/${id}`, stranger.token)).status).toBe(404);
    expect((await get(`/api/payments/order/${id}`, T.driver)).status).toBe(403);
    expect((await get('/api/payments/order/9999', T.admin)).status).toBe(404);
  });
});

describe('refunds by the admin', () => {
  test('a resolved complaint with a refund amount is paid back once', async () => {
    const o = await deliveredOrder({ paymentId: 'pay_a' });
    const c = (await complaint(o.id)).body.complaint.id;
    const early = await post('/api/payments/refund', T.admin, { complaint_id: c });
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/resolved complaint/);
    await patch(`/api/complaints/${c}`, T.admin, { status: 'resolved', resolution: 'Short delivery confirmed', refund_amount: 100 });
    const r = await post('/api/payments/refund', T.admin, { complaint_id: c });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, refunded_amount: 100, payment_status: 'paid' });
    expect(r.body.refund_id).toMatch(/^rfnd_mock/);
    expect((await q1('SELECT refund_paid FROM complaints WHERE id = $1', [c])).refund_paid).toBe(true);
    const twice = await post('/api/payments/refund', T.admin, { complaint_id: c });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toMatch(/already paid/);
  });
  test('an amount can be refunded by order, in parts, never above what is left', async () => {
    const o = await deliveredOrder({ paymentId: 'pay_b' });
    const total = Number((await q1('SELECT total FROM orders WHERE id = $1', [o.id])).total);
    expect((await post('/api/payments/refund', T.admin, { order_id: o.id, amount: 100 })).status).toBe(200);
    const tooMuch = await post('/api/payments/refund', T.admin, { order_id: o.id, amount: total });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(new RegExp(money(total - 100)));
    expect((await post('/api/payments/refund', T.admin, { order_id: o.id, amount: -5 })).status).toBe(400);
    const rest = await post('/api/payments/refund', T.admin, { order_id: o.id, amount: Number(money(total - 100)) });
    expect(rest.body.payment_status).toBe('refunded');
    expect((await post('/api/payments/refund', T.admin, { order_id: o.id, amount: 1 })).status).toBe(409);
  });
  test('needs an admin and exactly one of complaint_id or order_id', async () => {
    expect((await post('/api/payments/refund', T.customer, { complaint_id: 1 })).status).toBe(403);
    expect((await post('/api/payments/refund', T.admin, {})).status).toBe(400);
    expect((await post('/api/payments/refund', T.admin, { complaint_id: 1, order_id: 1, amount: 5 })).status).toBe(400);
    expect((await post('/api/payments/refund', T.admin, { complaint_id: 99 })).status).toBe(404);
    const unpaid = await deliveredOrder();
    expect((await post('/api/payments/refund', T.admin, { order_id: unpaid.id, amount: 10 })).status).toBe(409);
  });
});

describe('cancelling a paid order', () => {
  test('refunds the full amount automatically', async () => {
    const o = await placeOrder();
    await pay(o.body.order.id);
    const r = await post(`/api/orders/${o.body.order.id}/cancel`, T.customer);
    expect(r.status).toBe(200);
    expect(r.body.refund).toMatchObject({ status: 'refunded' });
    expect(r.body.refund.amount).toBeCloseTo(Number(o.body.order.total), 2);
    expect((await q1('SELECT status FROM payments WHERE order_id = $1', [o.body.order.id])).status).toBe('refunded');
    expect(await stock()).toBe('500.00');
    expect((await q1('SELECT is_available FROM drivers WHERE user_id = 3')).is_available).toBe(true);
  });
  test('after a partial refund only the rest is paid back', async () => {
    const o = await placeOrder();
    const total = Number(o.body.order.total);
    await pay(o.body.order.id);
    await post('/api/payments/refund', T.admin, { order_id: o.body.order.id, amount: 100 });
    const r = await post(`/api/orders/${o.body.order.id}/cancel`, T.customer);
    expect(r.body.refund.amount).toBeCloseTo(total - 100, 2);
  });
  test('an unpaid order is cancelled without a refund block', async () => {
    const o = await placeOrder();
    const r = await post(`/api/orders/${o.body.order.id}/cancel`, T.customer);
    expect(r.body).toEqual({ ok: true, status: 'cancelled' });
  });
  test('if Razorpay refuses, the order is still cancelled and the refund stays pending for the admin', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {}); // the refusal is logged by the app
    const o = await placeOrder();
    const id = o.body.order.id;
    await pay(id, 'pay_fail');
    const r = await post(`/api/orders/${id}/cancel`, T.customer);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('cancelled');
    expect(r.body.refund).toMatchObject({ status: 'pending' });
    expect(r.body.refund.reason).toMatch(/captured/);
    expect(await q1('SELECT status, refunded_amount FROM payments WHERE order_id = $1', [id])).toMatchObject({ status: 'paid', refunded_amount: '0.00' });

    const list = await get('/api/payments/pending-refunds', T.admin);
    expect(list.body.count).toBe(1);
    expect(list.body.pending[0]).toMatchObject({ order_id: id, to_refund: o.body.order.total });
    expect((await get('/api/payments/pending-refunds', T.customer)).status).toBe(403);
    expect((await get('/api/payments/pending-refunds')).status).toBe(401);

    const stillRefused = await post('/api/payments/refund', T.admin, { order_id: id, amount: Number(o.body.order.total) });
    expect(stillRefused.status).toBe(502);
    expect(stillRefused.body.error).toMatch(/Payment gateway error/);
    await q("UPDATE payments SET razorpay_payment_id = 'pay_fixed' WHERE order_id = $1", [id]);
    const retry = await post('/api/payments/refund', T.admin, { order_id: id, amount: Number(o.body.order.total) });
    expect(retry.status).toBe(200);
    expect((await get('/api/payments/pending-refunds', T.admin)).body.count).toBe(0);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
  test('paying after cancelling (Razorpay window still open) is refunded at once', async () => {
    const id = (await placeOrder()).body.order.id;
    const rz = (await post('/api/payments/create', T.customer, { order_id: id })).body.razorpay_order_id;
    await post(`/api/orders/${id}/cancel`, T.customer);
    const r = await post('/api/payments/verify', T.customer, { razorpay_order_id: rz, razorpay_payment_id: 'pay_late', razorpay_signature: signature(rz, 'pay_late') });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ order_cancelled: true, status: 'refunded' });
    expect((await q1('SELECT status FROM payments WHERE order_id = $1', [id])).status).toBe('refunded');
  });
});
