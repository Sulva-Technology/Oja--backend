import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createHmac, randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadConfig } from '../src/config/config';
import { PrismaService } from '../src/prisma/prisma.service';
import { PAYMENT_PROVIDER } from '../src/payments/providers/payment-provider';
import { MockProvider } from '../src/payments/providers/mock.provider';

export const PASSWORD = 'Passw0rdPassw0rd';
// 1x1 PNG
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export interface TestCtx {
  app: NestExpressApplication;
  prisma: PrismaService;
  provider: MockProvider;
  http: () => ReturnType<typeof request>;
  webhookSecret: string;
}

export async function createTestApp(): Promise<TestCtx> {
  const config = loadConfig();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: ['error'] });
  configureApp(app, config);
  await app.init();
  return {
    app,
    prisma: app.get(PrismaService),
    provider: app.get<MockProvider>(PAYMENT_PROVIDER),
    http: () => request(app.getHttpServer()),
    webhookSecret: config.payment.webhookSecret,
  };
}

export async function resetDb(prisma: PrismaService) {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

export interface Session {
  id: string;
  email: string;
  token: string;
  refreshToken: string;
}

export const auth = (s: { token: string }) => ({ Authorization: `Bearer ${s.token}` });

export async function register(ctx: TestCtx, role: 'buyer' | 'worker', name: string = role, email = `${role}-${randomUUID().slice(0, 8)}@test.com`, verified = true): Promise<Session> {
  const res = await ctx.http().post('/api/v1/auth/register').send({ email, password: PASSWORD, role, name }).expect(201);
  // Most tests are not about e-mail verification; flag it directly. Pass verified=false to exercise the real flow.
  if (verified) await ctx.prisma.user.update({ where: { id: res.body.user.id }, data: { emailVerifiedAt: new Date() } });
  return { id: res.body.user.id, email, token: res.body.accessToken, refreshToken: res.body.refreshToken };
}

export async function login(ctx: TestCtx, email: string, password = PASSWORD, code?: string) {
  return ctx.http().post('/api/v1/auth/login').send({ email, password, code });
}

export async function makeAdmin(ctx: TestCtx, tier: 'super_admin' | 'finance' | 'moderator' | 'support_agent' = 'super_admin'): Promise<Session> {
  const email = `admin-${tier}-${randomUUID().slice(0, 8)}@test.com`;
  await ctx.prisma.user.create({ data: { email, name: `Admin ${tier}`, password: await bcrypt.hash(PASSWORD, 4), role: 'admin', emailVerifiedAt: new Date(), adminProfile: { create: { permissionTier: tier } } } });
  const res = await login(ctx, email).then((r) => r);
  return { id: res.body.user.id, email, token: res.body.accessToken, refreshToken: res.body.refreshToken };
}

/** Uploads a document and has a moderator approve it, so the worker is publicly bookable. */
export async function verifiedWorker(ctx: TestCtx, admin: Session, opts: { pricing?: number; name?: string } = {}): Promise<Session> {
  const worker = await register(ctx, 'worker', opts.name ?? 'Test Worker');
  await ctx.http().post('/api/v1/workers/me/verification').set(auth(worker)).attach('document', PNG, { filename: 'id.png', contentType: 'image/png' }).expect(201);
  await ctx.http().patch(`/api/v1/admin/verifications/${worker.id}`).set(auth(admin)).send({ status: 'approved' }).expect(200);
  if (opts.pricing) await ctx.http().patch('/api/v1/users/me').set(auth(worker)).send({ pricing: opts.pricing }).expect(200);
  return worker;
}

export async function category(ctx: TestCtx, name = 'Plumbing') {
  return ctx.prisma.serviceCategory.upsert({ where: { name }, create: { name }, update: {} });
}

export const sign = (secret: string, body: string) => createHmac('sha512', secret).update(body).digest('hex');

/** Posts a correctly-signed gateway webhook. */
export function webhook(ctx: TestCtx, event: string, data: Record<string, unknown>, signature?: string) {
  const body = JSON.stringify({ event, data });
  return ctx.http().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', signature ?? sign(ctx.webhookSecret, body)).send(body);
}

export async function closeApp(app: INestApplication) {
  await app.close();
}

export const future = (days = 3) => new Date(Date.now() + days * 86_400_000).toISOString();
