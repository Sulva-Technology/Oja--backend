import { PrismaThrottlerStorage } from '../src/common/prisma-throttler.storage';
import { closeApp, createTestApp, resetDb, TestCtx } from './helpers';

describe('Postgres-backed rate limiter', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await createTestApp();
    await resetDb(ctx.prisma);
  });
  afterAll(() => closeApp(ctx.app));

  it('counts exactly under concurrency and blocks past the limit', async () => {
    const store = new PrismaThrottlerStorage(ctx.prisma);
    const results = await Promise.all(Array.from({ length: 40 }, () => store.increment('k-concurrent', 60_000, 25, 0, 'default')));
    expect(Math.max(...results.map((r) => r.totalHits))).toBe(40);
    expect(results.filter((r) => r.isBlocked)).toHaveLength(15);
    const row = await ctx.prisma.rateLimit.findUnique({ where: { key: 'default:k-concurrent' } });
    expect(row?.hits).toBe(40);
  });

  it('shares one budget between separate API instances', async () => {
    const a = new PrismaThrottlerStorage(ctx.prisma);
    const b = new PrismaThrottlerStorage(ctx.prisma);
    for (let i = 0; i < 3; i++) await a.increment('k-shared', 60_000, 5, 0, 'default');
    for (let i = 0; i < 2; i++) await b.increment('k-shared', 60_000, 5, 0, 'default');
    const sixth = await a.increment('k-shared', 60_000, 5, 0, 'default');
    expect(sixth).toMatchObject({ totalHits: 6, isBlocked: true });
    expect(sixth.timeToBlockExpire).toBeGreaterThan(0);
  });

  it('starts a fresh window once the old one has expired', async () => {
    const store = new PrismaThrottlerStorage(ctx.prisma);
    for (let i = 0; i < 4; i++) await store.increment('k-expiry', 60_000, 3, 0, 'default');
    await ctx.prisma.rateLimit.update({ where: { key: 'default:k-expiry' }, data: { resetAt: new Date(Date.now() - 1000) } });
    const fresh = await store.increment('k-expiry', 60_000, 3, 0, 'default');
    expect(fresh).toMatchObject({ totalHits: 1, isBlocked: false });
  });

  it('falls back to in-memory counting if the database call fails', async () => {
    const broken = { $queryRaw: async () => { throw new Error('db down'); } } as never;
    const store = new PrismaThrottlerStorage(broken);
    const r1 = await store.increment('k-fallback', 60_000, 1, 0, 'default');
    const r2 = await store.increment('k-fallback', 60_000, 1, 0, 'default');
    expect(r1.isBlocked).toBe(false);
    expect(r2.isBlocked).toBe(true);
  });
});
