import { Actor, HOUR, World } from './helpers';

let w: World;
let admin: Actor;
beforeAll(async () => { w = await World.start(); admin = await w.admin(); });
afterAll(() => w.stop());

const setup = async (options = {}) => ({ buyer: await w.signUp('buyer'), ...(await w.readyWorker(admin, options)) });
const act = (id: string, action: string, actor: Actor, body?: object) => w.call('post', `/bookings/${id}/${action}`, actor, body);

describe('the happy path', () => {
  it('holds the payment, then pays the worker 90% after approval', async () => {
    const { buyer, worker, serviceId } = await setup();
    const { bookingId: id, checkoutUrl } = await w.book(buyer, serviceId);

    // Not paid: the worker knows nothing about it.
    expect((await w.call('get', '/bookings', worker)).body).toHaveLength(0);
    await act(id, 'accept', worker).expect(404);

    await w.visit(checkoutUrl, 'get').expect(200).expect(/\$100\.00/);
    await w.visit(checkoutUrl, 'post').expect(303).expect('Location', `http://localhost:3000/bookings?paid=${id}`);
    expect(await w.row(id)).toMatchObject({ status: 'pending', escrowStatus: 'held' });

    const before = (await w.call('get', `/bookings/${id}`, worker).expect(200)).body;
    expect(before).toMatchObject({ addressLine: null, city: 'Austin', state: 'TX', workerCents: 9000 });
    expect(before.other).toMatchObject({ phone: null });
    expect(before.other.name).toMatch(/^Bola N\.$/);

    const after = (await act(id, 'accept', worker).expect(200)).body;
    expect(after.addressLine).toBe('1 Secret Street');

    await act(id, 'deliver', worker).expect(409); // before the start time
    await w.startNow(id);
    await act(id, 'deliver', worker).expect(200);
    await act(id, 'approve', buyer).expect(200);

    const row = await w.row(id);
    expect(row).toMatchObject({ status: 'completed', escrowStatus: 'released', refund: null });
    expect(row.payout).toMatchObject({ amountCents: 9000, commissionCents: 1000, status: 'done' });
    expect(w.bank.transfers.filter((t) => t.bookingId === id)).toHaveLength(1);

    const earnings = (await w.call('get', '/worker/earnings', worker)).body;
    expect(earnings).toMatchObject({ paidCents: 9000, heldCents: 0, onTheWayCents: 0 });
  });

  it('takes the price from the listing and multiplies hours', async () => {
    const { buyer, serviceId } = await setup({ unit: 'hour', priceCents: 4500 });
    await w.call('post', '/bookings', buyer, {
      serviceId, hours: 2, priceCents: 1, scheduledAt: new Date(Date.now() + 48 * HOUR), ...w.address,
    }).expect(400);
    const { bookingId } = await w.book(buyer, serviceId, { hours: 2.5 });
    expect((await w.row(bookingId)).priceCents).toBe(11_250);
  });

  it('pays by itself when the buyer stays silent', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    await w.escrow.sweep();
    expect((await w.row(id)).status).toBe('delivered');
    await w.prisma.booking.update({ where: { id }, data: { autoReleaseAt: new Date(Date.now() - 1000) } });
    await w.escrow.sweep();
    expect(await w.row(id)).toMatchObject({ status: 'completed', payout: { status: 'done' } });
  });
});

describe('who may do what', () => {
  it('hides a booking from everyone else and blocks the wrong side', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    const [stranger, otherWorker] = [await w.signUp('buyer'), await w.signUp('worker')];
    for (const s of [stranger, otherWorker]) {
      await w.call('get', `/bookings/${id}`, s).expect(404);
      await act(id, 'cancel', s).expect(404);
    }
    await act(id, 'approve', stranger).expect(404);
    await act(id, 'approve', worker).expect(403);
    expect((await w.row(id)).payout).toBeNull();
  });

  it('lists only approved workers', async () => {
    const worker = await w.signUp('worker');
    await w.call('get', `/workers/${worker.id}`).expect(404);
    const list = (await w.call('get', '/workers')).body.items as { id: string }[];
    expect(list.some((x) => x.id === worker.id)).toBe(false);
  });

  it('refuses a time that clashes with a confirmed job or time off', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.bookAndPay(buyer, serviceId);
    await act(id, 'accept', worker).expect(200);
    const at = (ms: number) => w.call('post', '/bookings', buyer, {
      serviceId, scheduledAt: new Date(Date.now() + ms), ...w.address,
    });
    await at(49 * HOUR).expect(409);
    await at(51 * HOUR).expect(201);
    await w.call('post', '/worker/time-off', worker, {
      title: 'Holiday', startsAt: new Date(Date.now() + 90 * HOUR), endsAt: new Date(Date.now() + 100 * HOUR),
    }).expect(201);
    await at(95 * HOUR).expect(409);
  });
});

