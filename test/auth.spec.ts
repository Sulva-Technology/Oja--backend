import * as speakeasy from 'speakeasy';
import { PASSWORD, World } from './helpers';

let w: World;
beforeAll(async () => { w = await World.start(); });
afterAll(() => w.stop());

describe('accounts', () => {
  it('signs up with a name, confirms the email and never returns the password hash', async () => {
    const buyer = await w.signUp('buyer', false);
    await w.call('post', '/auth/verify-email', buyer, { code: '000000' }).expect(400);
    await w.call('post', '/auth/verify-email', buyer, { code: w.code(buyer.email) }).expect(200);
    const me = await w.call('get', '/users/me', buyer).expect(200);
    expect(me.body).toMatchObject({ email: buyer.email, role: 'buyer', emailVerified: true });
    expect(JSON.stringify(me.body)).not.toMatch(/\$2[aby]\$|passwordHash|Secret/);
  });

  it('does not let anyone sign up as an admin or send unknown fields', async () => {
    const base = { email: 'x@example.com', password: PASSWORD, name: 'Eve Evil' };
    await w.call('post', '/auth/register', null, { ...base, role: 'admin' }).expect(400);
    await w.call('post', '/auth/register', null, { ...base, role: 'buyer', status: 'active' }).expect(400);
  });

  it('refuses duplicate emails whatever the capitals', async () => {
    const buyer = await w.signUp('buyer');
    await w.call('post', '/auth/register', null, {
      email: buyer.email.toUpperCase(), password: PASSWORD, name: 'Same Person', role: 'buyer',
    }).expect(409);
  });

  it('locks the email code after five wrong guesses', async () => {
    const buyer = await w.signUp('buyer', false);
    const real = w.code(buyer.email);
    const wrong = real === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i++) await w.call('post', '/auth/verify-email', buyer, { code: wrong }).expect(400);
    await w.call('post', '/auth/verify-email', buyer, { code: real }).expect(400);
  });

  it('asks for the second factor at sign-in once it is on', async () => {
    const buyer = await w.signUp('buyer');
    const { body: setup } = await w.call('post', '/auth/2fa/start', buyer).expect(200);
    const totp = () => speakeasy.totp({ secret: setup.secret, encoding: 'base32' });
    await w.call('post', '/auth/2fa/confirm', buyer, { code: totp() }).expect(200);

    const login = await w.call('post', '/auth/login', null, { email: buyer.email, password: PASSWORD }).expect(200);
    expect(login.body.twoFactorRequired).toBe(true);
    expect(login.body.accessToken).toBeUndefined();
    await w.call('get', '/users/me', { ...buyer, token: login.body.challenge }).expect(401);
    const done = await w.call('post', '/auth/login/2fa', null, { challenge: login.body.challenge, code: totp() }).expect(200);
    expect(done.body.accessToken).toBeTruthy();
  });

  it('resets a password with the emailed code, once, and signs out every device', async () => {
    const buyer = await w.signUp('buyer');
    await w.call('post', '/auth/forgot-password', null, { email: buyer.email }).expect(200);
    const body = { email: buyer.email, code: w.code(buyer.email), newPassword: 'a brand new password' };
    await w.call('post', '/auth/reset-password', null, body).expect(200);
    await w.call('post', '/auth/reset-password', null, body).expect(400);
    await w.call('get', '/users/me', buyer).expect(401);
    await w.call('post', '/auth/login', null, { email: buyer.email, password: PASSWORD }).expect(401);
    await w.call('post', '/auth/login', null, { email: buyer.email, password: 'a brand new password' }).expect(200);
  });

  it('gives the same answer for unknown emails', async () => {
    const buyer = await w.signUp('buyer');
    const a = await w.call('post', '/auth/forgot-password', null, { email: buyer.email });
    const b = await w.call('post', '/auth/forgot-password', null, { email: 'nobody@example.com' });
    expect(a.body).toEqual(b.body);
  });

  it('rotates refresh tokens and ends the session when an old one is replayed', async () => {
    const buyer = await w.signUp('buyer');
    const first = await w.call('post', '/auth/refresh', null, { refreshToken: buyer.refreshToken }).expect(200);
    expect(first.body.refreshToken).not.toBe(buyer.refreshToken);
    const twin = await w.call('post', '/auth/refresh', null, { refreshToken: buyer.refreshToken }).expect(200);
    expect(twin.body.refreshToken).toBeNull();
    await w.prisma.session.updateMany({ where: { userId: buyer.id }, data: { rotatedAt: new Date(Date.now() - 120_000) } });
    await w.call('post', '/auth/refresh', null, { refreshToken: buyer.refreshToken }).expect(401);
    await w.call('post', '/auth/refresh', null, { refreshToken: first.body.refreshToken }).expect(401);
  });

  it('stops working right after sign-out', async () => {
    const buyer = await w.signUp('buyer');
    await w.call('post', '/auth/logout', buyer).expect(200);
    await w.call('get', '/users/me', buyer).expect(401);
  });

  it('deletes an account and its personal details', async () => {
    const buyer = await w.signUp('buyer');
    await w.call('post', '/users/me/delete', buyer, { password: 'wrong' }).expect(400);
    await w.call('post', '/users/me/delete', buyer, { password: PASSWORD }).expect(200);
    await w.call('post', '/auth/login', null, { email: buyer.email, password: PASSWORD }).expect(401);
    const row = await w.prisma.user.findUniqueOrThrow({ where: { id: buyer.id } });
    expect(row).toMatchObject({ name: 'Deleted user', status: 'deleted' });
  });
});

