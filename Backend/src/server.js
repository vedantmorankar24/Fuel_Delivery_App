require('dotenv').config(); // must be first, before db.js is loaded

// ---- start-up checks: stop at once with a clear message instead of failing later on every login ----
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set. Copy .env.example to .env and set a long random text.');
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 16 || process.env.JWT_SECRET === 'change_this_to_a_long_random_string') {
  console.warn('Warning: JWT_SECRET is short or still the example value. Use a long random text before you deploy.');
}

const http = require('http');
const app = require('./app');
const { attachRealtime } = require('./services/realtime');

const num = (v, fallback) => (v === undefined || v === '' ? fallback : Number(v));

const PORT = process.env.PORT || 5000;
const server = http.createServer(app);
attachRealtime(server);                       // Socket.IO live tracking on the same port
server.listen(PORT, () => console.log(`API running on http://localhost:${PORT}`));

// Every ASSIGNMENT_RETRY_SECONDS (default 30; 0 turns it off): give waiting orders to free drivers,
// and cancel (with a refund) the orders that waited longer than ASSIGNMENT_TIMEOUT_MINUTES.
const retrySeconds = num(process.env.ASSIGNMENT_RETRY_SECONDS, 30);
if (retrySeconds > 0) {
  const { runAssignmentCycle } = require('./services/assignment');
  setInterval(() => runAssignmentCycle().catch((e) => console.error('Assignment cycle failed:', e.message)), retrySeconds * 1000).unref();
}
