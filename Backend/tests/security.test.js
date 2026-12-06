const { spawnSync } = require('child_process');
const os = require('os');
const path = require('path');
const { request, get, post, resetDb, closeDb } = require('./helpers/api');

beforeAll(resetDb);
afterAll(closeDb);

// Builds a separate copy of the app with other settings (limits are read when the app is created)
const pools = [];
function loadApp(env) {
  const saved = {};
  Object.keys(env).forEach((k) => { saved[k] = process.env[k]; process.env[k] = env[k]; });
  let app;
  jest.isolateModules(() => { app = require('../src/app'); pools.push(require('../src/db').pool); });
  Object.keys(env).forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  return app;
}
afterAll(async () => { await Promise.all(pools.map((p) => p.end())); });

const login = (app, email, password) => request(app).post('/api/auth/login').send({ email, password });

describe('headers and request rules', () => {
  test('security headers are set and the server name is hidden', async () => {
    const r = await get('/api/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBeDefined();
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['strict-transport-security']).toBeDefined();
    expect(r.headers['x-powered-by']).toBeUndefined();
  });
  test('API answers are not cacheable (they can hold tokens and OTPs)', async () => {
    expect((await get('/api/health')).headers['cache-control']).toBe('no-store');
  });
  test('the dashboard is served and carries the headers too', async () => {
    const r = await get('/dashboard/');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.text).toContain('Fuel Delivery');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });
  test('a body over 100 KB gets 413, a normal large one is accepted', async () => {
    const big = await post('/api/auth/login', null, { email: 'a@b.com', password: 'x'.repeat(150000) });
    expect(big.status).toBe(413);
    const ok = await post('/api/auth/register', null, { name: 'x'.repeat(90000), email: 'a@b.com', password: 'secret123' });
    expect(ok.status).toBe(400);
    expect(ok.body.error).toMatch(/at most 100/);
  });
  test('CORS is open by default', async () => {
    const r = await request(require('./helpers/api').app).get('/api/health').set('Origin', 'https://anything.example');
    expect(r.headers['access-control-allow-origin']).toBe('*');
  });
});

describe('login lockout', () => {
  test('3 failures lock one account, in any capitalisation, but not other accounts', async () => {
    const app = loadApp({ LOGIN_MAX_FAILURES: '3', LOGIN_IP_MAX_FAILURES: '0' });
    for (let i = 0; i < 3; i++) expect((await login(app, 'driver2@demo.com', 'wrong-' + i)).status).toBe(401);
    const blocked = await login(app, 'driver2@demo.com', 'wrong-again');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/this account/);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await login(app, 'driver2@demo.com', 'password123')).status).toBe(429);
    expect((await login(app, 'DRIVER2@DEMO.COM', 'password123')).status).toBe(429);
    expect((await login(app, 'customer@demo.com', 'password123')).status).toBe(200);
  });
  test('successful logins are never counted', async () => {
    const app = loadApp({ LOGIN_MAX_FAILURES: '3', LOGIN_IP_MAX_FAILURES: '3' });
    for (let i = 0; i < 8; i++) expect((await login(app, 'customer@demo.com', 'password123')).status).toBe(200);
  });
  test('failures from one place are limited across accounts', async () => {
    const app = loadApp({ LOGIN_IP_MAX_FAILURES: '3', LOGIN_MAX_FAILURES: '0' });
    for (let i = 0; i < 3; i++) expect((await login(app, `nobody${i}@demo.com`, 'wrong-password')).status).toBe(401);
    const blocked = await login(app, 'nobody9@demo.com', 'wrong-password');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/failed login attempts/);
    expect((await login(app, 'customer@demo.com', 'password123')).status).toBe(429);
  });
});

describe('request and sign-up limits', () => {
  test('each visitor has their own request allowance, and the health check is exempt', async () => {
    const app = loadApp({ RATE_LIMIT_PER_MINUTE: '5', TRUST_PROXY: '1' });
    const near = (ip) => request(app).get('/api/pumps/nearby').set('X-Forwarded-For', ip);
    for (let i = 0; i < 5; i++) expect((await near('10.0.0.1')).status).toBe(400);
    const blocked = await near('10.0.0.1');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/Too many requests/);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await near('10.0.0.2')).status).toBe(400);
    expect((await request(app).get('/api/health').set('X-Forwarded-For', '10.0.0.1')).status).toBe(200);
  });
  test('sign-ups are limited per hour', async () => {
    const app = loadApp({ REGISTER_PER_HOUR: '2' });
    expect((await request(app).post('/api/auth/register').send({})).status).toBe(400);
    expect((await request(app).post('/api/auth/register').send({})).status).toBe(400);
    const blocked = await request(app).post('/api/auth/register').send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/sign-ups/);
  });
});

describe('CORS limited to chosen websites', () => {
  let app;
  beforeAll(() => { app = loadApp({ CORS_ORIGINS: 'http://localhost:5500, http://127.0.0.1:5500' }); });

  test('allowed websites get the header (spaces in the list are ignored)', async () => {
    expect((await request(app).get('/api/health').set('Origin', 'http://localhost:5500')).headers['access-control-allow-origin']).toBe('http://localhost:5500');
    expect((await request(app).get('/api/health').set('Origin', 'http://127.0.0.1:5500')).headers['access-control-allow-origin']).toBe('http://127.0.0.1:5500');
  });
  test('other websites get none, but requests without an Origin still work', async () => {
    expect((await request(app).get('/api/health').set('Origin', 'https://evil.example')).headers['access-control-allow-origin']).toBeUndefined();
    expect((await request(app).get('/api/health')).status).toBe(200);
  });
  test('the browser pre-check passes only for allowed websites', async () => {
    const ok = await request(app).options('/api/orders').set('Origin', 'http://localhost:5500').set('Access-Control-Request-Method', 'POST');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5500');
    const no = await request(app).options('/api/orders').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(no.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('start-up checks', () => {
  const serverJs = path.join(__dirname, '..', 'src', 'server.js');
  const run = (env) => spawnSync(process.execPath, [serverJs], { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 20000 });

  test('the server stops with a clear message when JWT_SECRET is missing', () => {
    const env = { ...process.env, DATABASE_URL: 'postgres://x:y@localhost:5432/z' };
    delete env.JWT_SECRET;
    const r = run(env);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/JWT_SECRET is not set/);
  });
  test('and when DATABASE_URL is missing', () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const r = run(env);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/DATABASE_URL is not set/);
  });
});