describe('cancelling', () => {
  it('refunds everything when the worker declines', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.bookAndPay(buyer, serviceId);
    await act(id, 'decline', worker).expect(200);
    expect(await w.row(id)).toMatchObject({
      status: 'declined', escrowStatus: 'refunded', payout: null, refund: { amountCents: 10_000, status: 'done' },
    });
  });

  it('lets the buyer cancel early but not at the last minute', async () => {
    const { buyer, worker, serviceId } = await setup();
    const early = await w.bookAndPay(buyer, serviceId);
    await act(early, 'accept', worker).expect(200);
    await act(early, 'cancel', buyer).expect(200);
    expect((await w.row(early)).refund?.amountCents).toBe(10_000);

    const late = await w.bookAndPay(buyer, serviceId, { scheduledAt: new Date(Date.now() + 5 * HOUR) });
    await act(late, 'accept', worker).expect(200);
    await act(late, 'cancel', buyer).expect(409);
    await act(late, 'cancel', worker).expect(200);
    expect((await w.row(late)).refund?.amountCents).toBe(10_000);
  });

  it('refunds a request the worker never answered', async () => {
    const { buyer, serviceId } = await setup();
    const id = await w.bookAndPay(buyer, serviceId);
    await w.startNow(id);
    await w.escrow.sweep();
    expect(await w.row(id)).toMatchObject({ status: 'cancelled', escrowStatus: 'refunded', refund: { status: 'done' } });
  });

  it('drops unpaid bookings and refunds a payment that arrives too late', async () => {
    const { buyer, serviceId } = await setup();
    const { bookingId: id } = await w.book(buyer, serviceId);
    await w.prisma.booking.update({ where: { id }, data: { paymentExpiresAt: new Date(Date.now() - 1000) } });
    await w.escrow.sweep();
    expect(await w.row(id)).toMatchObject({ status: 'cancelled', escrowStatus: 'unpaid' });

    const { sessionId } = (await w.row(id)).payment!;
    w.bank.checkouts.get(sessionId!)!.status = 'open';
    w.bank.pay(sessionId!);
    await w.escrow.syncCheckout(sessionId!);
    expect(await w.row(id)).toMatchObject({ status: 'cancelled', refund: { amountCents: 10_000, status: 'done' } });
  });
});

describe('money safety', () => {
  it('pays once when many requests arrive together', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => act(id, 'approve', buyer)),
      act(id, 'dispute', buyer, { category: 'quality', details: 'The kitchen is dirty' }),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const row = await w.row(id);
    expect(w.bank.transfers.filter((t) => t.bookingId === id)).toHaveLength(row.dispute ? 0 : 1);
  });

  it('records one payment when the webhook and the return page race', async () => {
    const { buyer, serviceId } = await setup();
    const { bookingId: id } = await w.book(buyer, serviceId);
    const { sessionId } = (await w.row(id)).payment!;
    w.bank.pay(sessionId!);
    await Promise.all([1, 2, 3].map(() => w.escrow.syncCheckout(sessionId!)));
    await act(id, 'sync', buyer).expect(200);
    const notices = await w.prisma.notification.count({ where: { userId: buyer.id, title: { startsWith: 'Payment received' } } });
    expect(notices).toBe(1);
  });

  it('retries a failed payout until it goes through', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    w.bank.failNext = 'Bank is offline';
    await act(id, 'approve', buyer).expect(200);
    expect((await w.row(id)).payout).toMatchObject({ status: 'pending', lastError: 'Bank is offline', attempts: 1 });
    await w.prisma.payout.update({ where: { bookingId: id }, data: { claimedAt: new Date(Date.now() - 2 * 60_000) } });
    await w.escrow.sweep();
    expect((await w.row(id)).payout).toMatchObject({ status: 'done', attempts: 2, lastError: null });
  });

  it('retries a failed refund too', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.bookAndPay(buyer, serviceId);
    w.bank.failNext = 'Bank is offline';
    await act(id, 'decline', worker).expect(200);
    const refund = (await w.row(id)).refund!;
    expect(refund.status).toBe('pending');
    await w.call('post', `/admin/transfers/refund/${refund.id}/retry`, admin).expect(200);
    expect((await w.row(id)).refund?.status).toBe('done');
  });

  it('waits for the worker to finish payout setup, then pays', async () => {
    const { buyer, worker, serviceId } = await setup({ payouts: false });
    const id = await w.delivered(buyer, worker, serviceId);
    await act(id, 'approve', buyer).expect(200);
    expect((await w.row(id)).payout?.status).toBe('blocked');
    await w.setUpPayouts(worker);
    expect((await w.row(id)).payout?.status).toBe('done');
  });

  it('refuses webhooks when Stripe is not the provider', () =>
    w.call('post', '/payments/webhooks/stripe', null, { type: 'checkout.session.completed' }).expect(404));
});

