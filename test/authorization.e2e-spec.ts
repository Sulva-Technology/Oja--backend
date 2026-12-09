import { auth, category, closeApp, createTestApp, future, makeAdmin, PNG, register, resetDb, Session, TestCtx, verifiedWorker } from './helpers';

describe('Authorization boundaries', () => {
  let ctx: TestCtx;
  let admin: Session;
  let buyer: Session;
  let stranger: Session;
  let worker: Session;
  let otherWorker: Session;
  let bookingId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    admin = await makeAdmin(ctx, 'super_admin');
    buyer = await register(ctx, 'buyer', 'Owner');
    stranger = await register(ctx, 'buyer', 'Stranger');
    worker = await verifiedWorker(ctx, admin);
    otherWorker = await verifiedWorker(ctx, admin);
    const cat = await category(ctx);
    bookingId = (await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: worker.id, serviceId: cat.id, scheduledDate: future(), price: 9000 }).expect(201)).body.id;
  });
  afterAll(() => closeApp(ctx.app));

  const get = (p: string, s?: Session) => ctx.http().get(`/api/v1${p}`).set(s ? auth(s) : {});

  it('requires authentication on every protected route', async () => {
    const protectedRoutes: [string, string][] = [
      ['get', '/users/me'], ['get', '/bookings/buyer'], ['get', '/bookings/worker'], [`get`, `/bookings/${bookingId}`],
      ['post', '/bookings'], ['post', '/jobs'], ['get', '/jobs'], ['get', '/jobs/my'], ['post', '/payments/initialize'],
      ['post', '/payments/release'], ['post', '/payments/refund'], ['get', '/workers/me/earnings'], ['put', '/workers/me/bank'],
      ['get', '/chat/conversations'], ['post', '/chat/messages'], ['get', '/admin/overview'], ['get', '/admin/users'],
      ['get', '/admin/transactions'], ['get', '/referrals/me'], ['post', '/auth/2fa/enable'], ['delete', '/users/me'],
    ];
    for (const [method, path] of protectedRoutes) {
      const res = await (ctx.http() as any)[method](`/api/v1${path}`).send({});
      expect([path, res.status]).toEqual([path, 401]);
    }
  });

  it('keeps public routes public and read-only data safe', async () => {
    await get('/health').expect(200);
    await get('/health/ready').expect(200);
    await get('/categories').expect(200);
    await get('/workers').expect(200);
    await get('/banks').expect(200);
  });

  it('enforces role separation', async () => {
    await ctx.http().post('/api/v1/bookings').set(auth(worker)).send({}).expect(403);
    await get('/bookings/worker', buyer).expect(403);
    await get('/bookings/buyer', worker).expect(403);
    await ctx.http().post('/api/v1/jobs').set(auth(worker)).send({}).expect(403);
    await get('/jobs', buyer).expect(403);
    await get('/workers/me/earnings', buyer).expect(403);
    await ctx.http().post('/api/v1/payments/initialize').set(auth(worker)).send({ bookingId }).expect(403);
    await ctx.http().put('/api/v1/workers/me/bank').set(auth(buyer)).send({ accountNumber: '0123456789', bankCode: '058' }).expect(403);
    for (const s of [buyer, worker]) {
      for (const p of ['/admin/overview', '/admin/users', '/admin/transactions', '/admin/disputes', '/admin/audit-log']) await get(p, s).expect(403);
    }
    await ctx.http().post('/api/v1/payments/refund').set(auth(buyer)).send({ bookingId, reason: 'free money' }).expect(403);
  });

  it("hides other people's bookings behind 404 (no IDOR)", async () => {
    await get(`/bookings/${bookingId}`, buyer).expect(200);
    await get(`/bookings/${bookingId}`, worker).expect(200);
    await get(`/bookings/${bookingId}`, admin).expect(200);
    await get(`/bookings/${bookingId}`, stranger).expect(404);
    await get(`/bookings/${bookingId}`, otherWorker).expect(404);
    await ctx.http().patch(`/api/v1/bookings/${bookingId}/status`).set(auth(stranger)).send({ status: 'cancelled' }).expect(404);
    await ctx.http().patch(`/api/v1/bookings/${bookingId}/status`).set(auth(otherWorker)).send({ status: 'accepted' }).expect(404);
    await ctx.http().post(`/api/v1/bookings/${bookingId}/dispute`).set(auth(stranger)).send({ reason: 'not even my booking' }).expect(404);
    await ctx.http().post('/api/v1/payments/initialize').set(auth(stranger)).send({ bookingId }).expect(404);
    await ctx.http().post('/api/v1/payments/release').set(auth(stranger)).send({ bookingId }).expect(404);
    expect((await get('/bookings/buyer', stranger).expect(200)).body).toEqual([]);
    await get('/bookings/not-a-uuid', buyer).expect(400);
    // Admins can't move bookings around outside the dispute process.
    await ctx.http().patch(`/api/v1/bookings/${bookingId}/status`).set(auth(admin)).send({ status: 'completed' }).expect(403);
  });

  it('never leaks credentials or counterpart contact details', async () => {
    await ctx.http().patch(`/api/v1/bookings/${bookingId}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    const lists = [await get('/bookings/buyer', buyer), await get('/bookings/worker', worker), await get(`/bookings/${bookingId}`, buyer), await get('/workers', stranger), await get(`/workers/${worker.id}`)];
    for (const res of lists) {
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/password|twoFactor|\$2[aby]\$|tokenHash|resetToken/i);
    }
    const asBuyer = JSON.stringify((await get('/bookings/buyer', buyer)).body);
    expect(asBuyer).not.toContain(worker.email);
    const asWorker = JSON.stringify((await get('/bookings/worker', worker)).body);
    expect(asWorker).not.toContain(buyer.email);

    const adminUsers = JSON.stringify((await get('/admin/users', admin).expect(200)).body);
    expect(adminUsers).not.toMatch(/password|twoFactorSecret|\$2[aby]\$/i);
  });

  it('prevents mass-assignment of privileged fields', async () => {
    await ctx.http().patch('/api/v1/users/me').set(auth(buyer)).send({ role: 'admin' }).expect(400);
    await ctx.http().patch('/api/v1/users/me').set(auth(worker)).send({ verificationStatus: 'approved' }).expect(400);
    await ctx.http().patch('/api/v1/users/me').set(auth(worker)).send({ ratingAvg: 5 }).expect(400);
    await ctx.http().patch('/api/v1/users/me').set(auth(buyer)).send({ skills: 'plumber' }).expect(400);
    expect((await ctx.prisma.user.findUniqueOrThrow({ where: { id: buyer.id } })).role).toBe('buyer');
  });

  describe('admin tiers', () => {
    it('limit who can do what', async () => {
      const moderator = await makeAdmin(ctx, 'moderator');
      const finance = await makeAdmin(ctx, 'finance');
      const support = await makeAdmin(ctx, 'support_agent');
      await ctx.http().patch(`/api/v1/admin/users/${stranger.id}/role`).set(auth(moderator)).send({ role: 'admin', tier: 'super_admin' }).expect(403);
      await ctx.http().post('/api/v1/admin/admins').set(auth(finance)).send({ email: 'x@y.com', name: 'X', password: 'Passw0rdPassw0rd', tier: 'super_admin' }).expect(403);
      await get('/admin/audit-log', moderator).expect(403);
      await get('/admin/transactions', moderator).expect(403);
      await get('/admin/transactions', finance).expect(200);
      await ctx.http().post('/api/v1/admin/categories').set(auth(support)).send({ name: 'Nope' }).expect(403);
      await ctx.http().post('/api/v1/admin/categories').set(auth(moderator)).send({ name: 'Roofing' }).expect(201);
      await ctx.http().patch(`/api/v1/admin/users/${stranger.id}/status`).set(auth(finance)).send({ suspended: true, reason: 'x' }).expect(403);
      await ctx.http().patch(`/api/v1/admin/users/${stranger.id}/status`).set(auth(support)).send({ suspended: true, reason: 'abuse' }).expect(200);
    });

    it("stop admins demoting/suspending themselves and non-supers touching other admins", async () => {
      const moderator = await makeAdmin(ctx, 'moderator');
      await ctx.http().patch(`/api/v1/admin/users/${admin.id}/status`).set(auth(admin)).send({ suspended: true, reason: 'oops' }).expect(403);
      await ctx.http().patch(`/api/v1/admin/users/${admin.id}/role`).set(auth(admin)).send({ role: 'buyer' }).expect(403);
      await ctx.http().patch(`/api/v1/admin/users/${admin.id}/status`).set(auth(moderator)).send({ suspended: true, reason: 'coup' }).expect(403);
    });

    it('super admin role changes take effect and force re-login', async () => {
      const promoted = await register(ctx, 'buyer');
      await ctx.http().patch(`/api/v1/admin/users/${promoted.id}/role`).set(auth(admin)).send({ role: 'admin' }).expect(400); // tier required
      await ctx.http().patch(`/api/v1/admin/users/${promoted.id}/role`).set(auth(admin)).send({ role: 'admin', tier: 'moderator' }).expect(200);
      await ctx.http().post('/api/v1/auth/refresh').send({ refreshToken: promoted.refreshToken }).expect(401);
      expect(await ctx.prisma.auditLog.count({ where: { action: 'user.role', targetId: promoted.id } })).toBe(1);
    });
  });

  describe('uploads', () => {
    it('accepts only real images/PDFs and keeps documents admin-only', async () => {
      const w = await register(ctx, 'worker');
      const up = (buf: Buffer, name = 'doc.png', type = 'image/png') => ctx.http().post('/api/v1/workers/me/verification').set(auth(w)).attach('document', buf, { filename: name, contentType: type });
      await up(Buffer.from('<script>alert(1)</script>'), 'id.png', 'image/png').expect(400); // lying content-type
      await up(Buffer.alloc(3.5 * 1024 * 1024, 1), 'big.png').expect(413);
      await ctx.http().post('/api/v1/workers/me/verification').set(auth(w)).expect(400);
      await up(PNG).expect(201);
      await ctx.http().post('/api/v1/workers/me/verification').set(auth(buyer)).attach('document', PNG, 'id.png').expect(403);

      await get(`/admin/verifications/${w.id}/document`, buyer).expect(403);
      await get(`/admin/verifications/${w.id}/document`, w).expect(403);
      await get(`/admin/verifications/${w.id}/document`).expect(401);
      const doc = await get(`/admin/verifications/${w.id}/document`, admin).expect(200);
      expect(doc.headers['content-type']).toBe('image/png');
      expect(doc.headers['x-content-type-options']).toBe('nosniff');
      expect(doc.headers['cache-control']).toMatch(/no-store/);
    });
  });

  describe('transport hardening', () => {
    it('sends security headers and hides the framework', async () => {
      const res = await get('/health').expect(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toBeDefined();
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-request-id']).toMatch(/[\w-]{8,}/);
    });

    it('only allows configured CORS origins', async () => {
      const ok = await ctx.http().options('/api/v1/auth/login').set('Origin', 'https://app.example.com').set('Access-Control-Request-Method', 'POST');
      expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.com');
      const evil = await ctx.http().options('/api/v1/auth/login').set('Origin', 'https://evil.example.net').set('Access-Control-Request-Method', 'POST');
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
      const sneaky = await ctx.http().options('/api/v1/auth/login').set('Origin', 'https://app.example.com.evil.net').set('Access-Control-Request-Method', 'POST');
      expect(sneaky.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('returns a clean error shape with no internals', async () => {
      const res = await ctx.http().post('/api/v1/auth/login').send({ email: 'x' }).expect(400);
      expect(res.body).toMatchObject({ statusCode: 400, requestId: expect.any(String) });
      expect(JSON.stringify(res.body)).not.toMatch(/prisma|stack|node_modules|\.ts:/i);
      const nf = await get('/nope').expect(404);
      expect(JSON.stringify(nf.body)).not.toMatch(/stack|node_modules/);
    });

    it('rejects oversized JSON bodies', async () => {
      await ctx.http().post('/api/v1/auth/login').send({ email: 'a@b.com', password: 'x'.repeat(300_000) }).expect(413);
    });

    it('answers malformed JSON with 400, not 500', async () => {
      const res = await ctx.http().post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email": ').expect(400);
      expect(res.body).toMatchObject({ statusCode: 400, requestId: expect.any(String) });
      expect(JSON.stringify(res.body)).not.toMatch(/stack|node_modules/);
    });
  });
});
