// Runs once before all tests: makes sure the test database exists (tables are reset by each test file).
const { Client } = require('pg');

module.exports = async () => {
  require('dotenv').config();
  const { dbName, adminUrl } = require('./test-db');
  const name = dbName();
  if (!name.endsWith('_test')) throw new Error(`Refusing to run: the test database must be named ..._test, but it is "${name}".`);
  const admin = new Client({ connectionString: adminUrl() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
};
