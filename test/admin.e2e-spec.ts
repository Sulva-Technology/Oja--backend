import { auth, category, closeApp, createTestApp, future, makeAdmin, PNG, register, resetDb, Session, TestCtx, verifiedWorker, webhook } from './helpers';

describe('Admin operations', () => {
  let ctx: TestCtx;
  let admin: Session;
  let moderator: Session;

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    admin = await makeAdmin(ctx, 'super_admin');
    moderator = await makeAdmin(ctx, 'moderator');
  });
  afterAll(() => closeApp(ctx.app));

  const get = (p: string, s = admin) => ctx.http().get(`/api/v1${p}`).set(auth(s));

  it('runs the worker verification queue end to end', async () => {
    const w = await register(ctx, 'worker', 'Queue Worker');
    expect((await get('/admin/verifications')).body).toEqual([]); // nothing pending until a document is uploaded
    await ctx.http().patch(`/api/v1/admin/verifications/${w.id}`).set(auth(moderator)).send({ status: 'approved' }).expect(409); // not submitted

    await ctx.http().post('/api/v1/workers/me/verification').set(auth(w)).attach('document', PNG, { filename: 'id.png', contentType: 'image/png' }).expect(201);
    const queue = (await get('/admin/verifications', moderator).expect(200)).body;
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ workerId: w.id, workerName: 'Queue Worker', status: 'pending', hasDocument: true, documentType: 'image/png' });

    await ctx.http().patch(`/api/v1/admin/verifications/${w.id}`).set(auth(moderator)).send({ status: 'rejected' }).expect(400); // reason required
    await ctx.http().patch(`/api/v1/admin/verifications/${w.id}`).set(auth(moderator)).send({ status: 'rejected', reason: 'Photo is blurry' }).expect(200);
    expect((await get('/users/me', w)).body.workerProfile).toMatchObject({ verificationStatus: 'rejected', rejectionReason: 'Photo is blurry' });
    expect((await ctx.http().get('/api/v1/workers')).body.items).toEqual([]);

    // Re-submit and approve.
    await ctx.http().post('/api/v1/workers/me/verification').set(auth(w)).attach('document', PNG, { filename: 'id2.png', contentType: 'image/png' }).expect(201);
    await ctx.http().patch(`/api/v1/admin/verifications/${w.id}`).set(auth(moderator)).send({ status: 'approved' }).expect(200);
    await ctx.http().patch(`/api/v1/admin/verifications/${w.id}`).set(auth(moderator)).send({ status: 'rejected', reason: 'again' }).expect(409);
    expect((await ctx.http().get('/api/v1/workers')).body.items.map((x: any) => x.id)).toEqual([w.id]);
    await ctx.http().post('/api/v1/workers/me/verification').set(auth(w)).attach('document', PNG, 'x.png').expect(400); // already verified
    // Viewing the document is itself audited.
    await get(`/admin/verifications/${w.id}/document`, moderator).expect(200);
    expect(await ctx.prisma.auditLog.count({ where: { action: 'verification.view_document', targetId: w.id } })).toBe(1);
  });

  it('manages categories without breaking history', async () => {
    const created = (await ctx.http().post('/api/v1/admin/categories').set(auth(moderator)).send({ name: 'Tiling', commissionRate: 0.12 }).expect(201)).body;
    await ctx.http().post('/api/v1/admin/categories').set(auth(moderator)).send({ name: 'Tiling' }).expect(409);
    await ctx.http().post('/api/v1/admin/categories').set(auth(moderator)).send({ name: 'Bad', commissionRate: 0.9 }).expect(400);
    await ctx.http().patch(`/api/v1/admin/categories/${created.id}`).set(auth(moderator)).send({ commissionRate: 0.15 }).expect(200);
    expect(((await ctx.http().get('/api/v1/categories')).body as any[]).map((c) => c.name)).toContain('Tiling');

    // The commission rate drives escrow math.
    const w = await verifiedWorker(ctx, admin);
    const buyer = await register(ctx, 'buyer');
    const b = (await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: w.id, serviceId: created.id, scheduledDate: future(), price: 10_000 }).expect(201)).body;
    expect(b.commission).toBe(1500);

    // In-use categories are deactivated, not deleted; unused ones are deleted.
    const r = (await ctx.http().delete(`/api/v1/admin/categories/${created.id}`).set(auth(moderator)).expect(200)).body;
    expect(r.deactivated).toBe(true);
    expect(((await ctx.http().get('/api/v1/categories')).body as any[]).map((c) => c.name)).not.toContain('Tiling');
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: w.id, serviceId: created.id, scheduledDate: future(), price: 10_000 }).expect(400);
    const tmp = (await ctx.http().post('/api/v1/admin/categories').set(auth(moderator)).send({ name: 'Temp' }).expect(201)).body;
    expect((await ctx.http().delete(`/api/v1/admin/categories/${tmp.id}`).set(auth(moderator)).expect(200)).body.deactivated).toBe(false);
  });

  it('reports real overview numbers (no fabricated data)', async () => {
    await resetDb(ctx.prisma);
    admin = await makeAdmin(ctx, 'super_admin');
    const finance = await makeAdmin(ctx, 'finance');
    const cat = await category(ctx);
    const buyer = await register(ctx, 'buyer');
    const worker = await verifiedWorker(ctx, admin);

    const pay = async (price: number) => {
      const b = (await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: worker.id, serviceId: cat.id, scheduledDate: future(), price }).expect(201)).body;
      await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
      const { reference } = (await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(201)).body;
      await webhook(ctx, 'charge.success', { reference, amount: price * 100, currency: 'NGN' }).expect(200);
      return b.id as string;
    };
    const done = await pay(10_000);
    await ctx.http().patch(`/api/v1/bookings/${done}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(200);
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).send({ bookingId: done }).expect(200);
    const frozen = await pay(30_000);
    await ctx.http().post(`/api/v1/bookings/${frozen}/dispute`).set(auth(buyer)).send({ reason: 'Never showed up at all' }).expect(201);
    await ctx.http().post(`/api/v1/users/${worker.id}/report`).set(auth(buyer)).send({ reason: 'Rude on the phone', context: 'chat' }).expect(201);

    const ov = (await get('/admin/overview', finance).expect(200)).body;
    expect(ov).toMatchObject({
      totalUsers: 2, totalWorkers: 1, totalBuyers: 1, totalBookings: 2, completedBookings: 1,
      gmv: 10_000, totalRevenue: 1_000, escrowHeld: 30_000, escrowHeldCount: 1,
      openDisputes: 1, openReports: 1, pendingVerifications: 0, failedMoneyMovements: 0,
    });
    expect(ov.bookingsByStatus).toMatchObject({ completed: 1, disputed: 1 });

    const an = (await get('/admin/analytics?days=7').expect(200)).body;
    expect(an.series).toHaveLength(8);
    const today = an.series[an.series.length - 1];
    expect(today).toMatchObject({ bookings: 2, gmv: 10_000, revenue: 1_000 });
    expect(an.byCategory.find((c: any) => c.name === 'Plumbing')).toMatchObject({ bookings: 2, gmv: 10_000 });
    await get('/admin/analytics?days=1').expect(400);

    const tx = (await get('/admin/transactions?type=charge', finance).expect(200)).body;
    expect(tx.total).toBe(2);
    expect(tx.items[0].booking.buyer.email).toBeDefined();

    const reports = (await get('/admin/reports?status=pending').expect(200)).body;
    expect(reports).toHaveLength(1);
    await ctx.http().patch(`/api/v1/admin/reports/${reports[0].id}`).set(auth(admin)).send({ status: 'reviewed' }).expect(200);
    await ctx.http().patch(`/api/v1/admin/reports/${reports[0].id}`).set(auth(admin)).send({ status: 'dismissed' }).expect(409);
    expect(((await get('/admin/disputes?status=open').expect(200)).body as any[])).toHaveLength(1);
  });

  it('lists and searches users, creates admins, and audits everything', async () => {
    const found = (await get('/admin/users?role=buyer&q=buyer').expect(200)).body;
    expect(found.total).toBeGreaterThanOrEqual(1);
    expect(found.items.every((u: any) => u.role === 'buyer')).toBe(true);
    await get('/admin/users?limit=500').expect(400);

    const dup = { email: 'new.admin@test.com', name: 'New Admin', password: 'Passw0rdPassw0rd', tier: 'support_agent' };
    const created = (await ctx.http().post('/api/v1/admin/admins').set(auth(admin)).send(dup).expect(201)).body;
    expect(created).toMatchObject({ role: 'admin', adminProfile: { permissionTier: 'support_agent' } });
    await ctx.http().post('/api/v1/admin/admins').set(auth(admin)).send(dup).expect(409);
    await ctx.http().post('/api/v1/admin/admins').set(auth(admin)).send({ ...dup, email: 'weak@test.com', password: 'weak' }).expect(400);
    const login = await ctx.http().post('/api/v1/auth/login').send({ email: dup.email, password: dup.password }).expect(200);
    expect(login.body.role).toBe('admin');

    const log = (await get('/admin/audit-log').expect(200)).body;
    expect(log.items.some((a: any) => a.action === 'admin.create' && a.targetId === created.id)).toBe(true);
    expect(log.items[0].actor.email).toBeDefined();
  });
});
