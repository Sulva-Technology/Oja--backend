import { Logger } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { ThrottlerStorageService } from '@nestjs/throttler';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Fixed-window rate-limit counters in Postgres.
 *
 * The in-memory default resets on every deploy and is per-instance, so with N
 * replicas an attacker effectively gets N times the budget. One atomic upsert
 * per request keeps the counter exact under concurrency and shared by all
 * instances, with no extra infrastructure (no Redis) to run.
 *
 * If the database call fails we fall back to a per-process counter rather than
 * failing open entirely or taking the API down with it.
 */
export class PrismaThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(PrismaThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();

  constructor(private readonly prisma: PrismaService) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const dbKey = `${throttlerName}:${key}`;
    try {
      const rows = await this.prisma.$queryRaw<{ hits: number; ms: number }[]>`
        INSERT INTO "RateLimit" ("key", "hits", "resetAt")
        VALUES (${dbKey}, 1, now() + (${ttl}::int * interval '1 millisecond'))
        ON CONFLICT ("key") DO UPDATE SET
          "hits"    = CASE WHEN "RateLimit"."resetAt" <= now() THEN 1 ELSE "RateLimit"."hits" + 1 END,
          "resetAt" = CASE WHEN "RateLimit"."resetAt" <= now() THEN now() + (${ttl}::int * interval '1 millisecond') ELSE "RateLimit"."resetAt" END
        RETURNING "hits", (EXTRACT(EPOCH FROM ("resetAt" - now())) * 1000)::int AS "ms"`;
      const hits = rows[0].hits;
      const msLeft = Math.max(0, rows[0].ms);
      const isBlocked = hits > limit;
      return {
        totalHits: hits,
        timeToExpire: Math.ceil(msLeft / 1000),
        isBlocked,
        // The window itself is the block: once over the limit, wait for it to reset.
        timeToBlockExpire: isBlocked ? Math.ceil(Math.max(msLeft, blockDuration) / 1000) : 0,
      };
    } catch (e) {
      this.logger.error(`Rate-limit store unavailable, using in-memory counters: ${(e as Error).message}`);
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}
