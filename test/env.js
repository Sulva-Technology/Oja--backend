// Tests always use their own database and pretend payments, whatever .env says.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.TEST_DATABASE_URL || 'postgresql://oja:oja@localhost:5432/oja_test',
  JWT_SECRET: 'test-only-secret-that-is-long-enough-1234',
  PAYMENTS_PROVIDER: 'sandbox',
  MARKETPLACE_URL: 'http://localhost:3000',
  WORKER_URL: 'http://localhost:3002',
  SMTP_URL: '',
});
