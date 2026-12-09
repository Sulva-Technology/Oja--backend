import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from './payments.service';
import { PAYMENT_PROVIDER, PaymentProvider } from './providers/payment-provider';
import { APP_CONFIG, AppConfig } from '../config/config';

/**
 * Background reconciliation. Every step is safe to run concurrently on several
 * instances because each state change is a guarded atomic update.
 */
@Injectable()
export class PaymentsScheduler {
  private readonly logger = new Logger(PaymentsScheduler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcile() {
    await this.safely('charges', () => this.reconcileCharges());
    await this.safely('payouts', () => this.retryPayouts());
    await this.safely('refunds', () => this.retryRefunds());
    await this.safely('auto-release', () => this.autoRelease());
  }

  /** Buyer paid but we never heard back (closed the tab, webhook lost): ask the gateway. */
  async reconcileCharges() {
    const stuck = await this.prisma.transaction.findMany({
      where: { type: 'charge', status: 'pending', createdAt: { lt: new Date(Date.now() - 3 * 60_000), gt: new Date(Date.now() - 48 * 3_600_000) } },
      take: 50,
    });
    for (const tx of stuck) {
      try {
        const v = await this.provider.verify(tx.reference);
        if (v.status === 'success') await this.payments.handleChargeSuccess(tx.reference, v.amountKobo, v.currency);
        else if (v.status === 'failed') await this.prisma.transaction.updateMany({ where: { id: tx.id, status: 'pending' }, data: { status: 'failed', failureReason: 'abandoned' } });
      } catch (e) {
        this.logger.warn(`reconcile charge ${tx.reference}: ${(e as Error).message}`);
      }
    }
  }

  async retryPayouts() {
    const due = await this.prisma.transaction.findMany({
      where: {
        type: 'payout',
        OR: [
          { payoutStatus: 'pending', updatedAt: { lt: new Date(Date.now() - 60_000) } },
          { payoutStatus: 'awaiting_bank', booking: { worker: { workerProfile: { paystackRecipientCode: { not: null } } } } },
          { payoutStatus: 'processing', updatedAt: { lt: new Date(Date.now() - 30 * 60_000) } }, // sync lost transfer.* webhooks
        ],
      },
      take: 50,
    });
    for (const p of due) {
      if (p.payoutStatus === 'processing') {
        // Flip back so executePayout re-verifies with the gateway (never re-sends: verifyTransfer runs first).
        await this.prisma.transaction.updateMany({ where: { id: p.id, payoutStatus: 'processing' }, data: { payoutStatus: 'pending' } });
      }
      await this.payments.executePayout(p.id);
    }
  }

  async retryRefunds() {
    const due = await this.prisma.transaction.findMany({
      where: { type: 'refund', status: 'pending', gatewayRef: null, updatedAt: { lt: new Date(Date.now() - 2 * 60_000) } },
      take: 50,
    });
    for (const r of due) await this.payments.executeRefund(r.id);
  }

  /** Buyer went quiet after delivery: pay the worker after the grace period. Disputed bookings are never auto-released. */
  async autoRelease() {
    const cutoff = new Date(Date.now() - this.config.booking.autoReleaseHours * 3_600_000);
    const due = await this.prisma.booking.findMany({
      where: { status: 'delivered', escrowStatus: 'held', deliveredAt: { lt: cutoff } },
      select: { id: true },
      take: 50,
    });
    for (const b of due) {
      try {
        await this.payments.release(b.id, { kind: 'system' });
        this.logger.log(`Auto-released booking ${b.id}`);
      } catch (e) {
        this.logger.warn(`auto-release ${b.id}: ${(e as Error).message}`);
      }
    }
  }

  private async safely(name: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      this.logger.error(`Scheduler step "${name}" failed: ${(e as Error).message}`);
    }
  }
}
