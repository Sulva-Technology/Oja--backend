import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { counterpartSelect } from '../common/selects';
import { ResolveDisputeDto } from './dto/booking.dto';

@Injectable()
export class DisputesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** Freezes the escrow: a disputed booking can't be auto-released or confirmed until an admin rules. */
  async open(bookingId: string, user: AuthUser, reason: string) {
    const booking = await this.prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
    if (!booking || (booking.buyerId !== user.userId && booking.workerId !== user.userId)) throw new NotFoundException('Booking not found');
    if (booking.escrowStatus !== 'held') throw new BadRequestException('Only paid bookings that are in progress can be disputed');

    const dispute = await this.prisma.$transaction(async (db) => {
      const claimed = await db.booking.updateMany({ where: { id: bookingId, escrowStatus: 'held', status: { in: ['accepted', 'delivered'] } }, data: { status: 'disputed' } });
      if (claimed.count !== 1) throw new ConflictException('This booking can no longer be disputed');
      return db.dispute.create({ data: { bookingId, openedById: user.userId, reason } });
    });
    const other = booking.buyerId === user.userId ? booking.workerId : booking.buyerId;
    this.notifications.notify(other, 'dispute_opened', 'A dispute was opened on your booking', ['Payment is frozen while our team reviews. We may contact you for details.'], booking.buyerId === other ? '/bookings' : '/jobs');
    return dispute;
  }

  // ─── Admin ───────────────────────────────────────────────────────────────

  list(status?: string) {
    return this.prisma.dispute.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        openedBy: { select: { ...counterpartSelect, role: true } },
        booking: { select: { id: true, price: true, commission: true, status: true, escrowStatus: true, scheduledDate: true, service: { select: { name: true } }, buyer: { select: counterpartSelect }, worker: { select: counterpartSelect } } },
      },
    });
  }

  async resolve(disputeId: string, admin: AuthUser, dto: ResolveDisputeDto) {
    if (admin.tier !== 'super_admin' && admin.tier !== 'finance') throw new ForbiddenException('Only finance or super admins can resolve disputes (it moves money)');
    const dispute = await this.prisma.dispute.findUnique({ where: { id: disputeId }, include: { booking: true } });
    if (!dispute) throw new NotFoundException('Dispute not found');
    if (dispute.status !== 'open') throw new ConflictException('This dispute is already resolved');

    const target = dto.resolution === 'release' ? 'released' : 'refunded';
    try {
      if (dto.resolution === 'release') await this.payments.release(dispute.bookingId, { kind: 'admin', userId: admin.userId, tier: admin.tier });
      else await this.payments.refundEscrow(dispute.bookingId, `Dispute resolved in buyer's favour: ${dto.note}`);
    } catch (e) {
      // Money already moved on a previous (partially failed) attempt → just finish closing the dispute.
      const now = await this.prisma.booking.findUniqueOrThrow({ where: { id: dispute.bookingId }, select: { escrowStatus: true } });
      if (!(e instanceof ConflictException && now.escrowStatus === target)) throw e;
    }

    const closed = await this.prisma.dispute.updateMany({
      where: { id: disputeId, status: 'open' },
      data: { status: 'resolved', resolution: dto.resolution, resolutionNote: dto.note, resolvedById: admin.userId, resolvedAt: new Date() },
    });
    if (closed.count === 1) {
      await this.audit.record(admin.userId, 'dispute.resolve', 'dispute', disputeId, { resolution: dto.resolution, bookingId: dispute.bookingId, note: dto.note });
      for (const uid of [dispute.booking.buyerId, dispute.booking.workerId]) {
        this.notifications.notify(uid, 'dispute_resolved', 'Your dispute has been resolved', [dto.resolution === 'release' ? 'Our team ruled in favour of the worker; payment has been released.' : 'Our team ruled in favour of the buyer; the money is being refunded.', `Note from our team: ${dto.note}`]);
      }
    }
    return this.prisma.dispute.findUniqueOrThrow({ where: { id: disputeId } });
  }
}
