import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { commissionFor } from '../common/money';
import { AuthUser } from '../auth/auth.types';
import { bookingInclude } from './booking.select';
import { BookingActor, BookingStatus, canTransition } from './booking-state';
import { CreateBookingDto, CreateReviewDto } from './dto/booking.dto';

@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(buyerId: string, dto: CreateBookingDto) {
    const scheduled = new Date(dto.scheduledDate);
    if (scheduled.getTime() < Date.now() - 5 * 60_000) throw new BadRequestException('The scheduled date must be in the future');
    const { minAmount, maxAmount } = this.config.booking;
    if (dto.price < minAmount || dto.price > maxAmount) {
      throw new BadRequestException(`Price must be between ₦${minAmount.toLocaleString('en-NG')} and ₦${maxAmount.toLocaleString('en-NG')}`);
    }

    const [worker, category, block] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: dto.workerId, role: 'worker', deletedAt: null, suspendedAt: null },
        select: { id: true, name: true, workerProfile: { select: { verificationStatus: true, categories: { select: { id: true } } } } },
      }),
      this.prisma.serviceCategory.findFirst({ where: { id: dto.serviceId, active: true } }),
      this.prisma.block.findFirst({
        where: { OR: [{ blockerId: buyerId, blockedId: dto.workerId }, { blockerId: dto.workerId, blockedId: buyerId }] },
        select: { id: true },
      }),
    ]);
    if (!worker || worker.workerProfile?.verificationStatus !== 'approved') throw new NotFoundException('Worker not found or not available');
    if (!category) throw new BadRequestException('Unknown or inactive service category');
    if (block) throw new BadRequestException('You cannot book this worker');
    const offered = worker.workerProfile.categories;
    if (offered.length && !offered.some((c) => c.id === category.id)) throw new BadRequestException('This worker does not offer that service');

    const booking = await this.prisma.booking.create({
      data: {
        buyerId,
        workerId: dto.workerId,
        serviceId: dto.serviceId,
        scheduledDate: scheduled,
        price: dto.price,
        commission: commissionFor(dto.price, category.commissionRate),
        notes: dto.notes,
        address: dto.address,
      },
      include: bookingInclude,
    });
    this.notifications.notify(dto.workerId, 'booking_requested', 'New booking request', [
      `You have a new ${category.name} request for ₦${dto.price.toLocaleString('en-NG')} on ${scheduled.toDateString()}.`,
      'Accept it in the app so the buyer can pay into escrow.',
    ], '/jobs');
    return booking;
  }

  findByBuyer(buyerId: string) {
    return this.prisma.booking.findMany({
      where: { buyerId, deletedAt: null },
      include: { ...bookingInclude, disputes: { select: { id: true, status: true } }, reviews: { select: { reviewerRole: true, rating: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  findByWorker(workerId: string) {
    return this.prisma.booking.findMany({
      where: { workerId, deletedAt: null },
      include: { ...bookingInclude, disputes: { select: { id: true, status: true } }, reviews: { select: { reviewerRole: true, rating: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async findOne(id: string, user: AuthUser) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, deletedAt: null },
      include: { ...bookingInclude, disputes: true, reviews: true },
    });
    const allowed = booking && (user.role === 'admin' || booking.buyerId === user.userId || booking.workerId === user.userId);
    if (!allowed) throw new NotFoundException('Booking not found'); // 404, not 403: don't confirm the id exists
    return booking;
  }

  /** Resolve the caller's side of a booking; non-participants get a 404. */
  private async load(id: string, userId: string) {
    const booking = await this.prisma.booking.findFirst({ where: { id, deletedAt: null } });
    if (!booking || (booking.buyerId !== userId && booking.workerId !== userId)) throw new NotFoundException('Booking not found');
    const actor: BookingActor = booking.buyerId === userId ? 'buyer' : 'worker';
    return { booking, actor };
  }

  async updateStatus(id: string, requested: string, user: AuthUser, reason?: string) {
    if (user.role === 'admin') throw new ForbiddenException('Admins resolve bookings through disputes');
    const { booking, actor } = await this.load(id, user.userId);

    // The worker app historically sent "completed" for "I finished the job": that means delivered.
    const to = (actor === 'worker' && requested === 'completed' ? 'delivered' : requested) as BookingStatus;

    if (to === 'disputed') throw new BadRequestException('Open a dispute with POST /bookings/:id/dispute and describe the problem');
    if (!canTransition(booking.status, to, actor)) {
      throw new BadRequestException(`A ${actor} cannot move a booking from "${booking.status}" to "${to}"`);
    }
    const counterpart = actor === 'buyer' ? booking.workerId : booking.buyerId;

    switch (to) {
      case 'accepted': {
        await this.guarded(id, { status: 'pending' }, { status: 'accepted' });
        this.notifications.notify(booking.buyerId, 'booking_accepted', 'Your booking was accepted', ['The worker accepted your booking. Pay into escrow to confirm it — you only release the money when the job is done.'], '/bookings');
        break;
      }
      case 'delivered': {
        await this.guarded(id, { status: 'accepted', escrowStatus: 'held' }, { status: 'delivered', deliveredAt: new Date() }, 'The buyer must pay into escrow before the job can be marked as done');
        this.notifications.notify(booking.buyerId, 'work_delivered', 'Your job is marked as done', [`Please confirm and release payment. If you do nothing, payment is released automatically after ${this.config.booking.autoReleaseHours} hours. If something is wrong, open a dispute.`], '/bookings');
        break;
      }
      case 'completed':
        return this.payments.release(id, { kind: 'buyer', userId: user.userId });
      case 'cancelled': {
        if (booking.escrowStatus === 'held') {
          if (actor === 'buyer') throw new BadRequestException('This booking is already paid. Open a dispute and our team will review a refund.');
          return this.payments.refundEscrow(id, reason || 'Cancelled by the worker');
        }
        await this.guarded(id, { status: { in: ['pending', 'accepted'] }, escrowStatus: 'unpaid' }, { status: 'cancelled', cancelReason: reason?.slice(0, 500) });
        this.notifications.notify(counterpart, 'booking_cancelled', 'A booking was cancelled', [reason ? `Reason: ${reason}` : 'The booking was cancelled.'], actor === 'buyer' ? '/jobs' : '/bookings');
        break;
      }
    }
    return this.prisma.booking.findUniqueOrThrow({ where: { id }, include: bookingInclude });
  }

  /** Atomic compare-and-set: the update only applies if the booking is still in the state we validated against. */
  private async guarded(id: string, where: Record<string, unknown>, data: Record<string, unknown>, message = 'The booking changed in the meantime. Refresh and try again.') {
    const r = await this.prisma.booking.updateMany({ where: { id, ...where }, data });
    if (r.count !== 1) throw new ConflictException(message);
  }

  async review(id: string, user: AuthUser, dto: CreateReviewDto) {
    const { booking, actor } = await this.load(id, user.userId);
    if (booking.status !== 'completed') throw new BadRequestException('You can review a booking once it is completed');
    const reviewedUserId = actor === 'buyer' ? booking.workerId : booking.buyerId;
    try {
      await this.prisma.$transaction(async (db) => {
        await db.review.create({ data: { bookingId: id, rating: dto.rating, comment: dto.comment, reviewerRole: actor } });
        if (actor === 'buyer') {
          const p = await db.workerProfile.findUniqueOrThrow({ where: { userId: reviewedUserId }, select: { ratingAvg: true, ratingCount: true } });
          const count = p.ratingCount + 1;
          await db.workerProfile.update({ where: { userId: reviewedUserId }, data: { ratingCount: count, ratingAvg: (p.ratingAvg * p.ratingCount + dto.rating) / count } });
        }
      });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('You have already reviewed this booking');
      throw e;
    }
    return { message: 'Thanks for your review' };
  }
}
