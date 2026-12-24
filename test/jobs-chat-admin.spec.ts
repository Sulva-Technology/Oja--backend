import type { AddressInfo } from 'net';
import { io, Socket } from 'socket.io-client';
import { Actor, HOUR, PASSWORD, World } from './helpers';

let w: World;
let admin: Actor;
beforeAll(async () => { w = await World.start(); admin = await w.admin(); });
afterAll(() => w.stop());

const postJob = async (buyer: Actor, categoryId: string) => (await w.call('post', '/jobs', buyer, {
  title: 'Paint the fence', categoryId, budgetCents: 20_000, scheduledAt: new Date(Date.now() + 72 * HOUR), ...w.address,
}).expect(201)).body.id as string;
const offer = (jobId: string, worker: Actor, priceCents = 15_000) =>
  w.call('post', `/jobs/${jobId}/apply`, worker, { message: 'I can do this', priceCents });

describe('posted jobs', () => {
  it('goes from offer to paid booking, and hides the address until then', async () => {
    const buyer = await w.signUp('buyer');
    const [a, b] = [await w.readyWorker(admin), await w.readyWorker(admin)];
    const jobId = await postJob(buyer, a.category.id);

    const seen = (await w.call('get', '/jobs', a.worker)).body.find((j: { id: string }) => j.id === jobId);
    expect(seen).toMatchObject({ title: 'Paint the fence', city: 'Austin' });
    expect(JSON.stringify(seen)).not.toContain('Secret Street');

    await offer(jobId, a.worker).expect(201);
    await offer(jobId, a.worker).expect(409);
    await offer(jobId, b.worker, 12_000).expect(201);

    const [job] = (await w.call('get', '/jobs/my', buyer)).body;
    const pick = job.applications.find((x: { worker: { id: string } }) => x.worker.id === a.worker.id);
    const other = job.applications.find((x: { worker: { id: string } }) => x.worker.id === b.worker.id);
    const accept = (id: string, who = buyer) => w.call('post', `/jobs/${jobId}/applications/${id}/accept`, who);
    await accept(pick.id, await w.signUp('buyer')).expect(404);

    const [first, second] = await Promise.all([accept(pick.id), accept(other.id)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const won = first.status === 200 ? first : second;
    await w.visit(won.body.checkoutUrl, 'post').expect(303);

    expect(await w.row(won.body.bookingId)).toMatchObject({ status: 'accepted', escrowStatus: 'held' });
    const after = await w.prisma.job.findUniqueOrThrow({ where: { id: jobId }, include: { applications: true } });
    expect(after.status).toBe('assigned');
    expect(after.applications.map((x) => x.status).sort()).toEqual(['accepted', 'rejected']);
  });

  it('puts the offer back when the buyer does not pay', async () => {
    const buyer = await w.signUp('buyer');
    const { worker, category } = await w.readyWorker(admin);
    const jobId = await postJob(buyer, category.id);
    const { body: application } = await offer(jobId, worker).expect(201);
    const { body } = await w.call('post', `/jobs/${jobId}/applications/${application.id}/accept`, buyer).expect(200);
    await w.call('post', `/bookings/${body.bookingId}/cancel`, buyer, {}).expect(200);
    const row = await w.prisma.jobApplication.findUniqueOrThrow({ where: { id: application.id } });
    expect(row.status).toBe('pending');
    // and it can be accepted again
    const again = await w.call('post', `/jobs/${jobId}/applications/${application.id}/accept`, buyer).expect(200);
    await w.visit(again.body.checkoutUrl, 'post').expect(303);
    // the worker drops out: refund, and the job is open again
    await w.call('post', `/bookings/${again.body.bookingId}/cancel`, worker, {}).expect(200);
    expect((await w.row(again.body.bookingId)).refund?.status).toBe('done');
    expect((await w.prisma.job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('open');
    await offer(jobId, worker).expect(201);
  });

  it('needs an approved ID to apply', async () => {
    const buyer = await w.signUp('buyer');
    const jobId = await postJob(buyer, (await w.category()).id);
    await offer(jobId, await w.signUp('worker')).expect(403);
  });
});

describe('messages', () => {
  const connect = (actor: Actor) => {
    const { port } = w.app.getHttpServer().address() as AddressInfo;
    return io(`http://127.0.0.1:${port}`, { auth: { token: actor.token }, transports: ['websocket'], reconnection: false });
  };
  const ready = (s: Socket) => new Promise<void>((ok, fail) => { s.on('connect', ok); s.on('connect_error', fail); });

  it('reaches only the two people in the conversation', async () => {
    const [buyer, stranger] = [await w.signUp('buyer'), await w.signUp('buyer')];
    const { worker } = await w.readyWorker(admin);
    const { body: chat } = await w.call('post', '/conversations', buyer, { userId: worker.id }).expect(201);

    const [ws, ss] = [connect(worker), connect(stranger)];
    await Promise.all([ready(ws), ready(ss)]);
    const got: unknown[] = [];
    const leaked: unknown[] = [];
    ws.on('message', (m) => got.push(m));
    ss.on('message', (m) => leaked.push(m));

    await w.call('post', `/conversations/${chat.id}/messages`, buyer, { content: 'Hello' }).expect(201);
    await new Promise((r) => setTimeout(r, 200));
    expect(got).toEqual([expect.objectContaining({ content: 'Hello', senderId: buyer.id })]);
    expect(leaked).toEqual([]);
    ss.close();

    await w.call('get', `/conversations/${chat.id}/messages`, stranger).expect(404);
    await w.call('post', `/conversations/${chat.id}/messages`, stranger, { content: 'Hi' }).expect(404);
    expect((await w.call('get', '/conversations', worker)).body[0]).toMatchObject({ unread: 1 });
    await w.call('post', `/conversations/${chat.id}/read`, worker).expect(200);
    expect((await w.call('get', '/conversations', worker)).body[0]).toMatchObject({ unread: 0 });

    const closed = new Promise((r) => ws.on('disconnect', r));
    await w.call('post', '/auth/logout', worker).expect(200);
    await closed;
    await expect(ready(connect(worker))).rejects.toThrow('unauthorized');
  });

  it('respects blocks and keeps workers from writing to strangers', async () => {
    const buyer = await w.signUp('buyer');
    const { worker } = await w.readyWorker(admin);
    await w.call('post', '/conversations', worker, { userId: buyer.id }).expect(403);
    const { body: chat } = await w.call('post', '/conversations', buyer, { userId: worker.id }).expect(201);
    await w.call('post', `/users/${buyer.id}/block`, worker).expect(201);
    await w.call('post', `/conversations/${chat.id}/messages`, buyer, { content: 'Hello?' }).expect(403);
    const list = (await w.call('get', '/workers', buyer)).body.items as { id: string }[];
    expect(list.some((x) => x.id === worker.id)).toBe(false);
  });
});

describe('admin portal', () => {
  it('shows real numbers', async () => {
    const buyer = await w.signUp('buyer');
    const { worker, serviceId } = await w.readyWorker(admin);
    const before = (await w.call('get', '/admin/overview', admin).expect(200)).body;
    const id = await w.delivered(buyer, worker, serviceId);
    await w.call('post', `/bookings/${id}/approve`, buyer).expect(200);
    const after = (await w.call('get', '/admin/overview', admin).expect(200)).body;
    expect(after.last30.gmvCents - before.last30.gmvCents).toBe(10_000);
    expect(after.last30.commissionCents - before.last30.commissionCents).toBe(1000);
    expect(after.dailyPayments).toHaveLength(7);
    expect(after.dailyPayments[6].cents).toBeGreaterThanOrEqual(10_000);

    const analytics = (await w.call('get', '/admin/analytics', admin).expect(200)).body;
    expect(analytics.monthly).toHaveLength(6);
    expect(analytics.monthly[5].commission).toBe(after.last30.commissionCents);
    const tx = (await w.call('get', '/admin/transactions?escrow=released', admin).expect(200)).body;
    expect(tx.items[0]).toMatchObject({ bookingId: id, amountCents: 10_000, commissionCents: 1000 });
    expect(JSON.stringify(tx)).not.toMatch(/passwordHash/);
  });

  it('suspends an account: signed out, and its money frozen for review', async () => {
    const buyer = await w.signUp('buyer');
    const { worker, serviceId } = await w.readyWorker(admin);
    const id = await w.bookAndPay(buyer, serviceId);
    await w.call('post', `/admin/users/${worker.id}/status`, admin, { status: 'suspended', reason: 'Fraud' }).expect(200);
    await w.call('get', '/users/me', worker).expect(401);
    await w.call('post', '/auth/login', null, { email: worker.email, password: PASSWORD }).expect(401);
    const { body } = await w.call('get', '/admin/disputes', admin).expect(200);
    const dispute = body.find((d: { booking: { id: string } }) => d.booking.id === id);
    await w.call('post', `/admin/disputes/${dispute.id}/resolve`, admin, { outcome: 'refund', resolution: 'Worker suspended' }).expect(200);
    expect((await w.row(id)).refund?.status).toBe('done');
    const log = (await w.call('get', '/admin/audit', admin)).body;
    expect(log[0]).toMatchObject({ action: 'Resolved dispute: refund', admin: { email: admin.email } });
  });

  it('removes an abusive review and corrects the rating', async () => {
    const buyer = await w.signUp('buyer');
    const { worker, serviceId } = await w.readyWorker(admin);
    const id = await w.delivered(buyer, worker, serviceId);
    await w.call('post', `/bookings/${id}/approve`, buyer).expect(200);
    await w.call('post', `/bookings/${id}/review`, buyer, { rating: 1, comment: 'Rude words' }).expect(200);
    const review = await w.prisma.review.findFirstOrThrow({ where: { bookingId: id } });
    await w.call('post', `/users/${buyer.id}/report`, worker, { reason: 'Abusive', context: 'review', reviewId: review.id }).expect(201);
    const [report] = (await w.call('get', '/admin/reports', admin)).body;
    expect(report.review).toMatchObject({ comment: 'Rude words' });
    await w.call('post', `/admin/reports/${report.id}`, admin, { status: 'removed' }).expect(200);
    expect((await w.call('get', `/workers/${worker.id}`)).body).toMatchObject({ ratingCount: 0, reviews: [] });
  });

  it('answers support tickets by email', async () => {
    const buyer = await w.signUp('buyer');
    const { body } = await w.call('post', '/support', buyer, { subject: 'Help me', message: 'I cannot find my booking' }).expect(201);
    await w.call('post', `/admin/support/${body.id}/answer`, admin, { content: 'Look under Bookings' }).expect(200);
    expect(w.mail.outbox.at(-1)).toMatchObject({ to: buyer.email, text: 'Look under Bookings' });
  });

  it('invites a teammate who sets their own password, and removes them again', async () => {
    const { body } = await w.call('post', '/admin/team', admin, { email: 'new.admin@example.com', name: 'New Admin', tier: 'moderator' }).expect(201);
    await w.call('post', '/auth/forgot-password', null, { email: 'new.admin@example.com' }).expect(200);
    await w.call('post', '/auth/reset-password', null, {
      email: 'new.admin@example.com', code: w.code('new.admin@example.com'), newPassword: 'moderator password',
    }).expect(200);
    const login = await w.call('post', '/auth/login', null, { email: 'new.admin@example.com', password: 'moderator password' }).expect(200);
    const mod = { ...admin, token: login.body.accessToken };
    await w.call('get', '/admin/reports', mod).expect(200);
    await w.call('delete', `/admin/team/${admin.id}`, admin).expect(400);
    await w.call('delete', `/admin/team/${body.id}`, admin).expect(200);
    await w.call('get', '/admin/reports', mod).expect(401);
  });

  it('manages categories but keeps those in use', async () => {
    const { category } = await w.readyWorker(admin);
    await w.call('delete', `/admin/categories/${category.id}`, admin).expect(409);
    const { body } = await w.call('post', '/admin/categories', admin, { name: 'Pet Care', commissionBps: 1200 }).expect(201);
    await w.call('patch', `/admin/categories/${body.id}`, admin, { name: 'Pet Care', commissionBps: 900, active: false }).expect(200);
    const list = (await w.call('get', '/categories')).body as { id: string }[];
    expect(list.some((c) => c.id === body.id)).toBe(false);
    await w.call('delete', `/admin/categories/${body.id}`, admin).expect(200);
  });
});
