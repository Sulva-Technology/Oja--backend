import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, Transaction } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { commissionFor, dec, toKobo } from '../common/money';
import { bookingInclude } from '../bookings/booking.select';
import { AdminTier } from '../auth/auth.types';
import {
  GatewayRejectedError,
  PAYMENT_PROVIDER,
  PaymentProvider,
} from './providers/payment-provider';
import { assertEmailVerified } from '../common/email-verified';

export type ReleaseActor =
  | { kind: 'buyer'; userId: string }
  | { kind: 'admin'; userId: string; tier?: AdminTier }
  | { kind: 'system' };

const FINANCE_TIERS: AdminTier[] = ['super_admin', 'finance'];

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ─── Charge: buyer pays into escrow ──────────────────────────────────────

  async initialize(buyerId: string, bookingId: string) {
    await assertEmailVerified(this.prisma, buyerId);
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { service: true, buyer: { select: { email: true } } },
    });
    if (!booking || booking.buyerId !== buyerId) throw new NotFoundException('Booking not found');
    if (booking.status !== 'accepted') throw new BadRequestException('The worker must accept the booking before you can pay');
    if (booking.escrowStatus !== 'unpaid') throw new ConflictException('This booking has already been paid');

    const commission = commissionFor(booking.price, booking.service.commissionRate);
    const reference = `ch_${randomUUID()}`;
    const tx = await this.prisma.transaction.create({
      data: { bookingId, type: 'charge', amount: booking.price, commission, status: 'pending', payoutStatus: 'n/a', reference },
    });

    try {
      const init = await this.provider.initialize({
        email: booking.buyer.email,
        amountKobo: toKobo(booking.price),
        reference,
        callbackUrl: `${this.config.urls.buyer}/bookings?pay=${reference}&booking=${bookingId}`,
        metadata: { bookingId, buyerId },
      });
      return { authorizationUrl: init.authorizationUrl, reference, amount: booking.price, currency: 'NGN' };
    } catch (e) {
      await this.prisma.transaction.update({ where: { id: tx.id }, data: { status: 'failed', failureReason: (e as Error).message.slice(0, 300) } });
      this.logger.error(`Payment initialise failed for booking ${bookingId}: ${(e as Error).message}`);
      throw new BadGatewayException('Payment service is unavailable. Please try again shortly.');
    }
  }

  /** Called when the buyer returns from the gateway; the webhook may not have landed yet. */
  async verifyCharge(buyerId: string, reference: string) {
    const tx = await this.prisma.transaction.findUnique({ where: { reference }, include: { booking: { select: { buyerId: true, id: true } } } });
    if (!tx || tx.type !== 'charge' || tx.booking.buyerId !== buyerId) throw new NotFoundException('Payment not found');

    if (tx.status === 'pending') {
      let verified;
      try {
        verified = await this.provider.verify(reference);
      } catch {
        throw new BadGatewayException('Could not confirm the payment yet. If you were charged, it will be applied automatically.');
      }
      if (verified.status === 'success') await this.handleChargeSuccess(reference, verified.amountKobo, verified.currency);
      else if (verified.status === 'failed') await this.prisma.transaction.updateMany({ where: { id: tx.id, status: 'pending' }, data: { status: 'failed', failureReason: 'payment_failed' } });
    }
    const [fresh, booking] = await Promise.all([
      this.prisma.transaction.findUniqueOrThrow({ where: { id: tx.id }, select: { status: true } }),
      this.prisma.booking.findUniqueOrThrow({ where: { id: tx.booking.id }, include: bookingInclude }),
    ]);
    return { paymentStatus: fresh.status, booking };
  }

  /**
   * Idempotent: webhook + verify-redirect + reconciliation job may all call
   * this for the same payment, and exactly one of them will move the money state.
   */
  async handleChargeSuccess(reference: string, amountKobo: number, currency: string) {
    const tx = await this.prisma.transaction.findUnique({ where: { reference } });
    if (!tx || tx.type !== 'charge') {
      this.logger.warn(`charge.success for unknown reference ${reference}`);
      return { handled: false };
    }
    if (tx.status === 'success') return { handled: true, alreadyApplied: true };

    if (currency !== 'NGN' || amountKobo !== toKobo(tx.amount)) {
      this.logger.error(`AMOUNT MISMATCH on ${reference}: paid ${amountKobo} ${currency}, expected ${toKobo(tx.amount)} NGN — NOT crediting escrow`);
      await this.prisma.transaction.updateMany({ where: { id: tx.id, status: 'pending' }, data: { status: 'failed', failureReason: `amount_mismatch:${amountKobo}${currency}` } });
      return { handled: false, reason: 'amount_mismatch' };
    }

    const outcome = await this.prisma.$transaction(async (db) => {
      const claimed = await db.transaction.updateMany({ where: { id: tx.id, status: 'pending' }, data: { status: 'success' } });
      if (claimed.count !== 1) return 'already' as const;
      const held = await db.booking.updateMany({
        where: { id: tx.bookingId, escrowStatus: 'unpaid', status: 'accepted' },
        data: { escrowStatus: 'held', paidAt: new Date(), commission: tx.commission },
      });
      return held.count === 1 ? ('held' as const) : ('orphan' as const);
    });

    if (outcome === 'held') {
      const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: tx.bookingId }, select: { workerId: true, price: true } });
      this.notifications.notify(booking.workerId, 'payment_received', 'Payment secured in escrow', [
        `The buyer has paid ₦${booking.price.toFixed(2)} into escrow for your booking.`,
        'You can start the job now. You are paid as soon as the buyer confirms completion.',
      ], '/jobs');
    } else if (outcome === 'orphan') {
      // Money arrived but the booking can no longer hold it (cancelled, or paid twice). Give it back.
      this.logger.warn(`Charge ${reference} cannot be applied to booking ${tx.bookingId}; refunding`);
      const refund = await this.createRefundRecord(tx, 'Payment could not be applied to the booking');
      await this.executeRefund(refund.id);
    }
    return { handled: true, outcome };
  }

  // ─── Release: pay the worker ─────────────────────────────────────────────

  async release(bookingId: string, actor: ReleaseActor) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, include: { worker: { select: { workerProfile: true } } } });
    if (!booking) throw new NotFoundException('Booking not found');

    let allowedFrom: string[];
    if (actor.kind === 'buyer') {
      if (booking.buyerId !== actor.userId) throw new NotFoundException('Booking not found');
      allowedFrom = ['delivered'];
    } else if (actor.kind === 'admin') {
      if (!actor.tier || !FINANCE_TIERS.includes(actor.tier)) throw new ForbiddenException('Only finance or super admins can release funds');
      allowedFrom = ['delivered', 'disputed'];
    } else {
      const cutoff = Date.now() - this.config.booking.autoReleaseHours * 3_600_000;
      if (!booking.deliveredAt || booking.deliveredAt.getTime() > cutoff) throw new ConflictException('Auto-release window has not elapsed');
      allowedFrom = ['delivered'];
    }

    if (booking.escrowStatus === 'released') return this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingInclude }); // idempotent

    const profile = booking.worker.workerProfile;
    const payoutAmount = dec(booking.price).minus(booking.commission);
    const payout = await this.prisma.$transaction(async (db) => {
      const claimed = await db.booking.updateMany({
        where: { id: bookingId, escrowStatus: 'held', status: { in: allowedFrom } },
        data: { escrowStatus: 'released', status: 'completed', completedAt: new Date() },
      });
      if (claimed.count !== 1) throw new ConflictException('This booking is not eligible for release (it must be paid and marked delivered)');
      await db.workerProfile.updateMany({ where: { userId: booking.workerId }, data: { completedJobs: { increment: 1 } } });
      // A referral converts when the referred person completes their first job (as buyer or worker).
      await db.referral.updateMany({ where: { referredUserId: { in: [booking.buyerId, booking.workerId] }, status: 'pending' }, data: { status: 'completed' } });
      return db.transaction.create({
        data: {
          bookingId,
          type: 'payout',
          amount: payoutAmount,
          commission: booking.commission,
          status: 'pending',
          payoutStatus: profile?.paystackRecipientCode ? 'pending' : 'awaiting_bank',
          reference: `po_${randomUUID()}`,
        },
      });
    });

    this.notifications.notify(booking.workerId, 'payment_released', 'Your payment has been released', [
      `₦${payoutAmount.toFixed(2)} has been released for your completed job.`,
      profile?.paystackRecipientCode ? 'It is on its way to your bank account.' : 'Add your bank account in the app so we can send it to you.',
    ], '/earnings');

    if (profile?.paystackRecipientCode) await this.executePayout(payout.id).catch((e) => this.logger.error(`Immediate payout attempt failed: ${(e as Error).message}`));
    return this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingInclude });
  }

  // ─── Refund: return escrow to the buyer ──────────────────────────────────

  async refundEscrow(bookingId: string, reason: string) {
    const refundTx = await this.prisma.$transaction(async (db) => {
      const claimed = await db.booking.updateMany({
        where: { id: bookingId, escrowStatus: 'held', status: { in: ['accepted', 'delivered', 'disputed'] } },
        data: { escrowStatus: 'refunded', status: 'cancelled', cancelReason: reason.slice(0, 500) },
      });
      if (claimed.count !== 1) throw new ConflictException('There are no escrowed funds to refund for this booking');
      const charge = await db.transaction.findFirst({ where: { bookingId, type: 'charge', status: 'success' }, orderBy: { createdAt: 'desc' } });
      if (!charge) throw new ConflictException('No successful payment found for this booking');
      return db.transaction.create({
        data: { bookingId, type: 'refund', amount: charge.amount, status: 'pending', payoutStatus: 'n/a', reference: `rf_${randomUUID()}`, failureReason: null },
      });
    });
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { buyerId: true, price: true } });
    this.notifications.notify(booking.buyerId, 'refund_issued', 'Your refund is on its way', [
      `₦${booking.price.toFixed(2)} is being refunded to your original payment method.`,
      `Reason: ${reason}`,
    ], '/bookings');
    await this.executeRefund(refundTx.id);
    return this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingInclude });
  }

  private createRefundRecord(charge: Transaction, reason: string) {
    return this.prisma.transaction.create({
      data: { bookingId: charge.bookingId, type: 'refund', amount: charge.amount, status: 'pending', payoutStatus: 'n/a', reference: `rf_${randomUUID()}`, failureReason: reason.slice(0, 200) },
    });
  }

  async executeRefund(refundTxId: string) {
    const refund = await this.prisma.transaction.findUnique({ where: { id: refundTxId } });
    if (!refund || refund.type !== 'refund' || refund.status !== 'pending' || refund.gatewayRef) return;
    const charge = await this.prisma.transaction.findFirst({ where: { bookingId: refund.bookingId, type: 'charge', status: 'success' }, orderBy: { createdAt: 'desc' } });
    if (!charge) return;
    try {
      const r = await this.provider.refund({ reference: charge.reference, amountKobo: toKobo(refund.amount), note: 'Oja escrow refund' });
      await this.prisma.transaction.update({ where: { id: refund.id }, data: { gatewayRef: r.refundId ?? 'requested', status: r.status === 'processed' ? 'success' : 'pending', failureReason: null } });
    } catch (e) {
      if (e instanceof GatewayRejectedError) {
        this.logger.error(`Refund ${refund.id} rejected by gateway: ${e.message}`);
        await this.prisma.transaction.update({ where: { id: refund.id }, data: { status: 'failed', failureReason: e.message.slice(0, 300) } });
      } else {
        // Unknown outcome: leave pending; the reconciler retries.
        this.logger.warn(`Refund ${refund.id} gateway call inconclusive: ${(e as Error).message}`);
      }
    }
  }

  // ─── Payout: send the worker's share to their bank ───────────────────────

  async executePayout(payoutTxId: string) {
    const p = await this.prisma.transaction.findUnique({
      where: { id: payoutTxId },
      include: { booking: { select: { id: true, workerId: true, worker: { select: { workerProfile: { select: { paystackRecipientCode: true } } } } } } },
    });
    if (!p || p.type !== 'payout' || !['pending', 'awaiting_bank'].includes(p.payoutStatus)) return;

    const recipient = p.booking.worker.workerProfile?.paystackRecipientCode;
    if (!recipient) {
      if (p.payoutStatus !== 'awaiting_bank') await this.prisma.transaction.update({ where: { id: p.id }, data: { payoutStatus: 'awaiting_bank' } });
      return;
    }

    const claimed = await this.prisma.transaction.updateMany({ where: { id: p.id, payoutStatus: { in: ['pending', 'awaiting_bank'] } }, data: { payoutStatus: 'processing' } });
    if (claimed.count !== 1) return; // someone else is on it

    try {
      // Resolve ambiguity from a previous inconclusive attempt before sending money again.
      const existing = await this.provider.verifyTransfer(p.reference);
      const result = existing ?? (await this.provider.transfer({ amountKobo: toKobo(p.amount), recipientCode: recipient, reference: p.reference, reason: `Oja booking ${p.booking.id.slice(0, 8)}` }));
      await this.applyTransferResult(p.id, result.status, result.transferCode, result.failureReason);
    } catch (e) {
      if (e instanceof GatewayRejectedError) {
        this.logger.error(`Payout ${p.id} rejected: ${e.message}`);
        await this.prisma.transaction.update({ where: { id: p.id }, data: { payoutStatus: 'failed', status: 'failed', failureReason: e.message.slice(0, 300) } });
      } else {
        this.logger.warn(`Payout ${p.id} inconclusive, will reconcile: ${(e as Error).message}`);
        await this.prisma.transaction.update({ where: { id: p.id }, data: { payoutStatus: 'pending' } }); // same reference → verifyTransfer next time
      }
    }
  }

  private async applyTransferResult(txId: string, status: 'success' | 'pending' | 'failed', transferCode?: string, failureReason?: string) {
    if (status === 'success') {
      await this.prisma.transaction.update({ where: { id: txId }, data: { payoutStatus: 'paid', status: 'success', gatewayRef: transferCode, failureReason: null } });
    } else if (status === 'failed') {
      await this.prisma.transaction.update({ where: { id: txId }, data: { payoutStatus: 'failed', status: 'failed', gatewayRef: transferCode, failureReason: failureReason ?? 'transfer_failed' } });
    } else {
      await this.prisma.transaction.update({ where: { id: txId }, data: { payoutStatus: 'processing', gatewayRef: transferCode } });
    }
  }

  /** Admin retry of a failed payout/refund. A failed transfer's reference is burned at the gateway, so mint a new one. */
  async retryTransaction(txId: string) {
    const tx = await this.prisma.transaction.findUnique({ where: { id: txId } });
    if (!tx) throw new NotFoundException('Transaction not found');
    if (tx.type === 'payout') {
      if (tx.payoutStatus !== 'failed') throw new ConflictException('Only failed payouts can be retried');
      await this.prisma.transaction.update({ where: { id: tx.id }, data: { payoutStatus: 'pending', status: 'pending', failureReason: null, reference: `po_${randomUUID()}` } });
      await this.executePayout(tx.id);
    } else if (tx.type === 'refund') {
      if (tx.status !== 'failed') throw new ConflictException('Only failed refunds can be retried');
      await this.prisma.transaction.update({ where: { id: tx.id }, data: { status: 'pending', failureReason: null, gatewayRef: null } });
      await this.executeRefund(tx.id);
    } else {
      throw new BadRequestException('Charges cannot be retried');
    }
    return this.prisma.transaction.findUniqueOrThrow({ where: { id: txId } });
  }

  // ─── Webhooks ────────────────────────────────────────────────────────────

  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
    if (!rawBody || !this.provider.verifyWebhookSignature(rawBody, signature)) throw new UnauthorizedException('Invalid webhook signature');
    let event: { event: string; data: Record<string, any> };
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Malformed webhook body');
    }
    const { data } = event;

    switch (event.event) {
      case 'charge.success':
        await this.handleChargeSuccess(data.reference, Number(data.amount), String(data.currency ?? 'NGN'));
        break;
      case 'transfer.success': {
        const tx = await this.prisma.transaction.findUnique({ where: { reference: data.reference } });
        if (tx?.type === 'payout') await this.applyTransferResult(tx.id, 'success', data.transfer_code);
        break;
      }
      case 'transfer.failed':
      case 'transfer.reversed': {
        const tx = await this.prisma.transaction.findUnique({ where: { reference: data.reference } });
        if (tx?.type === 'payout') await this.applyTransferResult(tx.id, 'failed', data.transfer_code, data.reason ?? event.event);
        break;
      }
      case 'refund.processed':
      case 'refund.failed': {
        const charge = await this.prisma.transaction.findUnique({ where: { reference: data.transaction_reference } });
        if (charge) {
          await this.prisma.transaction.updateMany({
            where: { bookingId: charge.bookingId, type: 'refund', status: 'pending' },
            data: event.event === 'refund.processed' ? { status: 'success' } : { status: 'failed', failureReason: 'gateway_refund_failed' },
          });
        }
        break;
      }
      default:
        break; // acknowledge events we don't act on so the gateway stops retrying
    }
    return { received: true };
  }

  // ─── Reads ───────────────────────────────────────────────────────────────

  async earnings(workerId: string) {
    const [held, payouts, profile] = await Promise.all([
      this.prisma.booking.findMany({ where: { workerId, escrowStatus: 'held' }, select: { price: true, commission: true } }),
      this.prisma.transaction.findMany({
        where: { type: 'payout', booking: { workerId } },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, amount: true, commission: true, payoutStatus: true, failureReason: true, createdAt: true, updatedAt: true, booking: { select: { id: true, service: { select: { name: true } }, buyer: { select: { name: true } } } } },
      }),
      this.prisma.workerProfile.findUnique({ where: { userId: workerId }, select: { bankName: true, accountName: true, accountNumberLast4: true, paystackRecipientCode: true, completedJobs: true } }),
    ]);
    const sum = (rows: { amount: Prisma.Decimal }[]) => rows.reduce((a, r) => a.plus(r.amount), dec(0));
    return {
      inEscrow: held.reduce((a, b) => a.plus(dec(b.price).minus(b.commission)), dec(0)),
      pendingPayout: sum(payouts.filter((p) => ['pending', 'processing', 'awaiting_bank'].includes(p.payoutStatus))),
      paidOut: sum(payouts.filter((p) => p.payoutStatus === 'paid')),
      failedPayouts: payouts.filter((p) => p.payoutStatus === 'failed').length,
      completedJobs: profile?.completedJobs ?? 0,
      bank: profile?.paystackRecipientCode ? { bankName: profile.bankName, accountName: profile.accountName, last4: profile.accountNumberLast4 } : null,
      payouts,
    };
  }
}