describe('access', () => {
  const uuid = '00000000-0000-4000-8000-000000000000';

  it.each([
    ['get', '/users/me'], ['get', '/bookings'], ['get', '/jobs'], ['get', '/jobs/my'], ['post', '/jobs'],
    ['get', '/worker/earnings'], ['post', '/worker/payouts/setup'], ['get', '/conversations'],
    ['post', `/bookings/${uuid}/approve`], ['get', '/admin/overview'], ['get', '/admin/users'],
    ['post', `/admin/disputes/${uuid}/resolve`], ['get', '/admin/team'],
  ] as const)('%s %s needs a signed-in user', (method, path) => w.call(method, path).expect(401));

  it('keeps buyers and workers out of each other and out of admin', async () => {
    const [buyer, worker] = [await w.signUp('buyer'), await w.signUp('worker')];
    for (const path of ['/admin/overview', '/admin/users', '/admin/transactions', '/admin/audit']) {
      await w.call('get', path, buyer).expect(403);
      await w.call('get', path, worker).expect(403);
    }
    await w.call('get', '/jobs', buyer).expect(403);
    await w.call('get', '/worker/earnings', buyer).expect(403);
    await w.call('get', '/jobs/my', worker).expect(403);
  });

  it('limits each admin tier to its own work', async () => {
    const [moderator, support, finance] = [await w.admin('moderator'), await w.admin('support_agent'), await w.admin('finance')];
    await w.call('get', '/admin/transactions', moderator).expect(403);
    await w.call('post', `/admin/disputes/${uuid}/resolve`, support, { outcome: 'release', resolution: 'looks fine' }).expect(403);
    await w.call('get', '/admin/support', finance).expect(403);
    for (const a of [moderator, support, finance]) await w.call('get', '/admin/team', a).expect(403);
  });

  it('needs a confirmed email before posting a job', async () => {
    const buyer = await w.signUp('buyer', false);
    await w.call('post', '/jobs', buyer, {}).expect(403);
  });

  it('shows ID documents only to their owner and reviewing admins', async () => {
    const [worker, other] = [await w.signUp('worker'), await w.signUp('worker')];
    const { body } = await w.upload(worker, 'verification').expect(201);
    await w.call('get', `/files/${body.id}`).expect(404);
    await w.call('get', `/files/${body.id}`, other).expect(404);
    await w.call('get', `/files/${body.id}`, await w.admin('finance')).expect(404);
    await w.call('get', `/files/${body.id}`, worker).expect(200);
    await w.call('get', `/files/${body.id}`, await w.admin('moderator')).expect(200);
  });

  it('refuses files that only pretend to be images', async () => {
    const worker = await w.signUp('worker');
    await w.upload(worker, 'portfolio', Buffer.from('<script>alert(1)</script>')).expect(400);
  });

  it('answers browsers only from the Oja apps', async () => {
    const good = await w.call('get', '/health').set('Origin', 'http://localhost:3000');
    expect(good.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    const bad = await w.call('get', '/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
});