describe('disputes', () => {
  const disputed = async () => {
    const s = await setup();
    const id = await w.delivered(s.buyer, s.worker, s.serviceId);
    await act(id, 'dispute', s.buyer, { category: 'quality', details: 'Half the rooms were skipped' }).expect(200);
    return { ...s, id, disputeId: (await w.row(id)).dispute!.id };
  };
  const resolve = (id: string, body: object) =>
    w.call('post', `/admin/disputes/${id}/resolve`, admin, { resolution: 'Decided after review', ...body });

  it('freezes the money and lets both sides and support talk', async () => {
    const { buyer, worker, id, disputeId } = await disputed();
    await act(id, 'approve', buyer).expect(409);
    await w.escrow.sweep();
    expect((await w.row(id)).escrowStatus).toBe('held');
    await act(id, 'dispute/messages', worker, { content: 'I cleaned them all' }).expect(200);
    await w.call('post', `/admin/disputes/${disputeId}/messages`, admin, { content: 'Please send photos' }).expect(200);
    const view = (await w.call('get', `/bookings/${id}`, buyer)).body;
    expect(view.dispute.messages.map((m: { author: string }) => m.author)).toEqual([
      expect.stringMatching(/^Bola/), expect.stringMatching(/^Wale/), 'Oja Support',
    ]);
  });

  it('splits the money and charges commission only on the worker share', async () => {
    const { id, disputeId } = await disputed();
    await resolve(disputeId, { outcome: 'split', refundCents: 10_000 }).expect(400);
    await resolve(disputeId, { outcome: 'split', refundCents: 4000 }).expect(200);
    expect(await w.row(id)).toMatchObject({
      status: 'completed', escrowStatus: 'split',
      refund: { amountCents: 4000, status: 'done' }, payout: { amountCents: 5400, commissionCents: 600, status: 'done' },
    });
    await resolve(disputeId, { outcome: 'refund' }).expect(409);
  });

  it('refunds in full', async () => {
    const { id, disputeId } = await disputed();
    await resolve(disputeId, { outcome: 'refund' }).expect(200);
    expect(await w.row(id)).toMatchObject({ escrowStatus: 'refunded', payout: null, refund: { amountCents: 10_000 } });
  });

  it('does not refund twice when the bank already took the money back', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    await w.escrow.chargeback((await w.row(id)).payment!.paymentIntentId!);
    const row = await w.row(id);
    expect(row).toMatchObject({ status: 'disputed', dispute: { chargeback: true } });
    await resolve(row.dispute!.id, { outcome: 'refund' }).expect(200);
    expect((await w.row(id)).escrowStatus).toBe('refunded');
    expect(w.bank.refunds.filter((r) => r.bookingId === id)).toHaveLength(0);
  });
});

describe('reviews', () => {
  it('counts one review per side and only after the job', async () => {
    const { buyer, worker, serviceId } = await setup();
    const id = await w.delivered(buyer, worker, serviceId);
    await act(id, 'review', buyer, { rating: 5 }).expect(409);
    await act(id, 'approve', buyer).expect(200);
    await act(id, 'review', buyer, { rating: 6 }).expect(400);
    await act(id, 'review', buyer, { rating: 4, comment: 'Great work' }).expect(200);
    await act(id, 'review', buyer, { rating: 1 }).expect(409);
    await act(id, 'review', worker, { rating: 5 }).expect(200);
    const profile = (await w.call('get', `/workers/${worker.id}`).expect(200)).body;
    expect(profile).toMatchObject({ ratingAvg: 4, ratingCount: 1, completedJobs: 1 });
    expect(profile.reviews[0]).toMatchObject({ comment: 'Great work' });
    expect(profile.name).toMatch(/^Wale N\.$/);
  });
});
