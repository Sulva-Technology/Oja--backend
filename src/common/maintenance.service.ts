import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

/** Keeps short-lived security tables from growing forever. */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);
  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purge() {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    try {
      await this.prisma.rateLimit.deleteMany({ where: { resetAt: { lt: now } } });
      const [tokens, resets, idem] = await Promise.all([
        this.prisma.refreshToken.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: weekAgo } }] } }),
        this.prisma.passwordReset.deleteMany({ where: { OR: [{ expiresAt: { lt: weekAgo } }, { usedAt: { lt: weekAgo } }] } }),
        this.prisma.paymentIdempotency.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } }),
      ]);
      this.logger.log(`Purged ${tokens.count} refresh tokens, ${resets.count} reset tokens, ${idem.count} idempotency keys`);
    } catch (e) {
      this.logger.error(`Purge failed: ${(e as Error).message}`);
    }
  }
}
