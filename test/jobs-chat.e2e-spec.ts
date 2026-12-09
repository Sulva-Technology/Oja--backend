import { io, Socket } from 'socket.io-client';
import { auth, category, closeApp, createTestApp, future, makeAdmin, register, resetDb, Session, TestCtx, verifiedWorker } from './helpers';

describe('Jobs marketplace & chat', () => {
  let ctx: TestCtx;
  let admin: Session;
  let buyer: Session;
  let worker1: Session;
  let worker2: Session;
  let cat: { id: string };

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
    admin = await makeAdmin(ctx);
    buyer = await register(ctx, 'buyer', 'Job Poster');
    worker1 = await verifiedWorker(ctx, admin, { name: 'Applicant One' });
    worker2 = await verifiedWorker(ctx, admin, { name: 'Applicant Two' });
    cat = await category(ctx, 'Electrical');
  });
  afterAll(() => closeApp(ctx.app));

  describe('jobs', () => {
    let jobId: string;

    it('posts a job (validated) that only workers can browse', async () => {
      const bad = await ctx.http().post('/api/v1/jobs').set(auth(buyer)).send({ title: 'x', categoryId: cat.id, location: 'Lagos' }).expect(400);
      expect(bad.body.statusCode).toBe(400);
      await ctx.http().post('/api/v1/jobs').set(auth(buyer)).send({ title: 'Rewire my flat', categoryId: cat.id, location: 'Lekki', buyerId: 'someone-else' }).expect(400); // no spoofing owner
      const res = await ctx.http().post('/api/v1/jobs').set(auth(buyer)).send({ title: 'Rewire my flat', categoryId: cat.id, location: 'Lekki, Lagos', budget: 50_000, scheduledDate: future(5), description: 'Two bedroom' }).expect(201);
      jobId = res.body.id;
      expect(res.body).toMatchObject({ buyerId: buyer.id, buyerName: 'Job Poster', category: 'Electrical', status: 'open', budget: 50_000 });

      const open = (await ctx.http().get('/api/v1/jobs').set(auth(worker1)).expect(200)).body;
      expect(open.items.map((j: any) => j.id)).toContain(jobId);
      expect(open.items[0].applications).toEqual([]); // applicants are private
    });

    it('lets verified workers apply once, and rejects unverified workers', async () => {
      const rookie = await register(ctx, 'worker');
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(rookie)).send({ message: 'Please pick me, I am great' }).expect(400);
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(worker1)).send({ message: 'short' }).expect(400);
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(worker1)).send({ message: 'I have 10 years of wiring experience.', proposedBudget: 45_000 }).expect(201);
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(worker1)).send({ message: 'Applying a second time here.' }).expect(409);
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(worker2)).send({ message: 'I can start tomorrow morning.' }).expect(201);
      const seen = (await ctx.http().get('/api/v1/jobs').set(auth(worker1)).expect(200)).body.items[0];
      expect(seen.myApplication).toMatchObject({ status: 'pending' });
      expect(seen.applicationCount).toBe(2);
    });

    it('shows applicants only to the job owner', async () => {
      const mine = (await ctx.http().get('/api/v1/jobs/my').set(auth(buyer)).expect(200)).body;
      expect(mine[0].applications.map((a: any) => a.workerName).sort()).toEqual(['Applicant One', 'Applicant Two']);
      const other = await register(ctx, 'buyer');
      expect((await ctx.http().get('/api/v1/jobs/my').set(auth(other)).expect(200)).body).toEqual([]);
    });

    it("lets only the owner decide, and accepting creates the booking atomically", async () => {
      const apps = (await ctx.http().get('/api/v1/jobs/my').set(auth(buyer))).body[0].applications;
      const a1 = apps.find((a: any) => a.workerName === 'Applicant One').id;
      const a2 = apps.find((a: any) => a.workerName === 'Applicant Two').id;
      const intruder = await register(ctx, 'buyer');
      await ctx.http().patch(`/api/v1/jobs/${jobId}/applications/${a1}`).set(auth(intruder)).send({ status: 'accepted' }).expect(404);
      await ctx.http().patch(`/api/v1/jobs/${jobId}/applications/${a1}`).set(auth(worker1)).send({ status: 'accepted' }).expect(403);

      const res = await ctx.http().patch(`/api/v1/jobs/${jobId}/applications/${a1}`).set(auth(buyer)).send({ status: 'accepted' }).expect(200);
      expect(res.body.booking).toMatchObject({ status: 'accepted', escrowStatus: 'unpaid', price: 45_000 });

      const job = await ctx.prisma.job.findUniqueOrThrow({ where: { id: jobId } });
      expect(job.status).toBe('assigned');
      expect((await ctx.prisma.jobApplication.findUniqueOrThrow({ where: { id: a2 } })).status).toBe('rejected');
      const booking = await ctx.prisma.booking.findUniqueOrThrow({ where: { id: res.body.booking.id } });
      expect(booking).toMatchObject({ workerId: worker1.id, buyerId: buyer.id, jobId });
      expect(booking.commission.toNumber()).toBe(4500);

      // Can't assign twice, can't apply after assignment, job disappears from the open board.
      await ctx.http().patch(`/api/v1/jobs/${jobId}/applications/${a2}`).set(auth(buyer)).send({ status: 'accepted' }).expect(409);
      await ctx.http().post(`/api/v1/jobs/${jobId}/apply`).set(auth(worker2)).send({ message: 'Too late but trying anyway.' }).expect(409);
      const open = (await ctx.http().get('/api/v1/jobs').set(auth(worker2))).body;
      expect(open.items.map((j: any) => j.id)).not.toContain(jobId);

      // The new booking is payable straight away.
      const pay = await ctx.http().post('/api/v1/payments/initialize').set(auth(buyer)).send({ bookingId: booking.id }).expect(201);
      expect(pay.body.amount).toBe(45_000);
    });

    it('only one of two simultaneous accepts wins', async () => {
      const job = (await ctx.http().post('/api/v1/jobs').set(auth(buyer)).send({ title: 'Race condition job', categoryId: cat.id, location: 'Ikeja', budget: 20_000 }).expect(201)).body;
      const apps: string[] = [];
      for (const w of [worker1, worker2]) apps.push((await ctx.http().post(`/api/v1/jobs/${job.id}/apply`).set(auth(w)).send({ message: 'Let me do this job well.' }).expect(201)).body.id);
      const results = await Promise.all(apps.map((id) => ctx.http().patch(`/api/v1/jobs/${job.id}/applications/${id}`).set(auth(buyer)).send({ status: 'accepted' })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await ctx.prisma.booking.count({ where: { jobId: job.id } })).toBe(1);
    });
  });

  describe('chat', () => {
    it("lets buyers contact approved workers, and restricts who can start conversations", async () => {
      const m = await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: worker2.id, content: 'Hi, are you free Friday?' }).expect(201);
      expect(m.body).toMatchObject({ senderId: buyer.id, receiverId: worker2.id });

      const unrelatedBuyer = await register(ctx, 'buyer');
      // A worker can't cold-message a buyer…
      await ctx.http().post('/api/v1/chat/messages').set(auth(worker1)).send({ receiverId: unrelatedBuyer.id, content: 'Hire me!!!' }).expect(403);
      // …nor buyers each other…
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: unrelatedBuyer.id, content: 'hello' }).expect(403);
      // …but can reply once written to.
      await ctx.http().post('/api/v1/chat/messages').set(auth(worker2)).send({ receiverId: buyer.id, content: 'Yes, Friday works.' }).expect(201);
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: buyer.id, content: 'me' }).expect(400);
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: worker2.id, content: '   ' }).expect(400);
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: worker2.id, content: 'x'.repeat(2001) }).expect(400);
    });

    it('shows conversations and history only to the two participants', async () => {
      const convs = (await ctx.http().get('/api/v1/chat/conversations').set(auth(worker2)).expect(200)).body;
      expect(convs).toHaveLength(1);
      expect(convs[0]).toMatchObject({ userId: buyer.id, name: 'Job Poster', unread: 1 });

      const hist = (await ctx.http().get(`/api/v1/chat/conversations/${buyer.id}`).set(auth(worker2)).expect(200)).body;
      expect(hist.map((x: any) => x.content)).toEqual(['Hi, are you free Friday?', 'Yes, Friday works.']);

      // A third party asking for "the conversation with buyer" sees only their own (empty) thread.
      const snoop = (await ctx.http().get(`/api/v1/chat/conversations/${buyer.id}`).set(auth(worker1)).expect(200)).body;
      expect(snoop).toEqual([]);
      expect((await ctx.http().get('/api/v1/chat/conversations').set(auth(worker1)).expect(200)).body).toEqual([]);

      await ctx.http().patch(`/api/v1/chat/conversations/${buyer.id}/read`).set(auth(worker2)).expect(200);
      expect((await ctx.http().get('/api/v1/chat/conversations').set(auth(worker2))).body[0].unread).toBe(0);
    });

    it('respects blocks in both directions', async () => {
      await ctx.http().post(`/api/v1/users/${buyer.id}/block`).set(auth(worker2)).expect(200);
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: worker2.id, content: 'hello?' }).expect(403);
      await ctx.http().post('/api/v1/chat/messages').set(auth(worker2)).send({ receiverId: buyer.id, content: 'hello?' }).expect(403);
      await ctx.http().delete(`/api/v1/users/${buyer.id}/block`).set(auth(worker2)).expect(200);
      await ctx.http().post('/api/v1/chat/messages').set(auth(buyer)).send({ receiverId: worker2.id, content: 'back again' }).expect(201);
    });

    describe('websocket', () => {
      let url: string;
      const sockets: Socket[] = [];
      const connect = (token?: string) => {
        const s = io(url, { auth: token ? { token: `Bearer ${token}` } : {}, transports: ['websocket'], reconnection: false, forceNew: true });
        sockets.push(s);
        return s;
      };
      beforeAll(async () => {
        await ctx.app.listen(0);
        const addr = ctx.app.getHttpServer().address() as { port: number };
        url = `http://127.0.0.1:${addr.port}`;
      });
      afterAll(() => sockets.forEach((s) => s.close()));

      it('rejects unauthenticated sockets', async () => {
        const s = connect();
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('socket was not disconnected')), 4000);
          s.on('disconnect', () => {
            clearTimeout(t);
            resolve();
          });
        });
      });

      it('delivers messages only to the two participants — never broadcast', async () => {
        const sBuyer = connect(buyer.token);
        const sWorker = connect(worker2.token);
        const sSnoop = connect(worker1.token);
        await Promise.all([sBuyer, sWorker, sSnoop].map((s) => new Promise<void>((r) => s.on('connect', () => r()))));

        const got = { buyer: [] as any[], worker: [] as any[], snoop: [] as any[] };
        sBuyer.on('newMessage', (m) => got.buyer.push(m));
        sWorker.on('newMessage', (m) => got.worker.push(m));
        sSnoop.on('newMessage', (m) => got.snoop.push(m));

        const ack = await new Promise<any>((r) => sBuyer.emit('sendMessage', { receiverId: worker2.id, content: 'live message' }, r));
        expect(ack.message.content).toBe('live message');
        await new Promise((r) => setTimeout(r, 300));
        expect(got.worker.map((m) => m.content)).toEqual(['live message']);
        expect(got.buyer.map((m) => m.content)).toEqual(['live message']); // sender's other devices
        expect(got.snoop).toEqual([]);

        // Policy applies over sockets too: worker2 has no booking/job with this stranger.
        const stranger = await register(ctx, 'buyer');
        const denied = await new Promise<any>((r) => sWorker.emit('sendMessage', { receiverId: stranger.id, content: 'cold dm' }, r));
        expect(denied.error).toMatch(/booking or job/);
        const invalid = await new Promise<any>((r) => sBuyer.emit('sendMessage', { receiverId: 'nope', content: 1 }, r));
        expect(invalid.error).toBe('Invalid message');
      });
    });
  });
});
