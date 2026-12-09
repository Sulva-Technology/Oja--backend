// Loaded in every e2e worker BEFORE any app code, so loadConfig() sees a deterministic test environment.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres@localhost:5433/oja_test';
process.env.JWT_SECRET = 'e2e-secret-e2e-secret-e2e-secret-e2e-secret';
process.env.PAYMENT_PROVIDER = 'mock';
process.env.MAIL_PROVIDER = 'console';
process.env.THROTTLE_DISABLED = '1';
process.env.CORS_ORIGINS = 'https://app.example.com';
process.env.AUTO_RELEASE_HOURS = '72';
