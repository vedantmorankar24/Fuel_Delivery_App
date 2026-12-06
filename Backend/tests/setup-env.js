// Runs before every test file: points the app at the test database and fixes the settings the tests rely on,
// so the results do not depend on what is in your .env.
require('dotenv').config();
const { testDatabaseUrl } = require('./test-db');

const env = {
  NODE_ENV: 'test',
  DATABASE_URL: testDatabaseUrl(),
  JWT_SECRET: 'test-secret-test-secret-123456',
  RAZORPAY_KEY_ID: 'rzp_test_mock',
  RAZORPAY_KEY_SECRET: 'mocksecret',
  REQUIRE_PAYMENT_BEFORE_START: 'false',
  ENABLE_TEST_PAGE: 'false',
  MAX_LITRES_PER_ORDER: '5',
  DELIVERY_BASE_FEE: '30',
  DELIVERY_FEE_PER_KM: '8',
  PUMP_SEARCH_RADIUS_KM: '15',
  DELIVERY_PROXIMITY_M: '100',
  ASSIGN_WEIGHT_DISTANCE: '0.7',
  ASSIGN_WEIGHT_RATING: '0.3',
  ASSIGN_PRIOR_RATING: '4',
  ASSIGN_PRIOR_WEIGHT: '3',
  ASSIGNMENT_RETRY_SECONDS: '0',
  ASSIGNMENT_TIMEOUT_MINUTES: '15',
  RATE_LIMIT_PER_MINUTE: '0',
  LOGIN_MAX_FAILURES: '0',
  LOGIN_IP_MAX_FAILURES: '0',
  REGISTER_PER_HOUR: '0',
  BODY_LIMIT: '100kb',
  CORS_ORIGINS: '',
  TRUST_PROXY: '0',
};
Object.assign(process.env, env);
