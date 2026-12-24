import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Booking, BookingStatus, Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/guards';
import { dollars, personSelect, toPerson, toPublicPerson } from '../common/people';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';
import { commissionOf, EscrowService } from '../payments/escrow.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateBookingDto, DisputeDto, ReviewDto } from './bookings.dto';

const HOUR = 3_600_000;
const FREE_CANCEL_HOURS = 24;
const DEFAULT_HOURS = 2; // assumed length of a fixed-price job when checking for clashes

const withDetails = {
  buyer: { select: { ...personSelect, phone: true } },
  worker: { select: { ...personSelect, phone: true } },
  category: { select: { id: true, name: true } },
  reviews: true,
  refund: true,
  payout: true,
  dispute: {
    include: { messages: { orderBy: { createdAt: 'asc' }, include: { author: { select: { ...personSelect, role: true } } } } },
  },
} satisfies Prisma.BookingInclude;

type Detailed = Prisma.BookingGetPayload<{ include: typeof withDetails }>;

/** Throws unless the appointment is between one hour and one year away. */
export function requireBookableTime(when: Date) {
  const ahead = when.getTime() - Date.now();
  if (ahead < HOUR) throw new BadRequestException('Choose a time at least one hour from now');
  if (ahead > 365 * 24 * HOUR) throw new BadRequestException('Choose a time within the next year');
}

@Injectable()
export class BookingsService {
  constructor(
    private prisma: PrismaService,
    private escrow: EscrowService,
    private notifications: NotificationsService,
  ) {}

  // --- Reading --------------------------------------------------------------------------------

  private view(b: Detailed, me: string) {
    const isWorker = b.workerId === me;
    const committed = Boolean(b.acceptedAt);
    const commissionCents = commissionOf(b.priceCents, b.commissionBps);
    const other = isWorker ? b.buyer : b.worker;
    const active = committed && ['accepted', 'delivered', 'disputed'].includes(b.status);
    const mine = b.reviews.find((r) => r.authorId === me);
    const untilStart = b.scheduledAt.getTime() - Date.now();
    return {
      id: b.id,
      title: b.title,
      notes: b.notes,
      category: b.category,
      status: b.status,
      escrowStatus: b.escrowStatus,
      scheduledAt: b.scheduledAt,
      hours: b.hours,
      priceCents: b.priceCents,
      ...(isWorker ? { commissionCents, workerCents: b.payout?.amountCents ?? b.priceCents - commissionCents } : {}),
      refund: b.refund && { amountCents: b.refund.amountCents, status: b.refund.status === 'done' ? 'done' : 'pending' },
      // The worker sees the street address only after committing to the job.
      addressLine: isWorker && !committed ? null : b.addressLine,
      city: b.city,
      state: b.state,
      zip: b.zip,
      other: { ...(committed ? toPerson(other) : toPublicPerson(other)), phone: active ? other.phone : null },
      createdAt: b.createdAt,
      acceptedAt: b.acceptedAt,
      deliveredAt: b.deliveredAt,
      autoReleaseAt: b.autoReleaseAt,
      completedAt: b.completedAt,
      paymentExpiresAt: b.status === 'awaiting_payment' ? b.paymentExpiresAt : null,
      cancelReason: b.cancelReason,
      canCancel: isWorker
        ? b.status === 'accepted'
        : b.status === 'awaiting_payment' || b.status === 'pending' ||
          (b.status === 'accepted' && untilStart >= FREE_CANCEL_HOURS * HOUR),
      canDeliver: isWorker && b.status === 'accepted' && untilStart <= 0,
      canDispute: ['accepted', 'delivered'].includes(b.status),
      canReview: !mine && this.reviewable(b),
      myReview: mine && { rating: mine.rating, comment: mine.comment },
      dispute: b.dispute && {
        id: b.dispute.id,
        category: b.dispute.category,
        status: b.dispute.status,
        outcome: b.dispute.outcome,
        refundCents: b.dispute.refundCents,
        resolution: b.dispute.resolution,
        createdAt: b.dispute.createdAt,
        messages: b.dispute.messages.map((m) => ({
          id: m.id,
          content: m.content,
          createdAt: m.createdAt,
          author: m.author?.role === 'admin' || !m.author ? 'Oja Support' : m.author.name,
          mine: m.authorId === me,
        })),
      },
    };
  }

