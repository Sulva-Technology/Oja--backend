import {
  BadRequestException, ConflictException, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown,
} from '@nestjs/common';
import { Booking, BookingStatus, EscrowStatus, Prisma } from '@prisma/client';
import { dollars } from '../common/people';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { PaymentProvider } from './provider';

const HOUR = 3_600_000;
const CHECKOUT_MINUTES = 40; // Stripe needs at least 30
const STALE_CLAIM_MS = 10 * 60_000;
const SWEEP_MS = 60_000;

export const commissionOf = (cents: number, bps: number) => Math.round((cents * bps) / 10_000);

export interface Settlement {
  /** The booking must still be in one of these states, otherwise nothing happens. */
  from: BookingStatus[];
  status: BookingStatus;
  /** How much of the price goes back to the buyer. The rest, less commission, goes to the worker. */
  refundCents: number;
  /** The bank already took the refund back through a chargeback, so there is nothing to send. */
  refundTakenByBank?: boolean;
  data?: Prisma.BookingUncheckedUpdateManyInput;
  also?: (tx: Tx) => Promise<unknown>;
}

/**
 * The only place that moves money.
 *
 * Every decision is one database transaction that changes the booking and records what is owed. Paying
 * out happens after that, and is retried until it succeeds, so no crash or outage can lose money, and
 * two requests at once can never pay twice.
 */
