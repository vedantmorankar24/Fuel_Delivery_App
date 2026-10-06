const { Pool } = require('pg');

// dotenv must be loaded (in server.js) before this file is required
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

module.exports = {
  pool,
  query: (text, params) => pool.query(text, params),
};