  private reviewable(b: { status: BookingStatus; dispute?: { status: string } | null }) {
    return b.status === 'completed' || b.dispute?.status === 'resolved';
  }

  async list(user: AuthUser) {
    const rows = await this.prisma.booking.findMany({
      where: user.role === 'worker'
        // Workers never see bookings that were not paid for.
        ? { workerId: user.id, escrowStatus: { not: 'unpaid' } }
        : { buyerId: user.id },
      include: withDetails,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((b) => this.view(b, user.id));
  }

  async get(id: string, me: string) {
    const b = await this.prisma.booking.findFirst({
      where: { id, OR: [{ buyerId: me }, { workerId: me, escrowStatus: { not: 'unpaid' } }] },
      include: withDetails,
    });
    if (!b) throw new NotFoundException('Booking not found');
    return this.view(b, me);
  }

  private async own(id: string, me: string, side: 'buyer' | 'worker' | 'either'): Promise<Booking> {
    const b = await this.prisma.booking.findUnique({ where: { id } });
    const isBuyer = b?.buyerId === me && side !== 'worker';
    const isWorker = b?.workerId === me && side !== 'buyer' && b.escrowStatus !== 'unpaid';
    if (!b || (!isBuyer && !isWorker)) throw new NotFoundException('Booking not found');
    return b;
  }

  // --- Creating and paying --------------------------------------------------------------------

  async requireNotBlocked(a: string, b: string) {
    const block = await this.prisma.block.findFirst({
      where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    });
    if (block) throw new BadRequestException('You cannot book or message this person');
  }

  private async clashes(workerId: string, start: Date, hours: number | null, ignoreId?: string) {
    const end = new Date(start.getTime() + (hours ?? DEFAULT_HOURS) * HOUR);
    const off = await this.prisma.timeOff.count({
      where: { workerId, startsAt: { lt: end }, endsAt: { gt: start } },
    });
    if (off) return true;
    const nearby = await this.prisma.booking.findMany({
      where: {
        workerId, status: 'accepted', id: { not: ignoreId },
        scheduledAt: { lt: end, gt: new Date(start.getTime() - 80 * HOUR) },
      },
      select: { scheduledAt: true, hours: true },
    });
    return nearby.some((b) => b.scheduledAt.getTime() + (b.hours ?? DEFAULT_HOURS) * HOUR > start.getTime());
  }

  async create(buyerId: string, dto: CreateBookingDto) {
    requireBookableTime(dto.scheduledAt);
    const service = await this.prisma.workerService.findFirst({
      where: {
        id: dto.serviceId, active: true, category: { active: true },
        worker: { isAvailable: true, verificationStatus: 'approved', user: { status: 'active' } },
      },
      include: { category: true },
    });
    if (!service) throw new NotFoundException('This service is not available right now');
    await this.requireNotBlocked(buyerId, service.workerId);
    if (service.unit === 'hour' && !dto.hours) throw new BadRequestException('Choose how many hours you need');

    const hours = service.unit === 'hour' ? dto.hours! : null;
    if (await this.clashes(service.workerId, dto.scheduledAt, hours)) {
      throw new ConflictException('The worker is not free at that time. Please choose another.');
    }
    const unpaid = await this.prisma.booking.count({ where: { buyerId, status: 'awaiting_payment' } });
    if (unpaid >= 5) throw new ConflictException('Pay for or cancel your other unpaid bookings first');

    // The price always comes from the listing, never from the browser.
    const booking = await this.prisma.booking.create({
      data: {
        buyerId,
        workerId: service.workerId,
        categoryId: service.categoryId,
        serviceId: service.id,
        title: service.title,
        notes: dto.notes || null,
        addressLine: dto.addressLine, city: dto.city, state: dto.state, zip: dto.zip,
        scheduledAt: dto.scheduledAt,
        hours,
        priceCents: Math.round(service.priceCents * (hours ?? 1)),
        commissionBps: service.category.commissionBps,
        paymentExpiresAt: this.escrow.newPaymentDeadline(),
      },
    });
    return { bookingId: booking.id, checkoutUrl: await this.escrow.checkout(booking.id) };
  }

  async checkout(id: string, me: string) {
    await this.own(id, me, 'buyer');
    return { checkoutUrl: await this.escrow.checkout(id) };
  }

  /** Called when the buyer comes back from the payment page, in case the webhook is slow. */
  async sync(id: string, me: string) {
    await this.own(id, me, 'buyer');
    const payment = await this.prisma.payment.findUnique({ where: { bookingId: id } });
    if (payment?.sessionId) await this.escrow.syncCheckout(payment.sessionId);
    return this.get(id, me);
  }

  // --- Worker actions -------------------------------------------------------------------------

  async accept(id: string, me: string) {
    const b = await this.own(id, me, 'worker');
    if (b.status !== 'pending') throw new ConflictException('This request can no longer be accepted');
    if (await this.clashes(me, b.scheduledAt, b.hours, id)) {
      throw new ConflictException('You already have a job or time off then');
    }
    const done = await this.prisma.booking.updateMany({
      where: { id, status: 'pending', escrowStatus: 'held' },
      data: { status: 'accepted', acceptedAt: new Date() },
    });
    if (!done.count) throw new ConflictException('This request can no longer be accepted');
    await this.notifications.notify(b.buyerId, {
      type: 'bookings',
      title: 'Your booking is confirmed',
      body: `The worker accepted "${b.title}".`,
      link: '/bookings',
    });
    return this.get(id, me);
  }

  async decline(id: string, me: string) {
    const b = await this.own(id, me, 'worker');
    await this.escrow.settle(id, { from: ['pending'], status: 'declined', refundCents: b.priceCents });
    await this.notifications.notify(b.buyerId, {
      type: 'bookings',
      title: 'The worker cannot take your booking',
      body: `"${b.title}" was declined. We are refunding ${dollars(b.priceCents)}.`,
      link: '/bookings',
    });
    return this.get(id, me);
  }

  async deliver(id: string, me: string) {
    const b = await this.own(id, me, 'worker');
    if (b.scheduledAt > new Date()) throw new ConflictException('You can mark the job done once its start time has passed');
    const done = await this.prisma.booking.updateMany({
      where: { id, status: 'accepted', escrowStatus: 'held' },
      data: { status: 'delivered', deliveredAt: new Date(), autoReleaseAt: this.escrow.autoReleaseAt() },
    });
    if (!done.count) throw new ConflictException('This job cannot be marked done');
    await this.notifications.notify(b.buyerId, {
      type: 'bookings',
      title: 'Your job is done. Please check it.',
      body: `The worker finished "${b.title}". Approve it to release the payment, or report a problem within ${config.autoReleaseHours} hours. After that the payment is released automatically.`,
      link: '/bookings',
    });
    return this.get(id, me);
  }

  // --- Buyer actions --------------------------------------------------------------------------

  async approve(id: string, me: string) {
    const b = await this.own(id, me, 'buyer');
    await this.escrow.settle(id, {
      from: ['accepted', 'delivered'], status: 'completed', refundCents: 0, data: { completedAt: new Date() },
    });
    await this.notifications.notify(b.workerId, {
      type: 'bookings', title: 'Job approved', body: `The buyer approved "${b.title}".`, link: '/earnings',
    });
    return this.get(id, me);
  }

  async cancel(id: string, me: string, reason?: string) {
    const b = await this.own(id, me, 'either');
    const byWorker = b.workerId === me;

    if (b.status === 'awaiting_payment') {
      await this.escrow.cancelUnpaid(b);
      return this.get(id, me);
    }
    if (byWorker && b.status === 'pending') return this.decline(id, me);
    if (!byWorker && b.status === 'accepted' && b.scheduledAt.getTime() - Date.now() < FREE_CANCEL_HOURS * HOUR) {
      throw new ConflictException(
        `Confirmed bookings can be cancelled up to ${FREE_CANCEL_HOURS} hours before they start. If something is wrong, report a problem instead.`,
      );
    }
    await this.escrow.settle(id, {
      from: byWorker ? ['accepted'] : ['pending', 'accepted'],
      status: 'cancelled',
      refundCents: b.priceCents,
      data: { cancelReason: reason || (byWorker ? 'Cancelled by the worker' : 'Cancelled by the buyer') },
      also: async (tx) => {
        if (!b.applicationId) return;
        // Put the job back on the board when its worker drops out; close it when the buyer does.
        const app = await tx.jobApplication.update({ where: { id: b.applicationId }, data: { status: 'withdrawn' } });
        await tx.job.update({
          where: { id: app.jobId },
          data: { status: byWorker && b.scheduledAt > new Date() ? 'open' : 'closed' },
        });
      },
    });
    await this.notifications.notify(byWorker ? b.buyerId : b.workerId, {
      type: 'bookings',
      title: 'Booking cancelled',
      body: byWorker
        ? `The worker cancelled "${b.title}". We are refunding ${dollars(b.priceCents)}.`
        : `The buyer cancelled "${b.title}".`,
      link: byWorker ? '/bookings' : '/jobs',
    });
    return this.get(id, me);
  }

  // --- Problems -------------------------------------------------------------------------------

  async dispute(id: string, me: string, dto: DisputeDto) {
    const b = await this.own(id, me, 'either');
    await this.prisma.$transaction(async (tx) => {
      const done = await tx.booking.updateMany({
        where: { id, status: { in: ['accepted', 'delivered'] }, escrowStatus: 'held' },
        data: { status: 'disputed', autoReleaseAt: null },
      });
      if (!done.count) throw new ConflictException('A problem can no longer be reported for this booking');
      await tx.dispute.create({
        data: {
          bookingId: id, openedById: me, category: dto.category,
          messages: { create: { authorId: me, content: dto.details } },
        },
      });
    });
    await this.notifications.notify(b.buyerId === me ? b.workerId : b.buyerId, {
      type: 'bookings',
      title: 'A problem was reported',
      body: `There is a dispute about "${b.title}". The payment stays on hold while our team reviews it. Please add your side.`,
      link: b.buyerId === me ? '/jobs' : '/bookings',
    });
    return this.get(id, me);
  }

  async disputeMessage(id: string, me: string, content: string) {
    const b = await this.own(id, me, 'either');
    const dispute = await this.prisma.dispute.findUnique({ where: { bookingId: id } });
    if (!dispute || dispute.status === 'resolved') throw new ConflictException('This dispute is closed');
    await this.prisma.disputeMessage.create({ data: { disputeId: dispute.id, authorId: me, content } });
    await this.notifications.notify(b.buyerId === me ? b.workerId : b.buyerId, {
      type: 'bookings', title: 'New reply in your dispute', body: `About "${b.title}".`,
      link: b.buyerId === me ? '/jobs' : '/bookings',
    });
    return this.get(id, me);
  }

  // --- Reviews --------------------------------------------------------------------------------

  async review(id: string, me: string, dto: ReviewDto) {
    await this.own(id, me, 'either');
    const b = await this.prisma.booking.findUniqueOrThrow({ where: { id }, include: { dispute: true } });
    if (!this.reviewable(b)) throw new ConflictException('You can leave a review once the job is finished');
    const subjectId = b.buyerId === me ? b.workerId : b.buyerId;
    try {
      await this.prisma.review.create({
        data: { bookingId: id, authorId: me, subjectId, rating: dto.rating, comment: dto.comment || null },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('You have already reviewed this job');
      }
      throw e;
    }
    await this.refreshRating(subjectId);
    await this.notifications.notify(subjectId, {
      type: 'bookings', title: `New ${dto.rating}-star review`, body: `For "${b.title}".`,
      link: subjectId === b.workerId ? '/profile' : '/bookings',
    });
    return this.get(id, me);
  }

  async refreshRating(workerId: string) {
    const r = await this.prisma.review.aggregate({
      where: { subjectId: workerId, removedAt: null }, _avg: { rating: true }, _count: true,
    });
    await this.prisma.workerProfile.updateMany({
      where: { userId: workerId },
      data: { ratingAvg: r._avg.rating ?? 0, ratingCount: r._count },
    });
  }
}