@Injectable()
export class EscrowService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(EscrowService.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    private prisma: PrismaService,
    private provider: PaymentProvider,
    private notifications: NotificationsService,
  ) {}

  onApplicationBootstrap() {
    if (config.isTest) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
  }

  onApplicationShutdown() {
    clearInterval(this.timer);
  }

  // --- Money in -------------------------------------------------------------------------------

  newPaymentDeadline() {
    return new Date(Date.now() + CHECKOUT_MINUTES * 60_000);
  }

  /** Returns the address of the payment page for a booking that is waiting to be paid. */
  async checkout(bookingId: string): Promise<string> {
    const booking = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { payment: true, buyer: { select: { email: true } } },
    });
    if (booking.status !== 'awaiting_payment' || booking.paymentExpiresAt! < new Date()) {
      throw new ConflictException('This booking can no longer be paid. Please book again.');
    }
    if (booking.payment?.checkoutUrl) return booking.payment.checkoutUrl;

    const payment = await this.prisma.payment.upsert({
      where: { bookingId },
      update: {},
      create: { bookingId, amountCents: booking.priceCents },
    });
    // Stripe refuses checkouts that close in under 30 minutes, so give a late retry a fresh window.
    let expiresAt = booking.paymentExpiresAt!;
    if (expiresAt.getTime() - Date.now() < 32 * 60_000) {
      expiresAt = this.newPaymentDeadline();
      await this.prisma.booking.update({ where: { id: bookingId }, data: { paymentExpiresAt: expiresAt } });
    }
    const { sessionId, url } = await this.provider.createCheckout({
      paymentId: payment.id,
      bookingId,
      attempt: Math.floor(expiresAt.getTime() / 1000),
      amountCents: booking.priceCents,
      title: booking.title,
      buyerEmail: booking.buyer.email,
      successUrl: `${config.marketplaceUrl}/bookings?paid=${bookingId}`,
      cancelUrl: `${config.marketplaceUrl}/bookings?unpaid=${bookingId}`,
      expiresAt,
    });
    await this.prisma.payment.update({ where: { id: payment.id }, data: { sessionId, checkoutUrl: url } });
    return url;
  }

  /** Asks the provider what happened to a checkout and records it. Safe to call any number of times. */
  async syncCheckout(sessionId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { sessionId } });
    if (!payment || payment.status === 'succeeded') return;
    const state = await this.provider.getCheckout(sessionId);

    if (state.status === 'paid') {
      if (state.amountCents !== payment.amountCents) {
        this.logger.error(`Payment ${payment.id} expected ${payment.amountCents} but received ${state.amountCents}`);
        return;
      }
      await this.recordPayment(payment.id, payment.bookingId, state.paymentIntentId!, state.chargeId ?? null);
    } else if (state.status === 'expired') {
      await this.expireBooking(payment.bookingId);
    }
  }

  private async recordPayment(paymentId: string, bookingId: string, paymentIntentId: string, chargeId: string | null) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, status: { not: 'succeeded' } },
        data: { status: 'succeeded', paymentIntentId, chargeId, paidAt: new Date() },
      });
      if (!claimed.count) return null;

      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: { application: true },
      });
      const fromJob = booking.application;
      const funded = await tx.booking.updateMany({
        where: { id: bookingId, status: 'awaiting_payment' },
        data: {
          escrowStatus: 'held',
          // A worker who applied for the job has already said yes.
          status: fromJob ? 'accepted' : 'pending',
          acceptedAt: fromJob ? new Date() : null,
        },
      });
      if (!funded.count) {
        // Paid just after the booking was cancelled: send all of it back.
        await tx.booking.update({ where: { id: bookingId }, data: { escrowStatus: 'refunded' } });
        await tx.refund.create({ data: { bookingId, amountCents: booking.priceCents } });
        return { booking, late: true };
      }
      if (fromJob) {
        await tx.job.update({ where: { id: fromJob.jobId }, data: { status: 'assigned' } });
        await tx.jobApplication.updateMany({
          where: { jobId: fromJob.jobId, id: { not: fromJob.id }, status: 'pending' },
          data: { status: 'rejected' },
        });
      }
      return { booking, late: false };
    });
    if (!outcome) return;

    const { booking, late } = outcome;
    if (late) {
      await this.payOutstanding(bookingId);
      await this.notifications.notify(booking.buyerId, {
        type: 'payments',
        title: 'Your payment is being refunded',
        body: `"${booking.title}" had already been cancelled when your payment arrived, so we are returning ${dollars(booking.priceCents)}.`,
        link: '/bookings',
      });
      return;
    }
    await Promise.all([
      this.notifications.notify(booking.buyerId, {
        type: 'payments',
        title: `Payment received: ${dollars(booking.priceCents)}`,
        body: `Oja is holding your payment for "${booking.title}". It goes to the worker once you approve the finished job.`,
        link: '/bookings',
      }),
      this.notifications.notify(booking.workerId, {
        type: 'bookings',
        title: booking.application ? 'You got the job' : 'New booking request',
        body: booking.application
          ? `Your offer for "${booking.title}" was accepted and paid for. The address is in your job details.`
          : `"${booking.title}" is paid and waiting for you to accept.`,
        link: '/jobs',
      }),
    ]);
  }

  private async expireBooking(bookingId: string) {
    await this.prisma.$transaction(async (tx) => {
      const done = await tx.booking.updateMany({
        where: { id: bookingId, status: 'awaiting_payment' },
        data: { status: 'cancelled', cancelReason: 'Not paid in time' },
      });
      if (!done.count) return;
      await tx.payment.updateMany({ where: { bookingId, status: 'pending' }, data: { status: 'expired' } });
      await this.reopenApplication(tx, bookingId);
    });
  }

  private async reopenApplication(tx: Tx, bookingId: string) {
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (booking.applicationId) {
      await tx.jobApplication.updateMany({
        where: { id: booking.applicationId, status: 'accepted' },
        data: { status: 'pending' },
      });
    }
  }

  /** The buyer walks away before paying. */
  async cancelUnpaid(booking: Booking) {
    const payment = await this.prisma.payment.findUnique({ where: { bookingId: booking.id } });
    if (payment?.sessionId) {
      try {
        await this.provider.expireCheckout(payment.sessionId);
      } catch {
        // Paid in the meantime, or already expired: find out which.
        await this.syncCheckout(payment.sessionId);
        const now = await this.prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
        if (now.escrowStatus !== 'unpaid') {
          throw new ConflictException('This booking was just paid. Refresh and cancel it from there.');
        }
      }
    }
    await this.expireBooking(booking.id);
  }

  // --- Money out ------------------------------------------------------------------------------

  /** Ends the hold on a booking's money. Throws if someone else settled or changed it first. */
  async settle(bookingId: string, s: Settlement): Promise<Booking> {
    const booking = await this.prisma.$transaction(async (tx) => {
      const current = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
      const { refundCents } = s;
      if (!Number.isInteger(refundCents) || refundCents < 0 || refundCents > current.priceCents) {
        throw new BadRequestException('The refund must be between zero and the price of the job');
      }
      const toWorker = current.priceCents - refundCents;
      const escrowStatus: EscrowStatus = refundCents === 0 ? 'released' : toWorker === 0 ? 'refunded' : 'split';

      const claimed = await tx.booking.updateMany({
        where: { id: bookingId, escrowStatus: 'held', status: { in: s.from } },
        data: { ...s.data, status: s.status, escrowStatus, autoReleaseAt: null },
      });
      if (!claimed.count) throw new ConflictException('This booking has already changed. Refresh and try again.');

      if (refundCents > 0) {
        await tx.refund.create({
          data: {
            bookingId,
            amountCents: refundCents,
            ...(s.refundTakenByBank ? { status: 'done', providerRef: 'chargeback', doneAt: new Date() } : {}),
          },
        });
      }
      if (toWorker > 0) {
        const commissionCents = commissionOf(toWorker, current.commissionBps);
        await tx.payout.create({
          data: { bookingId, workerId: current.workerId, amountCents: toWorker - commissionCents, commissionCents },
        });
      }
      if (s.status === 'completed') {
        await tx.workerProfile.update({ where: { userId: current.workerId }, data: { completedJobs: { increment: 1 } } });
        await tx.referral.updateMany({
          where: { referredId: { in: [current.buyerId, current.workerId] }, completedAt: null },
          data: { completedAt: new Date() },
        });
      }
      await s.also?.(tx);
      return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
    });
    await this.payOutstanding(bookingId);
    return booking;
  }

  /** Sends whatever a booking owes right now. Anything that fails is retried by the sweep. */
  private async payOutstanding(bookingId: string) {
    const [refund, payout] = await Promise.all([
      this.prisma.refund.findUnique({ where: { bookingId } }),
      this.prisma.payout.findUnique({ where: { bookingId } }),
    ]);
    if (refund) await this.sendRefund(refund.id);
    if (payout) await this.sendPayout(payout.id);
  }

  /** One process at a time may send a given refund or payout. */
  private claimable() {
    return {
      OR: [
        { status: 'pending' as const },
        { status: 'processing' as const, claimedAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) } },
      ],
    };
  }

  private static readonly claim = {
    status: 'processing' as const,
    attempts: { increment: 1 },
  };

  async sendRefund(id: string) {
    const claimed = await this.prisma.refund.updateMany({
      where: { id, ...this.claimable() },
      data: { ...EscrowService.claim, claimedAt: new Date() },
    });
    if (!claimed.count) return;
    const refund = await this.prisma.refund.findUniqueOrThrow({
      where: { id },
      include: { booking: { include: { payment: true } } },
    });
    try {
      const { ref } = await this.provider.refund({
        refundId: id,
        bookingId: refund.bookingId,
        attempt: refund.attempts,
        amountCents: refund.amountCents,
        paymentIntentId: refund.booking.payment!.paymentIntentId!,
      });
      await this.prisma.refund.update({
        where: { id },
        data: { status: 'done', providerRef: ref, doneAt: new Date(), lastError: null },
      });
    } catch (e) {
      const message = (e as Error).message;
      this.logger.error(`Refund ${id} attempt ${refund.attempts} failed: ${message}`);
      await this.prisma.refund.update({ where: { id }, data: { status: 'pending', lastError: message.slice(0, 500) } });
    }
  }

  async sendPayout(id: string) {
    const claimed = await this.prisma.payout.updateMany({
      where: { id, ...this.claimable() },
      data: { ...EscrowService.claim, claimedAt: new Date() },
    });
    if (!claimed.count) return;
    const payout = await this.prisma.payout.findUniqueOrThrow({
      where: { id },
      include: { worker: { include: { workerProfile: true } }, booking: { include: { payment: true } } },
    });
    const profile = payout.worker.workerProfile;
    if (!profile?.payoutAccountId || !profile.payoutsEnabled) {
      await this.prisma.payout.update({
        where: { id },
        data: { status: 'blocked', lastError: 'The worker has not finished payout setup' },
      });
      // Setup may have finished between the read above and this write.
      const latest = await this.prisma.workerProfile.findUnique({ where: { userId: payout.workerId } });
      if (latest?.payoutsEnabled) return this.unblockPayouts(payout.workerId);
      if (payout.attempts === 1) {
        await this.notifications.notify(payout.workerId, {
          type: 'payments',
          title: `Set up payouts to receive ${dollars(payout.amountCents)}`,
          body: 'Your money is ready. Add your bank details and we will send it right away.',
          link: '/earnings',
        });
      }
      return;
    }
    try {
      const { ref } = await this.provider.transfer({
        payoutId: id,
        bookingId: payout.bookingId,
        attempt: payout.attempts,
        amountCents: payout.amountCents,
        accountId: profile.payoutAccountId,
        chargeId: payout.booking.payment?.chargeId ?? null,
      });
      await this.prisma.payout.update({
        where: { id },
        data: { status: 'done', providerRef: ref, doneAt: new Date(), lastError: null },
      });
      await this.notifications.notify(payout.workerId, {
        type: 'payments',
        title: `${dollars(payout.amountCents)} is on its way`,
        body: `We sent your payment for "${payout.booking.title}". Banks usually take 1 to 3 business days.`,
        link: '/earnings',
      });
    } catch (e) {
      const message = (e as Error).message;
      this.logger.error(`Payout ${id} attempt ${payout.attempts} failed: ${message}`);
      await this.prisma.payout.update({ where: { id }, data: { status: 'pending', lastError: message.slice(0, 500) } });
    }
  }

  // --- Worker payout accounts -----------------------------------------------------------------

  async onboardingUrl(worker: { id: string; email: string }) {
    const profile = await this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: worker.id } });
    let accountId = profile.payoutAccountId;
    if (!accountId) {
      accountId = await this.provider.createAccount(worker);
      await this.prisma.workerProfile.update({ where: { userId: worker.id }, data: { payoutAccountId: accountId } });
    }
    return this.provider.accountOnboardingUrl(accountId, `${config.workerUrl}/earnings?setup=done`);
  }

  async dashboardUrl(workerId: string) {
    const profile = await this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } });
    if (!profile.payoutAccountId || !profile.payoutsEnabled) throw new ConflictException('Finish payout setup first');
    return this.provider.accountDashboardUrl(profile.payoutAccountId);
  }

  async refreshAccount(workerId: string) {
    const profile = await this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } });
    if (!profile.payoutAccountId) return { payoutsEnabled: false };
    const ready = await this.provider.accountReady(profile.payoutAccountId);
    await this.setPayoutsEnabled(profile.payoutAccountId, ready);
    return { payoutsEnabled: ready };
  }

  async setPayoutsEnabled(accountId: string, payoutsEnabled: boolean) {
    const profile = await this.prisma.workerProfile.findUnique({ where: { payoutAccountId: accountId } });
    if (!profile) return;
    await this.prisma.workerProfile.update({ where: { userId: profile.userId }, data: { payoutsEnabled } });
    if (payoutsEnabled) await this.unblockPayouts(profile.userId);
  }

  private async unblockPayouts(workerId: string) {
    const blocked = await this.prisma.payout.findMany({ where: { workerId, status: 'blocked' }, select: { id: true } });
    for (const { id } of blocked) {
      const freed = await this.prisma.payout.updateMany({ where: { id, status: 'blocked' }, data: { status: 'pending' } });
      if (freed.count) await this.sendPayout(id);
    }
  }

  // --- Chargebacks ----------------------------------------------------------------------------

  /** The buyer's bank pulled the money back. Freeze the job so the worker is not paid from Oja's pocket. */
  async chargeback(paymentIntentId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { paymentIntentId }, include: { booking: true } });
    if (!payment) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.booking.updateMany({
        where: { id: payment.bookingId, escrowStatus: 'held' },
        data: { status: 'disputed', autoReleaseAt: null },
      });
      await tx.dispute.upsert({
        where: { bookingId: payment.bookingId },
        update: { chargeback: true },
        create: { bookingId: payment.bookingId, category: 'chargeback', chargeback: true },
      });
    });
    const admins = await this.prisma.user.findMany({
      where: { role: 'admin', status: 'active', adminProfile: { tier: { in: ['super_admin', 'finance'] } } },
      select: { id: true },
    });
    for (const admin of admins) {
      await this.notifications.notify(admin.id, {
        type: 'payments',
        title: 'A buyer disputed a charge with their bank',
        body: `${dollars(payment.amountCents)} for "${payment.booking.title}". Answer it in Stripe before the deadline.`,
        link: '/disputes',
      });
    }
  }

  // --- Background work ------------------------------------------------------------------------

  /** Runs every minute. Each step tolerates other servers doing the same thing at the same time. */
  async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.sweepUnpaid();
      await this.sweepUnanswered();
      await this.sweepAutoRelease();
      await this.sweepTransfers();
      await this.prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    } catch (e) {
      this.logger.error(`Sweep failed: ${(e as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private async each<T>(items: T[], work: (item: T) => Promise<unknown>) {
    for (const item of items) {
      try {
        await work(item);
      } catch (e) {
        this.logger.warn(`Sweep item skipped: ${(e as Error).message}`);
      }
    }
  }

  private async sweepUnpaid() {
    const late = await this.prisma.booking.findMany({
      where: { status: 'awaiting_payment', paymentExpiresAt: { lt: new Date() } },
      include: { payment: true },
      take: 100,
    });
    await this.each(late, async (b) => {
      if (b.payment?.sessionId) {
        await this.syncCheckout(b.payment.sessionId);
        const now = await this.prisma.booking.findUniqueOrThrow({ where: { id: b.id } });
        if (now.status !== 'awaiting_payment') return;
      }
      await this.cancelUnpaid(b);
    });
  }

  /** A paid request the worker never answered goes back to the buyer when its time arrives. */
  private async sweepUnanswered() {
    const missed = await this.prisma.booking.findMany({
      where: { status: 'pending', escrowStatus: 'held', scheduledAt: { lt: new Date() } },
      take: 100,
    });
    await this.each(missed, async (b) => {
      await this.settle(b.id, {
        from: ['pending'], status: 'cancelled', refundCents: b.priceCents,
        data: { cancelReason: 'The worker did not respond in time' },
      });
      await this.notifications.notify(b.buyerId, {
        type: 'bookings',
        title: 'Your booking was not answered',
        body: `The worker did not respond to "${b.title}" in time, so we are refunding ${dollars(b.priceCents)}.`,
        link: '/bookings',
      });
    });
  }

  private async sweepAutoRelease() {
    const due = await this.prisma.booking.findMany({
      where: { status: 'delivered', escrowStatus: 'held', autoReleaseAt: { lt: new Date() } },
      take: 100,
    });
    await this.each(due, async (b) => {
      await this.settle(b.id, {
        from: ['delivered'], status: 'completed', refundCents: 0, data: { completedAt: new Date() },
      });
      await this.notifications.notify(b.buyerId, {
        type: 'payments',
        title: 'Payment released',
        body: `The approval period for "${b.title}" ended, so the worker has been paid. You can still leave a review.`,
        link: '/bookings',
      });
    });
  }

  private async sweepTransfers() {
    // Wait longer after each failure: 1, 2, 4 ... minutes, up to 6 hours.
    const ready = (row: { attempts: number; claimedAt: Date | null }) =>
      !row.claimedAt || Date.now() - row.claimedAt.getTime() > Math.min(2 ** (row.attempts - 1) * 60_000, 6 * HOUR);
    const [refunds, payouts] = await Promise.all([
      this.prisma.refund.findMany({ where: this.claimable(), take: 200, orderBy: { claimedAt: 'asc' } }),
      this.prisma.payout.findMany({ where: this.claimable(), take: 200, orderBy: { claimedAt: 'asc' } }),
    ]);
    await this.each(refunds.filter(ready), (r) => this.sendRefund(r.id));
    await this.each(payouts.filter(ready), (p) => this.sendPayout(p.id));
  }

  autoReleaseAt() {
    return new Date(Date.now() + config.autoReleaseHours * HOUR);
  }
}
