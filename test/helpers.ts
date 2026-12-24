import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { MailService } from '../src/mail/mail.service';
import { EscrowService } from '../src/payments/escrow.service';
import { PaymentProvider } from '../src/payments/provider';
import { SandboxProvider } from '../src/payments/sandbox.provider';
import { PrismaService } from '../src/prisma/prisma.service';
import { setupApp } from '../src/setup';

export const HOUR = 3_600_000;
export const PASSWORD = 'correct horse battery';
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64',
);

export interface Actor {
  id: string;
  email: string;
  token: string;
  refreshToken: string;
}

export class World {
  app!: NestExpressApplication;
  prisma!: PrismaService;
  mail!: MailService;
  escrow!: EscrowService;
  bank!: SandboxProvider;
  private count = 0;

  static async start() {
    const w = new World();
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    w.app = module.createNestApplication<NestExpressApplication>({ rawBody: true });
    setupApp(w.app);
    await w.app.listen(0);
    w.prisma = w.app.get(PrismaService);
    w.mail = w.app.get(MailService);
    w.escrow = w.app.get(EscrowService);
    w.bank = w.app.get(PaymentProvider) as unknown as SandboxProvider;
    const tables = await w.prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await w.prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(',')} CASCADE`);
    return w;
  }

  stop() {
    return this.app.close();
  }

  call(method: 'get' | 'post' | 'patch' | 'delete', path: string, actor?: Actor | null, body?: object) {
    const r = request(this.app.getHttpServer())[method](`/api/v1${path}`);
    if (actor) r.set('Authorization', `Bearer ${actor.token}`);
    return body ? r.send(body) : r;
  }

  code(email: string): string {
    const mail = this.mail.outbox.filter((m) => m.to === email && /^\d{6} is/.test(m.subject)).at(-1);
    if (!mail) throw new Error(`No code was sent to ${email}`);
    return mail.subject.slice(0, 6);
  }

  async signUp(role: 'buyer' | 'worker', verify = true, extra: object = {}): Promise<Actor> {
    const email = `${role}${++this.count}@example.com`;
    const res = await this.call('post', '/auth/register', null, {
      email, password: PASSWORD, name: `${role === 'buyer' ? 'Bola' : 'Wale'} Number${this.count}`, role, ...extra,
    }).expect(201);
    const actor = { id: res.body.user.id, email, token: res.body.accessToken, refreshToken: res.body.refreshToken };
    if (verify) await this.call('post', '/auth/verify-email', actor, { code: this.code(email) }).expect(200);
    return actor;
  }

  async admin(tier: 'super_admin' | 'support_agent' | 'finance' | 'moderator' = 'super_admin'): Promise<Actor> {
    const email = `admin${++this.count}@example.com`;
    const user = await this.prisma.user.create({
      data: {
        email, name: 'Ada Admin', role: 'admin', passwordHash: await bcrypt.hash(PASSWORD, 4),
        emailVerifiedAt: new Date(), referralCode: `ADM${this.count}`, adminProfile: { create: { tier } },
      },
    });
    const res = await this.call('post', '/auth/login', null, { email, password: PASSWORD }).expect(200);
    return { id: user.id, email, token: res.body.accessToken, refreshToken: res.body.refreshToken };
  }

  category(name = `Cleaning ${++this.count}`) {
    return this.prisma.serviceCategory.create({ data: { name } });
  }

  upload(actor: Actor, kind: string, data = PNG) {
    return this.call('post', '/files', actor).field('kind', kind).attach('file', data, 'x.png');
  }

  /** A worker who went through sign-up, ID review and payout setup, with one service. */
  async readyWorker(admin: Actor, { payouts = true, unit = 'fixed', priceCents = 10_000 } = {}) {
    const worker = await this.signUp('worker');
    const category = await this.category();
    const service = await this.call('post', '/worker/services', worker, {
      categoryId: category.id, title: 'Deep clean', priceCents, unit,
    }).expect(201);
    const file = await this.upload(worker, 'verification').expect(201);
    await this.call('post', '/worker/verification', worker, { fileId: file.body.id }).expect(200);
    await this.call('post', `/admin/verifications/${worker.id}`, admin, { approve: true }).expect(200);
    if (payouts) await this.setUpPayouts(worker);
    return { worker, category, serviceId: service.body.id as string };
  }

  async setUpPayouts(worker: Actor) {
    const { body } = await this.call('post', '/worker/payouts/setup', worker).expect(200);
    await this.visit(body.url, 'post');
  }

  /** Follows a sandbox payment page, like a person clicking its button. */
  visit(url: string, method: 'get' | 'post') {
    return request(this.app.getHttpServer())[method](new URL(url).pathname);
  }

  address = { addressLine: '1 Secret Street', city: 'Austin', state: 'tx', zip: '78701' };

  async book(buyer: Actor, serviceId: string, extra: object = {}) {
    const res = await this.call('post', '/bookings', buyer, {
      serviceId, scheduledAt: new Date(Date.now() + 48 * HOUR), ...this.address, ...extra,
    }).expect(201);
    return res.body as { bookingId: string; checkoutUrl: string };
  }

  async bookAndPay(buyer: Actor, serviceId: string, extra: object = {}) {
    const { bookingId, checkoutUrl } = await this.book(buyer, serviceId, extra);
    await this.visit(checkoutUrl, 'post').expect(303);
    return bookingId;
  }

  /** Moves an appointment into the past so the work can be marked done. */
  startNow(id: string) {
    return this.prisma.booking.update({ where: { id }, data: { scheduledAt: new Date(Date.now() - HOUR) } });
  }

  /** Books, pays, accepts and delivers. */
  async delivered(buyer: Actor, worker: Actor, serviceId: string) {
    const id = await this.bookAndPay(buyer, serviceId);
    await this.call('post', `/bookings/${id}/accept`, worker).expect(200);
    await this.startNow(id);
    await this.call('post', `/bookings/${id}/deliver`, worker).expect(200);
    return id;
  }

  row(id: string) {
    return this.prisma.booking.findUniqueOrThrow({
      where: { id }, include: { payout: true, refund: true, payment: true, dispute: true },
    });
  }
}
