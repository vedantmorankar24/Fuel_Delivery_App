// The tests use their OWN database, so they can never touch your real data.
// By default it is your DATABASE_URL with "_test" added to the database name (fuel_delivery -> fuel_delivery_test).
// Set TEST_DATABASE_URL in .env to use another one. The name must end with _test.
const { URL } = require('url');

function testDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in your .env file. The tests use a separate database named <name>_test.');
  const u = new URL(process.env.DATABASE_URL);
  const name = u.pathname.replace(/^\//, '');
  if (!name.endsWith('_test')) u.pathname = '/' + name + '_test';
  return u.toString();
}
const dbName = () => new URL(testDatabaseUrl()).pathname.replace(/^\//, '');
function adminUrl() { const u = new URL(testDatabaseUrl()); u.pathname = '/postgres'; return u.toString(); }

module.exports = { testDatabaseUrl, dbName, adminUrl };
