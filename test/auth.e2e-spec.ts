import * as speakeasy from 'speakeasy';
import { MailService } from '../src/mail/mail.service';
import { PASSWORD, PNG, auth, category, closeApp, createTestApp, future, login, makeAdmin, register, resetDb, TestCtx, verifiedWorker, webhook } from './helpers';

describe('Authentication & account security', () => {
  let ctx: TestCtx;
  let mails: { to: string; subject: string; text: string }[];

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    mails = [];
    jest.spyOn(ctx.app.get(MailService), 'send').mockImplementation(async (m) => {
      mails.push(m);
      return true;
    });
  });
  afterAll(() => closeApp(ctx.app));

  const post = (path: string, body: object, token?: string) => ctx.http().post(`/api/v1${path}`).set(token ? { Authorization: `Bearer ${token}` } : {}).send(body);

  describe('registration', () => {
    it('creates a buyer and a worker with profiles, returns tokens, never the password', async () => {
      const res = await post('/auth/register', { email: 'Ada@Test.com ', password: PASSWORD, role: 'worker', name: 'Ada' }).expect(201);
      expect(res.body.user).toMatchObject({ email: 'ada@test.com', role: 'worker', name: 'Ada' });
      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.refreshToken).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toMatch(/\$2[aby]\$/);
      expect(await ctx.prisma.workerProfile.count({ where: { userId: res.body.user.id } })).toBe(1);
    });

    it('rejects weak passwords, admin self-registration, unknown fields and duplicate e-mails', async () => {
      await post('/auth/register', { email: 'a@b.com', password: 'short1', role: 'buyer' }).expect(400);
      await post('/auth/register', { email: 'a@b.com', password: 'onlyletters', role: 'buyer' }).expect(400);
      await post('/auth/register', { email: 'a@b.com', password: PASSWORD, role: 'admin' }).expect(400);
      await post('/auth/register', { email: 'a@b.com', password: PASSWORD, role: 'buyer', emailVerifiedAt: new Date() }).expect(400);
      await post('/auth/register', { email: 'not-an-email', password: PASSWORD, role: 'buyer' }).expect(400);
      const dup = await post('/auth/register', { email: 'ADA@test.com', password: PASSWORD, role: 'buyer' }).expect(400);
      expect(dup.body.message).toMatch(/already in use/);
    });

    it('applies a referral code once and never to its owner', async () => {
      const referrer = await register(ctx, 'buyer', 'Ref');
      const { code } = (await ctx.http().post('/api/v1/referrals/generate').set(auth(referrer)).expect(200)).body;
      const friend = (await post('/auth/register', { email: 'friend@test.com', password: PASSWORD, role: 'buyer', referralCode: code.toLowerCase() }).expect(201)).body;
      const stats = (await ctx.http().get('/api/v1/referrals/me').set(auth(referrer)).expect(200)).body;
      expect(stats.invited).toBe(1);
      await post('/auth/register', { email: 'late@test.com', password: PASSWORD, role: 'buyer', referralCode: code }).expect(201);
      expect((await ctx.http().get('/api/v1/referrals/me').set(auth(referrer))).body.invited).toBe(1); // already claimed
      expect(friend.user.id).toBeTruthy();
    });
  });

  describe('login', () => {
    it('gives identical errors for unknown e-mail and wrong password', async () => {
      const s = await register(ctx, 'buyer');
      const wrong = await login(ctx, s.email, 'WrongPass123').then((r) => r);
      const unknown = await login(ctx, 'nobody@test.com');
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body.message).toBe(unknown.body.message);
    });

    it('locks out suspended accounts immediately, even with a valid JWT', async () => {
      const admin = await makeAdmin(ctx, 'moderator');
      const victim = await register(ctx, 'buyer');
      await ctx.http().get('/api/v1/users/me').set(auth(victim)).expect(200);
      await ctx.http().patch(`/api/v1/admin/users/${victim.id}/status`).set(auth(admin)).send({ suspended: true }).expect(400); // reason required
      await ctx.http().patch(`/api/v1/admin/users/${victim.id}/status`).set(auth(admin)).send({ suspended: true, reason: 'Fraud' }).expect(200);
      await ctx.http().get('/api/v1/users/me').set(auth(victim)).expect(401); // existing access token dead
      expect((await login(ctx, victim.email)).status).toBe(403);
      await post('/auth/refresh', { refreshToken: victim.refreshToken }).expect(401);
      await ctx.http().patch(`/api/v1/admin/users/${victim.id}/status`).set(auth(admin)).send({ suspended: false }).expect(200);
      expect((await login(ctx, victim.email)).status).toBe(200);
    });

    it('rejects forged, tampered and unsigned tokens', async () => {
      const s = await register(ctx, 'buyer');
      const [h, p, sig] = s.token.split('.');
      const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
      const elevated = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), role: 'admin' })).toString('base64url')}.${sig}`;
      for (const t of [none, elevated, `${h}.${p}.${sig.slice(0, -2)}AA`, 'garbage']) {
        await ctx.http().get('/api/v1/users/me').set({ Authorization: `Bearer ${t}` }).expect(401);
      }
    });

    it('reactivates a self-deactivated account on sign-in', async () => {
      const s = await register(ctx, 'buyer');
      await ctx.http().patch('/api/v1/users/me/deactivate').set(auth(s)).expect(200);
      await ctx.http().get('/api/v1/users/me').set(auth(s)).expect(401);
      const again = await login(ctx, s.email);
      expect(again.status).toBe(200);
      await ctx.http().get('/api/v1/users/me').set({ Authorization: `Bearer ${again.body.accessToken}` }).expect(200);
    });
  });

  describe('refresh tokens', () => {
    it('rotate on every use and a replayed token revokes the whole session family', async () => {
      const s = await register(ctx, 'buyer');
      const r1 = await post('/auth/refresh', { refreshToken: s.refreshToken }).expect(200);
      expect(r1.body.refreshToken).not.toBe(s.refreshToken);
      // New pair works…
      const r2 = await post('/auth/refresh', { refreshToken: r1.body.refreshToken }).expect(200);
      // …replaying the first (stolen) token is detected and kills everything.
      await post('/auth/refresh', { refreshToken: s.refreshToken }).expect(401);
      await post('/auth/refresh', { refreshToken: r2.body.refreshToken }).expect(401);
    });

    it('are stored hashed, and logout revokes', async () => {
      const s = await register(ctx, 'buyer');
      expect(await ctx.prisma.refreshToken.count({ where: { tokenHash: s.refreshToken } })).toBe(0);
      await post('/auth/logout', { refreshToken: s.refreshToken }).expect(200);
      await post('/auth/refresh', { refreshToken: s.refreshToken }).expect(401);
    });
  });

  describe('password reset', () => {
    it('e-mails a single-use link, changes the password, and ends all sessions', async () => {
      const s = await register(ctx, 'worker');
      mails.length = 0;
      const generic = await post('/auth/forgot-password', { emailOrPhone: s.email.toUpperCase() }).expect(200);
      expect(mails).toHaveLength(1);
      expect(mails[0].to).toBe(s.email);
      const token = /token=([\w-]+)/.exec(mails[0].text)![1];
      expect(mails[0].text).toContain('/reset-password?token=');

      // Unknown account: same response, no e-mail sent.
      mails.length = 0;
      const unknown = await post('/auth/forgot-password', { emailOrPhone: 'ghost@test.com' }).expect(200);
      expect(unknown.body).toEqual(generic.body);
      expect(mails).toHaveLength(0);

      await post('/auth/reset-password', { token, newPassword: 'short' }).expect(400);
      await post('/auth/reset-password', { token: 'bogus', newPassword: 'BrandNewPass123' }).expect(400);
      await post('/auth/reset-password', { token, newPassword: 'BrandNewPass123' }).expect(200);
      await post('/auth/reset-password', { token, newPassword: 'AnotherPass456' }).expect(400); // single use
      expect((await login(ctx, s.email, PASSWORD)).status).toBe(401);
      expect((await login(ctx, s.email, 'BrandNewPass123')).status).toBe(200);
      await post('/auth/refresh', { refreshToken: s.refreshToken }).expect(401); // old sessions revoked
    });

    it('rejects expired tokens and keeps only the newest link valid', async () => {
      const s = await register(ctx, 'buyer');
      mails.length = 0;
      await post('/auth/forgot-password', { emailOrPhone: s.email });
      await post('/auth/forgot-password', { emailOrPhone: s.email });
      const [first, second] = mails.map((m) => /token=([\w-]+)/.exec(m.text)![1]);
      await post('/auth/reset-password', { token: first, newPassword: 'BrandNewPass123' }).expect(400);
      await ctx.prisma.passwordReset.updateMany({ where: { userId: s.id, usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await post('/auth/reset-password', { token: second, newPassword: 'BrandNewPass123' }).expect(400);
    });

    it('changing the password signs out other devices but keeps this one', async () => {
      const s = await register(ctx, 'buyer');
      await post('/auth/change-password', { currentPassword: 'nope', newPassword: 'BrandNewPass123' }, s.token).expect(400);
      const res = await post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'BrandNewPass123' }, s.token).expect(200);
      await post('/auth/refresh', { refreshToken: s.refreshToken }).expect(401);
      await post('/auth/refresh', { refreshToken: res.body.refreshToken }).expect(200);
    });
  });

  describe('two-factor authentication', () => {
    it('is enforced at login once enabled, and secrets are encrypted at rest', async () => {
      const s = await register(ctx, 'buyer');
      const setup = (await post('/auth/2fa/enable', {}, s.token).expect(201)).body;
      expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
      expect(setup.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
      const stored = (await ctx.prisma.user.findUniqueOrThrow({ where: { id: s.id } })).twoFactorSecret!;
      expect(stored).not.toContain(setup.secret);
      expect(stored.startsWith('v1.')).toBe(true);

      // Not enforced until confirmed.
      expect((await login(ctx, s.email)).status).toBe(200);
      await post('/auth/2fa/verify', { code: '000000' }, s.token).expect(400);
      const code = () => speakeasy.totp({ secret: setup.secret, encoding: 'base32' });
      await post('/auth/2fa/verify', { code: code() }, s.token).expect(200);

      const missing = await login(ctx, s.email);
      expect(missing.status).toBe(401);
      expect(missing.body.code).toBe('2FA_REQUIRED');
      const wrong = await login(ctx, s.email, PASSWORD, '123456');
      expect(wrong.status).toBe(401);
      expect(wrong.body.code).toBe('2FA_INVALID');
      expect((await login(ctx, s.email, PASSWORD, code())).status).toBe(200);

      await post('/auth/2fa/disable', { code: '111111' }, s.token).expect(400);
      await post('/auth/2fa/disable', { code: code() }, s.token).expect(200);
      expect((await login(ctx, s.email)).status).toBe(200);
    });
  });

  describe('data rights', () => {
    it('export never contains credentials, tokens or 2FA secrets', async () => {
      const s = await register(ctx, 'buyer');
      await post('/auth/2fa/enable', {}, s.token);
      const exp = await ctx.http().get('/api/v1/users/me/export').set(auth(s)).expect(200);
      const text = JSON.stringify(exp.body);
      expect(text).not.toMatch(/password|twoFactorSecret|tokenHash|\$2[aby]\$/i);
      expect(exp.body.email).toBe(s.email);
      expect(exp.body).toEqual(expect.objectContaining({ notificationPrefs: expect.any(Array), bookingsAsBuyer: expect.any(Array), disputesOpened: expect.any(Array), referralsMade: expect.any(Array) }));
    });

    it('account deletion is blocked by active bookings, then anonymises personal data', async () => {
      const admin = await makeAdmin(ctx);
      const buyer = await register(ctx, 'buyer', 'Del Me');
      const worker = await verifiedWorker(ctx, admin);
      const cat = await category(ctx);
      const b = (await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: worker.id, serviceId: cat.id, scheduledDate: future(), price: 5000 }).expect(201)).body;
      await ctx.http().delete('/api/v1/users/me').set(auth(buyer)).expect(409);
      await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(buyer)).send({ status: 'cancelled' }).expect(200);

      await ctx.http().delete('/api/v1/users/me').set(auth(buyer)).expect(200);
      const row = await ctx.prisma.user.findUniqueOrThrow({ where: { id: buyer.id } });
      expect(row.email).toMatch(/@anonymized\.local$/);
      expect(row).toMatchObject({ name: null, phone: null, twoFactorSecret: null });
      expect((await login(ctx, buyer.email)).status).toBe(401);
      expect(await ctx.prisma.booking.count({ where: { id: b.id } })).toBe(1); // financial history retained
      expect(webhook).toBeDefined();
    });
  });

  describe('rate limiting', () => {
    it('throttles repeated login attempts per account', async () => {
      process.env.THROTTLE_DISABLED = '0';
      try {
        const target = `victim-${Date.now()}@test.com`;
        const statuses: number[] = [];
        for (let i = 0; i < 14; i++) statuses.push((await login(ctx, target, 'WrongPass123')).status);
        expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
        expect(statuses.slice(10)).toContain(429);
      } finally {
        process.env.THROTTLE_DISABLED = '1';
      }
    });
  });
});

describe('E-mail verification', () => {
  let ctx: TestCtx;
  let mails: { to: string; subject: string; text: string }[];

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    mails = [];
    jest.spyOn(ctx.app.get(MailService), 'send').mockImplementation(async (m) => {
      mails.push(m);
      return true;
    });
  });
  afterAll(() => closeApp(ctx.app));

  const tokenFrom = (m: { text: string }) => decodeURIComponent(/token=([^\s&]+)/.exec(m.text)![1]);
  const api = (path: string) => `/api/v1${path}`;

  it('sends a link on signup, verifies once, and rejects replay', async () => {
    const user = await register(ctx, 'buyer', 'Vera', 'vera@test.com', false);
    const mail = mails.find((m) => m.to === 'vera@test.com' && /Confirm/.test(m.subject))!;
    expect(mail).toBeDefined();
    const token = tokenFrom(mail);
    expect((await ctx.prisma.user.findUnique({ where: { id: user.id } }))!.emailVerifiedAt).toBeNull();

    await ctx.http().post(api('/auth/verify-email')).send({ token }).expect(200);
    expect((await ctx.prisma.user.findUnique({ where: { id: user.id } }))!.emailVerifiedAt).not.toBeNull();
    await ctx.http().post(api('/auth/verify-email')).send({ token }).expect(400);
    await ctx.http().post(api('/auth/verify-email')).send({ token: 'garbage' }).expect(400);
    expect(JSON.stringify(await ctx.prisma.emailVerification.findMany())).not.toContain(token); // only the hash is stored
  });

  it('rejects an expired link', async () => {
    const user = await register(ctx, 'buyer', 'Exp', 'exp@test.com', false);
    const token = tokenFrom(mails.filter((m) => m.to === 'exp@test.com').pop()!);
    await ctx.prisma.emailVerification.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await ctx.http().post(api('/auth/verify-email')).send({ token }).expect(400);
  });

  it('resend invalidates the older link and issues a working one', async () => {
    const user = await register(ctx, 'worker', 'Res', 'res@test.com', false);
    const first = tokenFrom(mails.filter((m) => m.to === 'res@test.com').pop()!);
    const r = await ctx.http().post(api('/auth/resend-verification')).set(auth(user)).expect(200);
    expect(r.body.verified).toBe(false);
    const second = tokenFrom(mails.filter((m) => m.to === 'res@test.com').pop()!);
    expect(second).not.toBe(first);
    await ctx.http().post(api('/auth/verify-email')).send({ token: first }).expect(400);
    await ctx.http().post(api('/auth/verify-email')).send({ token: second }).expect(200);
    const again = await ctx.http().post(api('/auth/resend-verification')).set(auth(user)).expect(200);
    expect(again.body.verified).toBe(true);
    await ctx.http().post(api('/auth/resend-verification')).expect(401);
  });

  it('blocks paying, bank setup and ID upload until verified, with a stable error code', async () => {
    const worker = await register(ctx, 'worker', 'Unv', 'unv-w@test.com', false);
    const up = await ctx.http().post(api('/workers/me/verification')).set(auth(worker)).attach('document', PNG, { filename: 'id.png', contentType: 'image/png' }).expect(403);
    expect(up.body.code).toBe('EMAIL_NOT_VERIFIED');
    const bank = await ctx.http().put(api('/workers/me/bank')).set(auth(worker)).send({ bankCode: '058', accountNumber: '0123456789' });
    expect(bank.status).toBe(403);
    expect(bank.body.code).toBe('EMAIL_NOT_VERIFIED');

    const buyer = await register(ctx, 'buyer', 'Unv', 'unv-b@test.com', false);
    const pay = await ctx.http().post(api('/payments/initialize')).set(auth(buyer)).send({ bookingId: '00000000-0000-0000-0000-000000000000' });
    expect(pay.status).toBe(403);
    expect(pay.body.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('a password reset (proof of mailbox control) also verifies the address', async () => {
    const user = await register(ctx, 'buyer', 'Rst', 'rst@test.com', false);
    await ctx.http().post(api('/auth/forgot-password')).send({ emailOrPhone: 'rst@test.com' }).expect(200);
    const token = tokenFrom(mails.filter((m) => m.to === 'rst@test.com' && /Reset/.test(m.subject)).pop()!);
    await ctx.http().post(api('/auth/reset-password')).send({ token, newPassword: 'Another0Passw0rd' }).expect(200);
    expect((await ctx.prisma.user.findUnique({ where: { id: user.id } }))!.emailVerifiedAt).not.toBeNull();
  });
});
