const http = require('http');
const path = require('path');
const fs = require('fs');
const { JSDOM, ResourceLoader } = require('jsdom');
const { attachRealtime } = require('../src/services/realtime');
const { app, T, resetDb, closeDb, q, q1, placeOrder, deliveredOrder, post, start, deliver, pay, sleep } = require('./helpers/api');

// Uses the Fuel Relay dashboard (dashboard/index.html) in a simulated browser against the real app and database.
// React comes from node_modules instead of the internet. The map and Razorpay Checkout need the internet, so they are not loaded here.
let server, io, url;
const LOCAL = {
  'https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.production.min.js': 'react/umd/react.production.min.js',
  'https://cdn.jsdelivr.net/npm/react-dom@18.3.1/umd/react-dom.production.min.js': 'react-dom/umd/react-dom.production.min.js',
  'https://cdn.jsdelivr.net/npm/htm@3.1.1/dist/htm.umd.js': 'htm/dist/htm.umd.js',
};
const cancellable = (buffer) => { const p = Promise.resolve(buffer); p.abort = () => {}; return p; };   // jsdom may cancel a request when a window closes
class Loader extends ResourceLoader {
  fetch(u, options) {
    if (LOCAL[u]) return cancellable(fs.readFileSync(path.join(__dirname, '..', 'node_modules', LOCAL[u])));
    return u.startsWith(url) ? super.fetch(u, options) : cancellable(Buffer.from(''));
  }
}
const windows = [];
beforeAll(async () => {
  server = http.createServer(app);
  io = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, resolve));
  url = 'http://localhost:' + server.address().port;
});
beforeEach(resetDb);
afterEach(() => { windows.splice(0).forEach((w) => w.close()); });
afterAll(async () => { await new Promise((resolve) => io.close(resolve)); await closeDb(); });

async function open(storage = {}) {
  const dom = await JSDOM.fromURL(url + '/dashboard/?fast=1', {
    runScripts: 'dangerously', resources: new Loader(), pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, w.location.href).href, o);
      Object.entries(storage).forEach(([k, v]) => w.localStorage.setItem(k, v));
    },
  });
  const w = dom.window;
  windows.push(w);
  const d = w.document;
  const page = {
    w, d,
    text: () => d.getElementById('root').textContent,      // what is on the screen (not the page's own script)
    $: (sel) => d.querySelector(sel),
    $$: (sel) => [...d.querySelectorAll(sel)],
    click: (elOrSel) => (typeof elOrSel === 'string' ? d.querySelector(elOrSel) : elOrSel).dispatchEvent(new w.MouseEvent('click', { bubbles: true })),
    btn: (label, root) => [...(root || d).querySelectorAll('button, a.btn')].find((b) => b.textContent.trim() === label || b.textContent.trim().endsWith(label)),
    set(el, v) {
      const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
      el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    },
    async until(fn, ms = 9000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* not ready */ } await sleep(60); } return false; },
    tabs: () => [...d.querySelectorAll('nav.tabs button')].map((b) => b.textContent.trim()),
    async signIn(who) { await page.until(() => page.$('.quick button')); page.click(page.btn(who)); await page.until(() => page.$('nav.tabs')); },
  };
  return page;
}

