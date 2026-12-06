const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../db');
const { auth } = require('../middleware/auth');

const sign = (u) =>
  jwt.sign({ id: u.id, role: u.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

// POST /api/auth/register  { name, email, phone, password, role }
// Admin accounts cannot be created through the API (insert them in the database).
router.post('/register', async (req, res, next) => {
  try {
    const { name, email, phone, password, role = 'customer' } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email and password are required' });
    }
    if ([name, email, password].some((v) => typeof v !== 'string')) {
      return res.status(400).json({ error: 'name, email and password must be text' });
    }
    if (name.length > 100) return res.status(400).json({ error: 'name must be at most 100 characters' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return res.status(400).json({ error: 'Enter a valid email address' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (password.length > 72) return res.status(400).json({ error: 'Password must be at most 72 characters' });
    if (!['customer', 'driver', 'pump_owner'].includes(role)) {
      return res.status(400).json({ error: 'role must be customer, driver or pump_owner' });
    }

    const hash = await bcrypt.hash(password, 10);
    const r = await query(
      `INSERT INTO users (name, email, phone, password_hash, role)
       VALUES ($1, lower($2), $3, $4, $5) RETURNING id, name, email, role`,
      [name, email, phone || null, hash, role]
    );
    const user = r.rows[0];
    if (role === 'driver') await query('INSERT INTO drivers (user_id) VALUES ($1)', [user.id]);

    res.status(201).json({ user, token: sign(user) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Email already registered' });
    next(e);
  }
});

// POST /api/auth/login  { email, password }
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
    if (typeof email !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'email and password must be text' });

    const r = await query('SELECT * FROM users WHERE email = lower($1)', [email]);
    const u = r.rows[0];
    if (!u || !(await bcrypt.compare(password, u.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const user = { id: u.id, name: u.name, email: u.email, role: u.role };
    res.json({ user, token: sign(user) });
  } catch (e) {
    next(e);
  }
});

// GET /api/auth/me
router.get('/me', auth, async (req, res, next) => {
  try {
    const r = await query('SELECT id, name, email, phone, role FROM users WHERE id = $1', [req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'User not found' });
    res.json({ user: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
