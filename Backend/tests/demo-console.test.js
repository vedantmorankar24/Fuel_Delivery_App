const http = require('http');
const { JSDOM, ResourceLoader } = require('jsdom');
const { attachRealtime } = require('../src/services/realtime');
const { app, resetDb, closeDb, pay, sleep } = require('./helpers/api');

// Drives the Live Demo Console (dashboard/demo.html) like a presenter would, in a simulated browser,
// against the real app and database. The map and Razorpay Checkout come from the internet, so they are not loaded here.
let server, io, url, win;
class OwnServerOnly extends ResourceLoader {
  fetch(u, options) { return u.startsWith(url) ? super.fetch(u, options) : Promise.resolve(Buffer.from('')); }
}
beforeAll(async () => {
  await resetDb();
  server = http.createServer(app);
  io = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, resolve));
  url = 'http://localhost:' + server.address().port;
  const dom = await JSDOM.fromURL(url + '/dashboard/demo.html?fast=1', {
    runScripts: 'dangerously', resources: new OwnServerOnly(), pretendToBeVisual: true,
    beforeParse(w) { w.fetch = (u, o) => fetch(new URL(u, w.location.href).href, o); },
  });
  win = dom.window;
});
afterAll(async () => { win.close(); await new Promise((resolve) => io.close(resolve)); await closeDb(); });

const el = (id) => win.document.getElementById(id);
const text = (id) => el(id).textContent;
const click = (id) => el(id).dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(60); } return false; };
const orderId = () => Number(/Order #(\d+)/.exec(text('order'))[1]);

test('signs in the five demo accounts and enables the buttons', async () => {
  click('signin');
  expect(await until(() => win.document.querySelectorAll('#chips .on').length === 5)).toBe(true);
  expect(await until(() => !el('place').disabled)).toBe(true);
});

test('the customer finds the pumps, nearest first', async () => {
  click('find');
  expect(await until(() => win.document.querySelectorAll('#pumps li').length === 2)).toBe(true);
  expect(win.document.querySelector('#pumps li').textContent).toMatch(/City Fuel Station.*105\.00/);
  expect(text('resC')).toMatch(/2 pump\(s\) found/);
  expect(text('positions')).toMatch(/City Fuel Station/);
});

test('the driver goes online, the customer orders, the driver gets the job and the customer sees the OTP', async () => {
  click('online');
  expect(await until(() => /online/.test(text('resD')))).toBe(true);
  click('place');
  expect(await until(() => /driver assigned/.test(text('order')))).toBe(true);
  expect(win.document.querySelector('#order .big').textContent).toMatch(/^\d{4}$/);
  expect(text('resC')).toMatch(/a driver was assigned/);
  expect(await until(() => /Order #\d+ \(driver assigned\)/.test(text('job')))).toBe(true);
  await pay(orderId(), 'pay_console');        // Razorpay Checkout needs the internet, so the payment is made through the API here
});

test('the safety checks refuse a wrong OTP and a driver who is too far away', async () => {
  click('start');
  expect(await until(() => /on the way/.test(text('job')))).toBe(true);
  click('wrong');
  expect(await until(() => /Wrong OTP \(4 tries left\)/.test(text('resD')))).toBe(true);
  click('far');
  expect(await until(() => /too far/.test(text('resD')))).toBe(true);
});

test('the driver drives to the customer, the customer tells the OTP and the order is delivered', async () => {
  click('drive');
  expect(await until(() => /arrived at the customer/.test(text('timeline')))).toBe(true);
  expect(text('positions')).toMatch(/Driver:/);
  expect(text('timeline')).toMatch(/\[customer\]  driver:location/);   // pushed live to the customer
  click('fillOtp');
  expect(el('otp').value).toMatch(/^\d{4}$/);
  click('deliver');
  expect(await until(() => /Delivered/.test(text('resD')))).toBe(true);
  expect(await until(() => /delivered/.test(text('order')))).toBe(true);
  expect(text('timeline')).toMatch(/\[customer\]  order:status  delivered/);
});

test('a complaint, the admin resolving it with a refund, and paying the refund', async () => {
  click('complain');
  expect(await until(() => /Complaint raised/.test(text('resC')))).toBe(true);
  click('resolve');
  expect(await until(() => /resolved with a refund/.test(text('resA')))).toBe(true);
  click('payRefund');
  expect(await until(() => /Refund sent through Razorpay \(refund id rfnd_/.test(text('resA')))).toBe(true);
  expect(await until(() => /100\.00/.test(text('stats')))).toBe(true);     // the admin numbers update
  click('rate');
  expect(await until(() => /Thank you for rating/.test(text('resC')))).toBe(true);
});

test('a second order can be cancelled', async () => {
  click('place');
  expect(await until(() => /driver assigned/.test(text('order')) && /Order #/.test(text('order')))).toBe(true);
  const id = orderId();
  click('cancel');
  expect(await until(() => /Cancelled/.test(text('resC')))).toBe(true);
  expect(await until(() => /cancelled/.test(text('order')) && orderId() === id)).toBe(true);
});

test('with both drivers offline the order waits, and it is assigned when driver 2 comes online', async () => {
  click('offlineAll');
  expect(await until(() => /Both drivers are offline/.test(text('resC')))).toBe(true);
  click('place');
  expect(await until(() => /waiting for a driver/.test(text('order')))).toBe(true);
  expect(text('resC')).toMatch(/waits for one/);
  el('actor').value = 'driver2';
  el('actor').dispatchEvent(new win.Event('change', { bubbles: true }));
  click('online');
  expect(await until(() => /driver assigned/.test(text('order')) && /Driver #4/.test(text('order')), 10000)).toBe(true);
  expect(await until(() => /Order #\d+ \(driver assigned\)/.test(text('job')))).toBe(true);
});

test('the pump owner closes the pump and changes the price, and the customer search shows it', async () => {
  click('closePump');
  expect(await until(() => /is closed/.test(text('resA')))).toBe(true);
  click('find');
  expect(await until(() => win.document.querySelectorAll('#pumps li').length === 1)).toBe(true);
  expect(text('pumps')).not.toMatch(/City Fuel Station/);
  click('openPump');
  expect(await until(() => /open again/.test(text('resA')))).toBe(true);
  click('price110');
  expect(await until(() => /Petrol is now .110\.00/.test(text('resA')))).toBe(true);
  click('find');
  expect(await until(() => /City Fuel Station.*110\.00/.test(text('pumps')))).toBe(true);
  click('price105');
  expect(await until(() => /Petrol is now .105\.00/.test(text('resA')))).toBe(true);
});
