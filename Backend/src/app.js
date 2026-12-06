// The Express app: middleware, security, routes. It does not start listening, so the tests
// (and src/server.js) can both use it. Start-up checks and the timer live in src/server.js.
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');

const num = (v, fallback) => (v === undefined || v === '' ? fallback : Number(v));

const app = express();
app.disable('x-powered-by');
// Behind a hosting proxy (Render, Railway, ...) set TRUST_PROXY=1 so limits count each visitor, not the proxy.
if (num(process.env.TRUST_PROXY, 0) > 0) app.set('trust proxy', num(process.env.TRUST_PROXY, 0));

// Security headers. The content security policy is off because the dashboard uses inline scripts and a CDN.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// CORS: any origin by default. Set CORS_ORIGINS=http://localhost:5500,https://mysite.com to allow only those.
// Requests with no Origin header (mobile apps, curl, server to server) are always allowed.
const origins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors(origins.length ? { origin: (origin, cb) => cb(null, !origin || origins.includes(origin)) } : {}));

app.use(express.json({ limit: process.env.BODY_LIMIT || '100kb' }));

// API answers can contain tokens or OTPs, so browsers and proxies must not keep them
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// ---- rate limiting (all numbers can be changed in .env; 0 turns a limit off) ----
const tooMany = (what) => (req, res) => {
  const mins = Math.max(1, Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 60000));
  res.status(429).json({ error: `Too many ${what}. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.` });
};
const limiter = (opts) => rateLimit({ standardHeaders: 'draft-7', legacyHeaders: false, ...opts });

const perMinute = num(process.env.RATE_LIMIT_PER_MINUTE, 300);       // every API request, per visitor
if (perMinute > 0) {
  app.use('/api', limiter({ windowMs: 60 * 1000, limit: perMinute, skip: (req) => req.path === '/health', handler: tooMany('requests') }));
}
const loginIpMax = num(process.env.LOGIN_IP_MAX_FAILURES, 30);        // failed logins per visitor in 15 minutes
if (loginIpMax > 0) {
  app.post('/api/auth/login', limiter({ windowMs: 15 * 60 * 1000, limit: loginIpMax, skipSuccessfulRequests: true, handler: tooMany('failed login attempts') }));
}
const loginMax = num(process.env.LOGIN_MAX_FAILURES, 10);             // failed logins per account in 15 minutes
if (loginMax > 0) {
  app.post('/api/auth/login', limiter({
    windowMs: 15 * 60 * 1000, limit: loginMax, skipSuccessfulRequests: true,
    keyGenerator: (req) => 'email:' + String((req.body && req.body.email) || '').toLowerCase().slice(0, 100),
    handler: tooMany('failed login attempts for this account'),
  }));
}
const registerMax = num(process.env.REGISTER_PER_HOUR, 20);           // new accounts per visitor per hour
if (registerMax > 0) {
  app.post('/api/auth/register', limiter({ windowMs: 60 * 60 * 1000, limit: registerMax, handler: tooMany('sign-ups') }));
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/pumps', require('./routes/pumps'));
app.use('/api/drivers', require('./routes/drivers'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/complaints', require('./routes/complaints'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/ratings', require('./routes/ratings'));
app.use('/api/admin', require('./routes/admin'));

// Admin and pump owner dashboard (a static page; every request it makes to the API still needs a token)
app.use('/dashboard', express.static(path.join(__dirname, '..', 'dashboard')));

// Developer-only page to try a Razorpay test payment in the browser (off unless ENABLE_TEST_PAGE=true)
if (process.env.ENABLE_TEST_PAGE === 'true') {
  app.use('/tools', express.static(path.join(__dirname, '..', 'tools')));
}

app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

// central error handler: clear messages for bad requests, a safe message for real errors
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server' });
});

module.exports = app;