describe('bright and dark mode', () => {
  test('the toggle switches the theme and remembers it', async () => {
    const p = await open();
    expect(p.d.documentElement.getAttribute('data-theme')).toBe('light');
    await p.until(() => p.$('.iconbtn'));
    p.click('.iconbtn');
    expect(await p.until(() => p.d.documentElement.getAttribute('data-theme') === 'dark')).toBe(true);
    expect(p.w.localStorage.getItem('fr_theme')).toBe('dark');
    p.click('.iconbtn');
    expect(await p.until(() => p.d.documentElement.getAttribute('data-theme') === 'light')).toBe(true);
    expect(p.w.localStorage.getItem('fr_theme')).toBe('light');
  });
  test('a saved choice is used when the page opens', async () => {
    const p = await open({ fr_theme: 'dark' });
    expect(await p.until(() => p.$('#email'))).toBe(true);            // the login page has rendered
    expect(p.d.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});

describe('sign in', () => {
  test('a wrong password shows the server message', async () => {
    const p = await open();
    await p.until(() => p.$('#email'));
    p.set(p.$('#email'), 'admin@demo.com'); p.set(p.$('#password'), 'wrong-password');
    p.$('form').dispatchEvent(new p.w.Event('submit', { bubbles: true, cancelable: true }));
    expect(await p.until(() => /Invalid email or password/.test(p.text()))).toBe(true);
  });
  test('the quick buttons sign in each demo role with the right tabs', async () => {
    const expected = { Admin: ['Overview', 'Orders', 'Complaints', 'Refunds', 'Feedback'], 'Pump owner': ['My pump', 'Feedback'], Customer: ['Track order', 'New order', 'My orders'], Driver: ['Active delivery', 'Completed'] };
    for (const [who, tabs] of Object.entries(expected)) {
      const p = await open();
      await p.signIn(who);
      expect(p.tabs()).toEqual(tabs);
      expect(p.$('header .pill').textContent).toBe(who === 'Pump owner' ? 'Pump Owner' : who);
    }
  });
});

describe('admin', () => {
  test('sees the overview, opens a tracked order, and reads the customer feedback', async () => {
    const o = await deliveredOrder({ paymentId: 'pay_dash1' });
    await post('/api/ratings', T.customer, { order_id: o.id, rating: 5, comment: 'Quick and polite driver' });
    const p = await open();
    await p.signIn('Admin');
    expect(await p.until(() => /Total orders/.test(p.text()))).toBe(true);

    p.click(p.btn('Orders'));
    expect(await p.until(() => p.$$('tbody tr.click').length === 1)).toBe(true);
    expect(p.$('tbody tr.click').textContent).toMatch(/Delivered.*Payment received/);
    p.click('tbody tr.click');
    expect(await p.until(() => /Track Order #/.test(p.text()) && /Delivery Progress/.test(p.text()))).toBe(true);
    expect(p.text()).toMatch(/Order Details/);
    expect(p.text()).toMatch(/Driver One/);
    expect(p.text()).toMatch(/Quick and polite driver/);          // the feedback shows in the order panel
    p.click(p.btn('Close'));

    p.click(p.btn('Feedback'));
    expect(await p.until(() => /1 review/.test(p.text()) && /Quick and polite driver/.test(p.text()))).toBe(true);
    expect(p.$('.big-avg').textContent).toBe('5');
    p.click(p.$$('.dist')[1]);                                      // the 4 star bar
    expect(await p.until(() => /No feedback yet/.test(p.text()))).toBe(true);
    p.click(p.$$('.dist')[0]);                                      // the 5 star bar
    expect(await p.until(() => /Quick and polite driver/.test(p.text()))).toBe(true);
  });
});

describe('pump owner', () => {
  test('sees the pump, updates the stock and price, closes it, and sees orders and feedback', async () => {
    const o = await deliveredOrder();
    await post('/api/ratings', T.customer, { order_id: o.id, rating: 4, comment: 'Good service' });
    const p = await open();
    await p.signIn('Pump owner');
    expect(await p.until(() => /City Fuel Station/.test(p.text()) && /Open/.test(p.$('.open-pill').textContent))).toBe(true);
    expect(p.text()).toMatch(/Inventory/);
    expect(p.text()).toMatch(/Pump Orders/);
    expect(await p.until(() => /#\d+/.test(p.$$('table').pop().textContent) && /Delivered/.test(p.$$('table').pop().textContent))).toBe(true);

    const card = () => p.$('[data-pump="1"]');
    p.click(p.btn('Update Stock', card()));
    expect(await p.until(() => card().querySelector('input[aria-label="petrol price"]'))).toBe(true);
    p.set(card().querySelector('input[aria-label="petrol price"]'), '110');
    p.set(card().querySelector('input[aria-label="petrol stock"]'), '450');
    p.click(p.btn('Save', card().querySelector('input[aria-label="petrol price"]').closest('tr')));
    expect(await p.until(() => /Saved\./.test(card().textContent))).toBe(true);
    expect((await q1("SELECT price_per_litre || '/' || stock_litres AS v FROM fuel_inventory WHERE pump_id = 1 AND fuel_type = 'petrol'")).v).toBe('110.00/450.00');

    p.click(p.btn('Close pump', card()));
    expect(await p.until(() => /Closed/.test(card().querySelector('.open-pill').textContent))).toBe(true);
    expect((await q1('SELECT is_open FROM pumps WHERE id = 1')).is_open).toBe(false);
    p.click(p.btn('Open pump', card()));
    expect(await p.until(() => /Open/.test(card().querySelector('.open-pill').textContent) && !/Closed/.test(card().querySelector('.open-pill').textContent))).toBe(true);

    p.click(p.btn('Feedback'));
    expect(await p.until(() => /Good service/.test(p.text()) && /Demo/.test(p.text()))).toBe(true);
    expect(p.text()).not.toMatch(/Demo Customer/);                  // customers show by first name only
  });
});

describe('customer', () => {
  test('orders fuel, tracks it with the OTP and the driver, and sends feedback after delivery', async () => {
    const p = await open();
    await p.signIn('Customer');
    expect(await p.until(() => /No active order/.test(p.text()))).toBe(true);

    p.click(p.btn('New order'));
    expect(await p.until(() => p.$('#litres'))).toBe(true);
    p.click(p.btn('Find pumps'));
    expect(await p.until(() => /Pumps near you/.test(p.text()) && /City Fuel Station/.test(p.text()))).toBe(true);
    p.click(p.btn('Place order'));
    expect(await p.until(() => /Track Order #\d+/.test(p.text()) && /Driver assigned/.test(p.text()))).toBe(true);
    const id = Number(/Track Order #(\d+)/.exec(p.text())[1]);
    const otp = p.$('.digits').textContent;
    expect(otp).toMatch(/^\d{4}$/);
    expect(p.text()).toMatch(/Driver One/);
    expect(p.text()).toMatch(/Fuel Delivery Partner/);
    expect(p.text()).toMatch(/Delivery Progress/);
    expect(p.text()).toMatch(/City Fuel Station/);

    await pay(id, 'pay_dash2');                                     // Razorpay Checkout needs the internet, so the payment is made through the API
    expect(await p.until(() => /Payment received/.test(p.text()))).toBe(true);
    await start(id);
    expect(await p.until(() => /On the way/.test(p.text()))).toBe(true);
    await deliver(id, otp);
    expect(await p.until(() => /No active order/.test(p.text()))).toBe(true);

    p.click(p.btn('My orders'));
    expect(await p.until(() => /Delivered/.test(p.text()) && /How was your fuel delivery/.test(p.text()))).toBe(true);
    expect(p.btn('Send feedback').disabled).toBe(true);              // a star must be chosen first
    p.click('button[aria-label="4 stars"]');
    p.set(p.$('textarea'), 'Arrived quickly');
    p.click(p.btn('Send feedback'));
    expect(await p.until(() => /Thank you for your feedback/.test(p.text()))).toBe(true);
    const saved = await q1('SELECT rating, comment FROM ratings WHERE order_id = $1', [id]);
    expect(saved).toEqual({ rating: 4, comment: 'Arrived quickly' });
  });
  test('a customer can cancel an order from the tracking screen', async () => {
    await placeOrder();
    const p = await open();
    await p.signIn('Customer');
    expect(await p.until(() => /Track Order #/.test(p.text()))).toBe(true);
    p.click(p.btn('Cancel order'));
    expect(await p.until(() => /No active order/.test(p.text()))).toBe(true);
    expect((await q1("SELECT status FROM orders ORDER BY id DESC LIMIT 1")).status).toBe('cancelled');
  });
});

describe('driver', () => {
  test('goes online, takes a job, starts the trip, is refused a wrong OTP, delivers, and sees it completed', async () => {
    const p = await open();
    await p.signIn('Driver');
    expect(await p.until(() => /You are offline/.test(p.text()))).toBe(true);
    p.click(p.btn('Go online'));
    expect(await p.until(() => /You are online/.test(p.text()))).toBe(true);
    expect((await q1('SELECT is_available FROM drivers WHERE user_id = 3')).is_available).toBe(true);

    const o = await placeOrder();                                   // a customer orders: driver 1 is the nearest
    const id = o.body.order.id, otp = o.body.order.otp;
    expect(await p.until(() => new RegExp('Delivery #' + id).test(p.text()) && /Pickup \(Fuel Source\)/.test(p.text()))).toBe(true);
    expect(p.text()).toMatch(/City Fuel Station/);
    expect(p.text()).toMatch(/Destination \(Delivery\)/);
    expect(p.btn('Directions').getAttribute('href')).toMatch(/google\.com\/maps\/dir/);

    p.click(p.btn('Start trip'));
    expect(await p.until(() => /On the way/.test(p.text()))).toBe(true);
    p.click(p.btn('Verify Delivery OTP'));
    expect(await p.until(() => p.$('#otp'))).toBe(true);
    p.set(p.$('#otp'), otp === '0000' ? '1111' : '0000');
    p.click(p.btn('Deliver'));
    expect(await p.until(() => /Wrong OTP/.test(p.text()))).toBe(true);
    p.set(p.$('#otp'), otp);
    p.click(p.btn('Deliver'));
    expect(await p.until(() => /Delivered\. Well done/.test(p.text()))).toBe(true);
    expect(await p.until(() => /No active delivery/.test(p.text()))).toBe(true);
    expect((await q1('SELECT status FROM orders WHERE id = $1', [id])).status).toBe('delivered');

    await post('/api/ratings', T.customer, { order_id: id, rating: 5, comment: 'Polite driver' });
    p.click(p.btn('Completed'));
    expect(await p.until(() => new RegExp('Delivery #' + id).test(p.text()) && /Polite driver/.test(p.text()) && /1 rating/.test(p.text()))).toBe(true);
  });
});
