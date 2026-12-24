import { existsSync } from 'fs';
import { join } from 'path';

// Load .env for local development; real deployments set variables on the host.
const envFile = join(process.cwd(), '.env');
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const env = process.env;
const isProduction = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';
const problems: string[] = [];

function required(name: string): string {
  const value = env[name]?.trim();
  if (!value) problems.push(`${name} is not set`);
  return value ?? '';
}

function url(name: string, fallback: string): string {
  const value = env[name]?.trim() || (isProduction ? '' : fallback);
  if (!value) problems.push(`${name} is not set`);
  return value.replace(/\/+$/, '');
}

function positive(name: string, fallback: number): number {
  const value = env[name] ? Number(env[name]) : fallback;
  if (!Number.isFinite(value) || value < 0) problems.push(`${name} must be a positive number`);
  return value;
}

const jwtSecret = required('JWT_SECRET');
if (jwtSecret && jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
required('DATABASE_URL');

const paymentsProvider = env.PAYMENTS_PROVIDER?.trim() || 'stripe';
if (!['stripe', 'sandbox'].includes(paymentsProvider)) {
  problems.push('PAYMENTS_PROVIDER must be "stripe" or "sandbox"');
}
if (isProduction && paymentsProvider === 'sandbox') {
  problems.push('PAYMENTS_PROVIDER=sandbox moves no real money and is not allowed in production');
}
if (paymentsProvider === 'stripe') {
  required('STRIPE_SECRET_KEY');
  required('STRIPE_WEBHOOK_SECRET');
}
if (isProduction) required('SMTP_URL');

export const config = {
  isProduction,
  isTest,
  port: positive('PORT', 3001),
  jwtSecret,
  trustProxy: positive('TRUST_PROXY', isProduction ? 1 : 0),
  apiUrl: url('API_URL', 'http://localhost:3001'),
  marketplaceUrl: url('MARKETPLACE_URL', 'http://localhost:3000'),
  workerUrl: url('WORKER_URL', 'http://localhost:3002'),
  adminUrl: url('ADMIN_URL', 'http://localhost:3003'),
  landingUrl: url('LANDING_URL', 'http://localhost:3004'),
  paymentsProvider: paymentsProvider as 'stripe' | 'sandbox',
  stripeSecretKey: env.STRIPE_SECRET_KEY?.trim() ?? '',
  stripeWebhookSecrets: (env.STRIPE_WEBHOOK_SECRET ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  smtpUrl: env.SMTP_URL?.trim() ?? '',
  mailFrom: env.MAIL_FROM?.trim() || 'Oja <no-reply@localhost>',
  supportEmail: env.SUPPORT_EMAIL?.trim() ?? '',
  autoReleaseHours: positive('AUTO_RELEASE_HOURS', 72),
};

export const allowedOrigins = [
  config.marketplaceUrl,
  config.workerUrl,
  config.adminUrl,
  config.landingUrl,
];

/** Stops the server from starting half-configured. */
export function assertConfig() {
  if (problems.length) {
    throw new Error(`Configuration problems:\n  - ${problems.join('\n  - ')}`);
  }
}
