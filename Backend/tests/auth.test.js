const jwt = require('jsonwebtoken');
const { app, request, get, post, T, resetDb, closeDb, q1 } = require('./helpers/api');

beforeAll(resetDb);
afterAll(closeDb);

describe('basics', () => {
  test('health check answers ok', async () => {
    const r = await get('/api/health');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
  });
  test('an unknown route gives 404 with a message', async () => {
    const r = await get('/api/nothing-here');
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('Route not found');
  });
  test('broken JSON gives 400 and not 500', async () => {
    const r = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/not valid JSON/);
  });
});

describe('register', () => {
  const body = (o = {}) => ({ name: 'New User', email: 'new@demo.com', password: 'secret123', ...o });

  test('creates a customer and returns a token, never the password hash', async () => {
    const r = await post('/api/auth/register', null, body({ email: 'a1@demo.com' }));
    expect(r.status).toBe(201);
    expect(r.body.user.role).toBe('customer');
    expect(typeof r.body.token).toBe('string');
    expect(JSON.stringify(r.body)).not.toMatch(/password/i);
  });

  test('stores only a bcrypt hash of the password', async () => {
    await post('/api/auth/register', null, body({ email: 'a2@demo.com' }));
    const u = await q1("SELECT password_hash FROM users WHERE email = 'a2@demo.com'");
    expect(u.password_hash).not.toBe('secret123');
    expect(u.password_hash).toMatch(/^\$2[aby]\$/);
  });

  test('the same email twice gives 409, whatever the capital letters', async () => {
    await post('/api/auth/register', null, body({ email: 'Dup@Demo.com' }));
    const r = await post('/api/auth/register', null, body({ email: 'dup@demo.com' }));
    expect(r.status).toBe(409);
  });

  test('a driver account also gets a driver record (offline at first)', async () => {
    const r = await post('/api/auth/register', null, body({ email: 'drv@demo.com', role: 'driver' }));
    expect(r.status).toBe(201);
    const d = await q1('SELECT is_available FROM drivers WHERE user_id = $1', [r.body.user.id]);
    expect(d.is_available).toBe(false);
  });

  test.each([
    ['password shorter than 8', { password: '1234567' }, /at least 8/],
    ['password longer than 72', { password: 'x'.repeat(73) }, /at most 72/],
    ['bad email', { email: 'not-an-email' }, /valid email/],
    ['name that is not text', { name: 123 }, /must be text/],
    ['password that is not text', { password: { a: 1 } }, /must be text/],
    ['role admin', { role: 'admin' }, /role must be/],
    ['unknown role', { role: 'boss' }, /role must be/],
    ['empty name', { name: '' }, /required/],
  ])('refuses %s', async (_label, change, message) => {
    const r = await post('/api/auth/register', null, body({ email: 'x' + Math.random().toString(36).slice(2) + '@demo.com', ...change }));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(message);
  });

  test('an empty body is refused', async () => {
    const r = await post('/api/auth/register', null, {});
    expect(r.status).toBe(400);
  });
});

describe('login', () => {
  test('the right password gives a token for the right user', async () => {
    const r = await post('/api/auth/login', null, { email: 'customer@demo.com', password: 'password123' });
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ id: 5, role: 'customer', email: 'customer@demo.com' });
    const payload = jwt.verify(r.body.token, process.env.JWT_SECRET);
    expect(payload).toMatchObject({ id: 5, role: 'customer' });
    expect(JSON.stringify(r.body)).not.toMatch(/password/i);
  });

  test('capital letters in the email do not matter', async () => {
    const r = await post('/api/auth/login', null, { email: 'CUSTOMER@DEMO.COM', password: 'password123' });
    expect(r.status).toBe(200);
  });

  test('a wrong password and an unknown email give the same message', async () => {
    const wrong = await post('/api/auth/login', null, { email: 'customer@demo.com', password: 'nope-nope' });
    const unknown = await post('/api/auth/login', null, { email: 'nobody@demo.com', password: 'password123' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error).toBe('Invalid email or password');
    expect(unknown.body.error).toBe(wrong.body.error);
  });

  test('missing or non-text fields are refused', async () => {
    expect((await post('/api/auth/login', null, { email: 'customer@demo.com' })).status).toBe(400);
    const r = await post('/api/auth/login', null, { email: { $ne: '' }, password: 'password123' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/must be text/);
  });
});

describe('tokens and roles', () => {
  test('/me returns the profile without the hash', async () => {
    const r = await get('/api/auth/me', T.customer);
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ id: 5, name: 'Demo Customer', role: 'customer' });
    expect(JSON.stringify(r.body)).not.toMatch(/password/i);
  });
  test('no token gives 401', async () => {
    const r = await get('/api/auth/me');
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('Missing token');
  });
  test.each([
    ['a garbage token', 'garbage'],
    ['an expired token', jwt.sign({ id: 5, role: 'customer' }, 'x', { expiresIn: -10 })],
    ['a token signed with another secret', jwt.sign({ id: 5, role: 'admin' }, 'another-secret')],
  ])('%s gives 401', async (_label, token) => {
    const r = await get('/api/auth/me', token);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('Invalid or expired token');
  });
  test('a token for the wrong role is refused with 403', async () => {
    expect((await post('/api/orders', T.driver, {})).status).toBe(403);
    expect((await get('/api/admin/stats', T.customer)).status).toBe(403);
    const r = await post('/api/orders', T.owner, {});
    expect(r.body.error).toBe('Forbidden for your role');
  });
});
