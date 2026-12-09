import { createHash } from 'crypto';
import { Global, Module } from '@nestjs/common';

export type PaymentProviderName = 'paystack' | 'mock';
export type MailProviderName = 'resend' | 'console';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  dataEncryptionKey: Buffer;
  corsOrigins: string[];
  trustProxy: number | boolean;
  swaggerEnabled: boolean;
  payment: {
    provider: PaymentProviderName;
    paystackSecretKey: string;
    paystackBaseUrl: string;
    webhookSecret: string; // mock provider only
  };
  mail: {
    provider: MailProviderName;
    resendApiKey: string;
    from: string;
  };
  urls: { buyer: string; worker: string; admin: string };
  booking: {
    minAmount: number;
    maxAmount: number;
    autoReleaseHours: number;
    defaultCommissionRate: number;
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');

const bool = (v: string | undefined, fallback: boolean) =>
  v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

const num = (name: string, v: string | undefined, fallback: number) => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid configuration: ${name} must be a number (got "${v}")`);
  return n;
};

const DEV_ONLY_SECRET = 'dev-only-jwt-secret-do-not-use-in-production-0123456789';

/**
 * Reads and validates the process environment. In production this throws on
 * anything unsafe so a misconfigured deploy fails at boot, not at 2am.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = (env.NODE_ENV as AppConfig['nodeEnv']) || 'development';
  const isProduction = nodeEnv === 'production';
  const problems: string[] = [];

  const databaseUrl = env.DATABASE_URL || '';
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push('DATABASE_URL must be a postgres:// connection string');

  let jwtSecret = env.JWT_SECRET || '';
  if (!jwtSecret) {
    if (isProduction) problems.push('JWT_SECRET is required');
    else jwtSecret = DEV_ONLY_SECRET;
  }
  if (isProduction && jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');

  let dataEncryptionKey: Buffer;
  const rawKey = env.DATA_ENCRYPTION_KEY || '';
  if (rawKey) {
    if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) problems.push('DATA_ENCRYPTION_KEY must be 64 hex characters (32 bytes). Generate: openssl rand -hex 32');
    dataEncryptionKey = Buffer.from(rawKey.padEnd(64, '0').slice(0, 64), 'hex');
  } else {
    if (isProduction) problems.push('DATA_ENCRYPTION_KEY is required (openssl rand -hex 32)');
    // Dev/test only: derive a stable key so local data keeps decrypting.
    dataEncryptionKey = createHash('sha256').update(jwtSecret + ':enc').digest();
  }

  const corsOrigins = (env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (isProduction && corsOrigins.length === 0) problems.push('CORS_ORIGINS is required (comma-separated list of portal origins)');
  if (isProduction && corsOrigins.includes('*')) problems.push('CORS_ORIGINS must not contain "*"');

  const paymentProvider = (env.PAYMENT_PROVIDER || (isProduction ? 'paystack' : 'mock')) as PaymentProviderName;
  if (!['paystack', 'mock'].includes(paymentProvider)) problems.push('PAYMENT_PROVIDER must be "paystack" or "mock"');
  if (isProduction && paymentProvider !== 'paystack') problems.push('PAYMENT_PROVIDER must be "paystack" in production');
  const paystackSecretKey = env.PAYSTACK_SECRET_KEY || '';
  if (paymentProvider === 'paystack' && !paystackSecretKey) problems.push('PAYSTACK_SECRET_KEY is required when PAYMENT_PROVIDER=paystack');
  if (isProduction && paystackSecretKey.startsWith('sk_test_')) {
    // Allowed (staging on NODE_ENV=production is common) but loudly flagged by the caller.
  }

  const mailProvider = (env.MAIL_PROVIDER || (isProduction ? 'resend' : 'console')) as MailProviderName;
  if (!['resend', 'console'].includes(mailProvider)) problems.push('MAIL_PROVIDER must be "resend" or "console"');
  if (isProduction && mailProvider !== 'resend') problems.push('MAIL_PROVIDER must be "resend" in production (password reset must reach users)');
  if (mailProvider === 'resend' && !env.RESEND_API_KEY) problems.push('RESEND_API_KEY is required when MAIL_PROVIDER=resend');

  const urls = {
    buyer: (env.BUYER_PORTAL_URL || 'http://localhost:3000').replace(/\/$/, ''),
    worker: (env.WORKER_PORTAL_URL || 'http://localhost:3002').replace(/\/$/, ''),
    admin: (env.ADMIN_PORTAL_URL || 'http://localhost:3003').replace(/\/$/, ''),
  };
  if (isProduction) {
    for (const [k, v] of Object.entries(urls)) {
      if (!v.startsWith('https://')) problems.push(`${k.toUpperCase()}_PORTAL_URL must be an https:// URL in production`);
    }
  }

  if (problems.length) {
    throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
  }

  const proxy = env.TRUST_PROXY;
  const trustProxy: number | boolean = proxy === undefined || proxy === '' ? (isProduction ? 1 : false) : /^\d+$/.test(proxy) ? Number(proxy) : bool(proxy, false);

  return {
    nodeEnv,
    isProduction,
    port: num('PORT', env.PORT, 3001),
    databaseUrl,
    jwtSecret,
    accessTtlSeconds: num('JWT_ACCESS_TTL_SECONDS', env.JWT_ACCESS_TTL_SECONDS, 15 * 60),
    refreshTtlDays: num('REFRESH_TTL_DAYS', env.REFRESH_TTL_DAYS, 30),
    dataEncryptionKey,
    corsOrigins,
    trustProxy,
    swaggerEnabled: bool(env.SWAGGER_ENABLED, !isProduction),
    payment: {
      provider: paymentProvider,
      paystackSecretKey,
      paystackBaseUrl: env.PAYSTACK_BASE_URL || 'https://api.paystack.co',
      webhookSecret: env.MOCK_WEBHOOK_SECRET || 'mock-webhook-secret',
    },
    mail: {
      provider: mailProvider,
      resendApiKey: env.RESEND_API_KEY || '',
      from: env.MAIL_FROM || 'Oja <no-reply@oja.local>',
    },
    urls,
    booking: {
      minAmount: num('MIN_BOOKING_AMOUNT', env.MIN_BOOKING_AMOUNT, 500),
      maxAmount: num('MAX_BOOKING_AMOUNT', env.MAX_BOOKING_AMOUNT, 5_000_000),
      autoReleaseHours: num('AUTO_RELEASE_HOURS', env.AUTO_RELEASE_HOURS, 72),
      defaultCommissionRate: num('DEFAULT_COMMISSION_RATE', env.DEFAULT_COMMISSION_RATE, 0.1),
    },
  };
}

@Global()
@Module({
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
