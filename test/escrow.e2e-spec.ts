import { auth, category, closeApp, createTestApp, future, makeAdmin, register, resetDb, Session, TestCtx, verifiedWorker, webhook } from './helpers';
import { PaymentsScheduler } from '../src/payments/payments.scheduler';

describe('Booking → escrow → payout lifecycle', () => {
  let ctx: TestCtx;
  let admin: Session;
  let finance: Session;
  let buyer: Session;
  let worker: Session;
  let plumbing: { id: string };

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    admin = await makeAdmin(ctx, 'super_admin');
    finance = await makeAdmin(ctx, 'finance');
    buyer = await register(ctx, 'buyer', 'Bola Buyer');
    worker = await verifiedWorker(ctx, admin, { name: 'Wale Worker' });
    plumbing = await category(ctx, 'Plumbing');
  });
  afterAll(() => closeApp(ctx.app));

  const book = (price = 10_000) => ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ workerId: worker.id, serviceId: plumbing.id, scheduledDate: future(), price });

  async function paidBooking(price = 10_000) {
    const b = (await book(price).expect(201)).body;
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    const init = (await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(201)).body;
    await webhook(ctx, 'charge.success', { reference: init.reference, amount: price * 100, currency: 'NGN' }).expect(200);
    return { id: b.id as string, reference: init.reference as string };
  }

  it('only verified workers are publicly listed', async () => {
    const list = await ctx.http().get('/api/v1/workers').expect(200);
    expect(list.body.items.map((w: any) => w.id)).toContain(worker.id);
    const unverified = await register(ctx, 'worker', 'Nobody');
    const again = await ctx.http().get('/api/v1/workers').expect(200);
    expect(again.body.items.map((w: any) => w.id)).not.toContain(unverified.id);
    await ctx.http().get(`/api/v1/workers/${unverified.id}`).expect(404);
  });

  it('happy path: book → accept → pay → deliver → confirm → payout, with 10% commission', async () => {
    const { id, reference } = await paidBooking(10_000);

    let b = (await ctx.http().get(`/api/v1/bookings/${id}`).set(auth(buyer)).expect(200)).body;
    expect(b).toMatchObject({ status: 'accepted', escrowStatus: 'held', price: 10_000, commission: 1000 });
    expect(typeof b.price).toBe('number'); // Decimal → number on the wire

    // Worker can't be paid before delivery; buyer can't release early.
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).send({ bookingId: id }).expect(409);

    // The worker app sends "completed" meaning "I'm done" → delivered.
    await ctx.http().patch(`/api/v1/bookings/${id}/status`).set(auth(worker)).send({ status: 'completed' }).expect(200);
    b = (await ctx.http().get(`/api/v1/bookings/${id}`).set(auth(worker)).expect(200)).body;
    expect(b.status).toBe('delivered');

    // The worker cannot release their own money.
    await ctx.http().post('/api/v1/payments/release').set(auth(worker)).send({ bookingId: id }).expect(403);

    const key = `idem-${id}`;
    const r1 = await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).set('Idempotency-Key', key).send({ bookingId: id }).expect(200);
    expect(r1.body).toMatchObject({ status: 'completed', escrowStatus: 'released' });
    // Replay returns the stored response and does not create a second payout.
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).set('Idempotency-Key', key).send({ bookingId: id }).expect(200);
    expect(await ctx.prisma.transaction.count({ where: { bookingId: id, type: 'payout' } })).toBe(1);

    // No bank on file yet → the money waits, it is not lost.
    let e = (await ctx.http().get('/api/v1/workers/me/earnings').set(auth(worker)).expect(200)).body;
    expect(e.pendingPayout).toBe(9000);
    expect(e.payouts[0].payoutStatus).toBe('awaiting_bank');

    // Adding a bank pays out everything that was waiting.
    const banks = (await ctx.http().get('/api/v1/banks').expect(200)).body;
    const set = await ctx.http().put('/api/v1/workers/me/bank').set(auth(worker)).send({ accountNumber: '0123456789', bankCode: banks[0].code }).expect(200);
    expect(set.body).toMatchObject({ last4: '6789', releasedPayouts: 1 });
    e = (await ctx.http().get('/api/v1/workers/me/earnings').set(auth(worker)).expect(200)).body;
    expect(e).toMatchObject({ paidOut: 9000, pendingPayout: 0, inEscrow: 0, completedJobs: 1 });
    expect(ctx.provider.transfers.size).toBeGreaterThan(0);
    expect([...ctx.provider.transfers.values()].some((t) => t.amountKobo === 900_000)).toBe(true);

    // Review updates the worker's public rating.
    await ctx.http().post(`/api/v1/bookings/${id}/review`).set(auth(buyer)).send({ rating: 5, comment: 'Fixed it fast' }).expect(201);
    await ctx.http().post(`/api/v1/bookings/${id}/review`).set(auth(buyer)).send({ rating: 1 }).expect(409);
    const pub = (await ctx.http().get(`/api/v1/workers/${worker.id}`).expect(200)).body;
    expect(pub).toMatchObject({ rating: 5, reviewCount: 1, completedJobs: 1 });
    expect(pub.reviews[0]).toMatchObject({ rating: 5, comment: 'Fixed it fast', reviewer: 'Bola Buyer' });
    expect(reference).toBeTruthy();
  });

  it('a replayed webhook is harmless and a bad signature is rejected', async () => {
    const b = (await book().expect(201)).body;
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    const { reference } = (await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(201)).body;

    await webhook(ctx, 'charge.success', { reference, amount: 1_000_000, currency: 'NGN' }, 'f'.repeat(128)).expect(401);
    await ctx.http().post('/api/v1/payments/webhook').set('Content-Type', 'application/json').send('{"event":"charge.success"}').expect(401);
    expect((await ctx.prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).escrowStatus).toBe('unpaid');

    await webhook(ctx, 'charge.success', { reference, amount: 1_000_000, currency: 'NGN' }).expect(200);
    await webhook(ctx, 'charge.success', { reference, amount: 1_000_000, currency: 'NGN' }).expect(200);
    await webhook(ctx, 'charge.success', { reference, amount: 1_000_000, currency: 'NGN' }).expect(200);
    expect((await ctx.prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).escrowStatus).toBe('held');
    expect(await ctx.prisma.transaction.count({ where: { bookingId: b.id, type: 'refund' } })).toBe(0);
  });

  it('refuses to hold escrow when the paid amount does not match', async () => {
    const b = (await book(20_000).expect(201)).body;
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    const { reference } = (await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(201)).body;
    await webhook(ctx, 'charge.success', { reference, amount: 100, currency: 'NGN' }).expect(200); // ₦1 instead of ₦20,000
    const row = await ctx.prisma.booking.findUniqueOrThrow({ where: { id: b.id } });
    expect(row.escrowStatus).toBe('unpaid');
    expect((await ctx.prisma.transaction.findUniqueOrThrow({ where: { reference } })).failureReason).toMatch(/amount_mismatch/);
  });

  it('verify endpoint applies a payment even if the webhook never arrives', async () => {
    const b = (await book().expect(201)).body;
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    const { reference } = (await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(201)).body;
    const v = await ctx.http().get(`/api/v1/payments/verify/${reference}`).set(auth(buyer)).expect(200);
    expect(v.body.paymentStatus).toBe('success');
    expect(v.body.booking.escrowStatus).toBe('held');
    // Another buyer can't poke at this payment.
    const other = await register(ctx, 'buyer');
    await ctx.http().get(`/api/v1/payments/verify/${reference}`).set(auth(other)).expect(404);
  });

  it('dispute freezes escrow; finance refunds the buyer; the worker is NOT paid', async () => {
    const { id } = await paidBooking(15_000);
    await ctx.http().patch(`/api/v1/bookings/${id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(200);
    const d = (await ctx.http().post(`/api/v1/bookings/${id}/dispute`).set(auth(buyer)).send({ reason: 'The tap still leaks after the repair.' }).expect(201)).body;

    // Frozen: nobody can confirm, and auto-release skips it.
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).send({ bookingId: id }).expect(409);
    await ctx.prisma.booking.update({ where: { id }, data: { deliveredAt: new Date(Date.now() - 10 * 86_400_000) } });
    await ctx.app.get(PaymentsScheduler).autoRelease();
    expect((await ctx.prisma.booking.findUniqueOrThrow({ where: { id } })).escrowStatus).toBe('held');

    // Moderators can read disputes but cannot move money.
    const moderator = await makeAdmin(ctx, 'moderator');
    await ctx.http().get('/api/v1/admin/disputes').set(auth(moderator)).expect(200);
    await ctx.http().patch(`/api/v1/admin/disputes/${d.id}/resolve`).set(auth(moderator)).send({ resolution: 'refund', note: 'x' }).expect(403);

    const resolved = await ctx.http().patch(`/api/v1/admin/disputes/${d.id}/resolve`).set(auth(finance)).send({ resolution: 'refund', note: 'Photos confirm the leak.' }).expect(200);
    expect(resolved.body).toMatchObject({ status: 'resolved', resolution: 'refund' });
    const row = await ctx.prisma.booking.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ escrowStatus: 'refunded', status: 'cancelled' });
    expect(ctx.provider.refunds.some((r) => r.amountKobo === 1_500_000)).toBe(true);
    expect(await ctx.prisma.transaction.count({ where: { bookingId: id, type: 'payout' } })).toBe(0);
    await ctx.http().patch(`/api/v1/admin/disputes/${d.id}/resolve`).set(auth(finance)).send({ resolution: 'release', note: 'again' }).expect(409);

    // Audit trail recorded.
    expect(await ctx.prisma.auditLog.count({ where: { action: 'dispute.resolve', targetId: d.id } })).toBe(1);
  });

  it('dispute resolved for the worker releases the payout', async () => {
    const { id } = await paidBooking(8_000);
    const d = (await ctx.http().post(`/api/v1/bookings/${id}/dispute`).set(auth(worker)).send({ reason: 'Buyer refuses to confirm completed work.' }).expect(201)).body;
    await ctx.http().patch(`/api/v1/admin/disputes/${d.id}/resolve`).set(auth(admin)).send({ resolution: 'release', note: 'Work verified.' }).expect(200);
    expect(await ctx.prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ escrowStatus: 'released', status: 'completed' });
    expect(await ctx.prisma.transaction.count({ where: { bookingId: id, type: 'payout' } })).toBe(1);
  });

  it('silent buyers: escrow auto-releases to the worker after the grace period', async () => {
    const { id } = await paidBooking(5_000);
    await ctx.http().patch(`/api/v1/bookings/${id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(200);
    await ctx.app.get(PaymentsScheduler).autoRelease();
    expect((await ctx.prisma.booking.findUniqueOrThrow({ where: { id } })).escrowStatus).toBe('held'); // too early

    await ctx.prisma.booking.update({ where: { id }, data: { deliveredAt: new Date(Date.now() - 73 * 3_600_000) } });
    await ctx.app.get(PaymentsScheduler).autoRelease();
    expect(await ctx.prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ escrowStatus: 'released', status: 'completed' });
  });

  it('worker cancelling after payment refunds the buyer; buyer cancelling must dispute', async () => {
    const a = await paidBooking(6_000);
    await ctx.http().patch(`/api/v1/bookings/${a.id}/status`).set(auth(buyer)).send({ status: 'cancelled' }).expect(400);
    const r = await ctx.http().patch(`/api/v1/bookings/${a.id}/status`).set(auth(worker)).send({ status: 'cancelled', reason: 'Sick' }).expect(200);
    expect(r.body).toMatchObject({ status: 'cancelled', escrowStatus: 'refunded' });
    expect(ctx.provider.refunds.some((x) => x.amountKobo === 600_000)).toBe(true);
  });

  it('failed payouts are visible, retryable by finance, and use a fresh gateway reference', async () => {
    const { id } = await paidBooking(7_000);
    await ctx.http().put('/api/v1/workers/me/bank').set(auth(worker)).send({ accountNumber: '0123456789', bankCode: '058' }).expect(200);
    await ctx.http().patch(`/api/v1/bookings/${id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(200);

    ctx.provider.failNextTransfer = 'rejected';
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).send({ bookingId: id }).expect(200);
    const failed = await ctx.prisma.transaction.findFirstOrThrow({ where: { bookingId: id, type: 'payout' } });
    expect(failed).toMatchObject({ payoutStatus: 'failed' });
    expect(failed.failureReason).toMatch(/Insufficient/);

    const ov = (await ctx.http().get('/api/v1/admin/overview').set(auth(admin)).expect(200)).body;
    expect(ov.failedMoneyMovements).toBeGreaterThanOrEqual(1);

    await ctx.http().post(`/api/v1/admin/transactions/${failed.id}/retry`).set(auth(await makeAdmin(ctx, 'moderator'))).expect(403);
    await ctx.http().post(`/api/v1/admin/transactions/${failed.id}/retry`).set(auth(finance)).expect(201);
    const retried = await ctx.prisma.transaction.findUniqueOrThrow({ where: { id: failed.id } });
    expect(retried.payoutStatus).toBe('paid');
    expect(retried.reference).not.toBe(failed.reference);
  });

  it('an inconclusive gateway error never double-pays: the retry verifies before re-sending', async () => {
    const { id } = await paidBooking(4_000);
    await ctx.http().patch(`/api/v1/bookings/${id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(200);
    ctx.provider.failNextTransfer = 'unavailable'; // timeout: outcome unknown
    await ctx.http().post('/api/v1/payments/release').set(auth(buyer)).send({ bookingId: id }).expect(200);
    const tx = await ctx.prisma.transaction.findFirstOrThrow({ where: { bookingId: id, type: 'payout' } });
    expect(tx.payoutStatus).toBe('pending'); // left for the reconciler

    await ctx.prisma.transaction.update({ where: { id: tx.id }, data: { updatedAt: new Date(Date.now() - 5 * 60_000) } });
    await ctx.app.get(PaymentsScheduler).retryPayouts();
    expect((await ctx.prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } })).payoutStatus).toBe('paid');
    expect([...ctx.provider.transfers.keys()].filter((k) => k === tx.reference)).toHaveLength(1);
  });

  it('enforces the booking state machine', async () => {
    const b = (await book().expect(201)).body;
    // buyer cannot accept, nor mark delivered/completed
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(buyer)).send({ status: 'accepted' }).expect(400);
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(buyer)).send({ status: 'completed' }).expect(400);
    // worker cannot deliver an unpaid, unaccepted booking
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(400);
    // cannot pay before acceptance
    await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: b.id }).expect(400);
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(200);
    // accepted but unpaid → worker still can't mark delivered (state conflict)
    const early = await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'delivered' }).expect(409);
    expect(early.body.message).toMatch(/pay into escrow/);
    // an unpaid booking can't be disputed
    await ctx.http().post(`/api/v1/bookings/${b.id}/dispute`).set(auth(buyer)).send({ reason: 'I want to dispute this please' }).expect(400);
    // unpaid cancel is fine, then it is terminal
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(buyer)).send({ status: 'cancelled' }).expect(200);
    await ctx.http().patch(`/api/v1/bookings/${b.id}/status`).set(auth(worker)).send({ status: 'accepted' }).expect(400);
  });

  it('validates booking input', async () => {
    const base = { workerId: worker.id, serviceId: plumbing.id, scheduledDate: future(), price: 10_000 };
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, price: 10 }).expect(400); // below minimum
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, price: 99_000_000 }).expect(400);
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, scheduledDate: '2020-01-01T00:00:00Z' }).expect(400);
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, status: 'completed', escrowStatus: 'released' }).expect(400); // mass assignment
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, workerId: buyer.id }).expect(404); // not a worker
    await ctx.http().post('/api/v1/bookings').set(auth(worker)).send(base).expect(403);
    const unverified = await register(ctx, 'worker');
    await ctx.http().post('/api/v1/bookings').set(auth(buyer)).send({ ...base, workerId: unverified.id }).expect(404);
  });
});
