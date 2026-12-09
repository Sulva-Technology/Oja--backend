import { loadConfig } from './config';

const prod = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@db:5432/oja',
  JWT_SECRET: 'x'.repeat(48),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  CORS_ORIGINS: 'https://shop.oja.ng,https://work.oja.ng/',
  PAYMENT_PROVIDER: 'paystack',
  PAYSTACK_SECRET_KEY: 'sk_live_xxx',
  MAIL_PROVIDER: 'resend',
  RESEND_API_KEY: 're_xxx',
  BUYER_PORTAL_URL: 'https://shop.oja.ng',
  WORKER_PORTAL_URL: 'https://work.oja.ng',
  ADMIN_PORTAL_URL: 'https://admin.oja.ng',
  ...over,
});

describe('loadConfig', () => {
  it('accepts a complete production config and normalises it', () => {
    const c = loadConfig(prod());
    expect(c.isProduction).toBe(true);
    expect(c.corsOrigins).toEqual(['https://shop.oja.ng', 'https://work.oja.ng']);
    expect(c.swaggerEnabled).toBe(false);
    expect(c.trustProxy).toBe(1);
    expect(c.dataEncryptionKey).toHaveLength(32);
  });

  it.each([
    ['missing JWT_SECRET', { JWT_SECRET: '' }, /JWT_SECRET is required/],
    ['short JWT_SECRET', { JWT_SECRET: 'short' }, /at least 32/],
    ['missing encryption key', { DATA_ENCRYPTION_KEY: '' }, /DATA_ENCRYPTION_KEY is required/],
    ['malformed encryption key', { DATA_ENCRYPTION_KEY: 'nothex' }, /64 hex/],
    ['wildcard CORS', { CORS_ORIGINS: '*' }, /must not contain/],
    ['empty CORS', { CORS_ORIGINS: '' }, /CORS_ORIGINS is required/],
    ['mock payments', { PAYMENT_PROVIDER: 'mock' }, /must be "paystack" in production/],
    ['no Paystack key', { PAYSTACK_SECRET_KEY: '' }, /PAYSTACK_SECRET_KEY is required/],
    ['console mail', { MAIL_PROVIDER: 'console' }, /must be "resend" in production/],
    ['no mail key', { RESEND_API_KEY: '' }, /RESEND_API_KEY is required/],
    ['http portal URL', { BUYER_PORTAL_URL: 'http://shop.oja.ng' }, /BUYER_PORTAL_URL must be an https/],
    ['sqlite url', { DATABASE_URL: 'file:./dev.db' }, /DATABASE_URL must be a postgres/],
  ])('refuses to boot in production with %s', (_name, over, message) => {
    expect(() => loadConfig(prod(over))).toThrow(message);
  });

  it('reports every problem at once', () => {
    expect(() => loadConfig(prod({ JWT_SECRET: '', CORS_ORIGINS: '', RESEND_API_KEY: '' }))).toThrow(/JWT_SECRET[\s\S]*CORS_ORIGINS[\s\S]*RESEND_API_KEY/);
  });

  it('is permissive in development but still needs a Postgres URL', () => {
    const c = loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://localhost/oja' });
    expect(c.payment.provider).toBe('mock');
    expect(c.mail.provider).toBe('console');
    expect(c.swaggerEnabled).toBe(true);
    expect(() => loadConfig({ NODE_ENV: 'development' })).toThrow(/DATABASE_URL/);
  });

  it('rejects non-numeric numeric settings', () => {
    expect(() => loadConfig(prod({ PORT: 'abc' }))).toThrow(/PORT must be a number/);
  });
});
