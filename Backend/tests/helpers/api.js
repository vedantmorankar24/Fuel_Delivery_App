// Shared helpers for the tests: calls to the app, tokens, database reset and small shortcuts.
const request = require('supertest');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const db = require('../../src/db');

const schema = fs.readFileSync(path.join(__dirname, '../../sql/schema.sql'), 'utf8');
const seed = fs.readFileSync(path.join(__dirname, '../../sql/seed.sql'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A fresh database with the demo data: users 1 admin, 2 owner, 3 driver1, 4 driver2, 5 customer; pumps 1 and 2.
async function resetDb() { await sleep(80); await db.pool.query(schema); await db.pool.query(seed); }
async function closeDb() { await sleep(150); await db.pool.end(); }
const q = async (text, params) => (await db.pool.query(text, params)).rows;
const q1 = async (text, params) => (await q(text, params))[0];

// Tokens for the demo users (signed directly, so tests do not depend on the login endpoint)
const tokenFor = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
const T = {
  admin: tokenFor(1, 'admin'), owner: tokenFor(2, 'pump_owner'), driver: tokenFor(3, 'driver'),
  driver2: tokenFor(4, 'driver'), customer: tokenFor(5, 'customer'),
};

const call = (method, url, token, body) => {
  let r = request(app)[method](url);
  if (token) r = r.set('Authorization', 'Bearer ' + token);
  return body === undefined ? r : r.send(body);
};
const get = (url, token) => call('get', url, token);
const post = (url, token, body) => call('post', url, token, body === undefined ? {} : body);
const put = (url, token, body) => call('put', url, token, body);
const patch = (url, token, body) => call('patch', url, token, body === undefined ? {} : body);

const ORDER = { fuel_type: 'petrol', litres: 3, lat: 12.9716, lng: 77.5946 };
const placeOrder = (token = T.customer, body = ORDER) => post('/api/orders', token, body);

async function register(email, role = 'customer') {
  const r = await post('/api/auth/register', null, { name: 'Test ' + email, email, password: 'secret123', role });
  return { token: r.body.token, id: r.body.user && r.body.user.id, res: r };
}

const signature = (razorpayOrderId, paymentId) =>
  crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(razorpayOrderId + '|' + paymentId).digest('hex');
// Creates a payment for an order and verifies it, like the app does after Razorpay Checkout
async function pay(orderId, paymentId = 'pay_ok', token = T.customer) {
  const c = await post('/api/payments/create', token, { order_id: orderId });
  const rz = c.body.razorpay_order_id;
  return post('/api/payments/verify', token, { razorpay_order_id: rz, razorpay_payment_id: paymentId, razorpay_signature: signature(rz, paymentId) });
}

const start = (id, token = T.driver) => patch(`/api/orders/${id}/start`, token);
const deliver = (id, otp, token = T.driver, lat = 12.9716, lng = 77.5946) => post(`/api/orders/${id}/deliver`, token, { otp, lat, lng });

// Places an order and takes it all the way to delivered. Returns { id, otp }.
async function deliveredOrder({ paymentId, customer = T.customer, driver = T.driver } = {}) {
  const o = await placeOrder(customer);
  const id = o.body.order.id, otp = o.body.order.otp;
  if (paymentId) await pay(id, paymentId, customer);
  await start(id, driver);
  await deliver(id, otp, driver);
  return { id, otp };
}

// 'count' delivered orders for a driver, each with the same rating (inserted directly in the database)
async function seedRatings(driverId, rating, count) {
  await q(`WITH o AS (INSERT INTO orders(customer_id,pump_id,driver_id,fuel_type,litres,fuel_cost,delivery_fee,total,status,delivery_location,otp_code,otp_expires_at)
             SELECT 5,1,$1,'petrol',1,105,30,135,'delivered',ST_SetSRID(ST_MakePoint(77.59,12.97),4326)::geography,'0000',now()
               FROM generate_series(1,$3::int) RETURNING id)
           INSERT INTO ratings(order_id, rating) SELECT id, $2 FROM o`, [driverId, rating, count]);
}
const setDriversAvailable = (flag) => q('UPDATE drivers SET is_available = $1', [flag]);

async function waitFor(fn, ms = 3000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}

module.exports = { app, db, request, T, tokenFor, resetDb, closeDb, q, q1, get, post, put, patch, ORDER, placeOrder, register,
  signature, pay, start, deliver, deliveredOrder, seedRatings, setDriversAvailable, waitFor, sleep };
