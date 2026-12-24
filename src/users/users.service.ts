import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import type { AuthUser } from '../auth/guards';
import { randomToken } from '../common/crypto';
import { personSelect, toPerson } from '../common/people';
import { FilesService } from '../files/files.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReportDto, UpdateMeDto } from './users.dto';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService, private auth: AuthService, private files: FilesService) {}

  async me(userId: string) {
    const u = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { workerProfile: true, adminProfile: true, _count: { select: { referralsMade: true } } },
    });
    const [spent, held, completed, referralsCompleted] = await Promise.all([
      this.prisma.booking.aggregate({
        where: { buyerId: userId, escrowStatus: { in: ['released', 'split'] } },
        _sum: { priceCents: true },
      }),
      this.prisma.booking.aggregate({ where: { buyerId: userId, escrowStatus: 'held' }, _sum: { priceCents: true } }),
      this.prisma.booking.count({ where: { buyerId: userId, status: 'completed' } }),
      this.prisma.referral.count({ where: { referrerId: userId, completedAt: { not: null } } }),
    ]);
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      phone: u.phone,
      role: u.role,
      avatarFileId: u.avatarFileId,
      addressLine: u.addressLine,
      city: u.city,
      state: u.state,
      zip: u.zip,
      emailVerified: Boolean(u.emailVerifiedAt),
      twoFactorEnabled: u.twoFactorEnabled,
      createdAt: u.createdAt,
      adminTier: u.adminProfile?.tier,
      verificationStatus: u.workerProfile?.verificationStatus,
      referrals: { code: u.referralCode, invited: u._count.referralsMade, completed: referralsCompleted },
      buyerStats: {
        heldCents: held._sum.priceCents ?? 0,
        spentCents: spent._sum.priceCents ?? 0,
        completedJobs: completed,
      },
    };
  }

  async update(userId: string, dto: UpdateMeDto) {
    if (dto.avatarFileId) await this.files.requireOwn(dto.avatarFileId, userId, 'avatar');
    const before = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await this.prisma.user.update({ where: { id: userId }, data: { ...dto } });
    if (dto.avatarFileId && before.avatarFileId !== dto.avatarFileId) {
      await this.files.remove(before.avatarFileId, userId);
    }
    return this.me(userId);
  }

  // --- Safety ---------------------------------------------------------------------------------

  private async requireOther(me: string, otherId: string) {
    if (me === otherId) throw new BadRequestException('You cannot do this to your own account');
    const other = await this.prisma.user.findUnique({ where: { id: otherId }, select: { id: true } });
    if (!other) throw new NotFoundException('Person not found');
  }

  async report(me: string, otherId: string, dto: ReportDto) {
    await this.requireOther(me, otherId);
    const open = await this.prisma.report.count({
      where: { reporterId: me, reportedId: otherId, status: 'pending' },
    });
    if (open >= 3) throw new ConflictException('We already have your reports about this person');
    await this.prisma.report.create({ data: { ...dto, reporterId: me, reportedId: otherId } });
    return { message: 'Thank you. Our team will review this.' };
  }

  async block(me: string, otherId: string) {
    await this.requireOther(me, otherId);
    await this.prisma.block.upsert({
      where: { blockerId_blockedId: { blockerId: me, blockedId: otherId } },
      update: {},
      create: { blockerId: me, blockedId: otherId },
    });
    return { message: 'Blocked' };
  }

  async unblock(me: string, otherId: string) {
    await this.prisma.block.deleteMany({ where: { blockerId: me, blockedId: otherId } });
    return { message: 'Unblocked' };
  }

  async blocked(me: string) {
    const rows = await this.prisma.block.findMany({ where: { blockerId: me }, include: { blocked: { select: personSelect } } });
    return rows.map((r) => toPerson(r.blocked));
  }

  // --- Account --------------------------------------------------------------------------------

  async exportData(userId: string) {
    const [profile, bookings, messages, reviews, jobs, applications, notifications] = await Promise.all([
      this.me(userId),
      this.prisma.booking.findMany({ where: { OR: [{ buyerId: userId }, { workerId: userId }] } }),
      this.prisma.message.findMany({
        where: { conversation: { OR: [{ buyerId: userId }, { workerId: userId }] } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.review.findMany({ where: { OR: [{ authorId: userId }, { subjectId: userId }] } }),
      this.prisma.job.findMany({ where: { buyerId: userId } }),
      this.prisma.jobApplication.findMany({ where: { workerId: userId } }),
      this.prisma.notification.findMany({ where: { userId } }),
    ]);
    const mine = bookings.map((b) => {
      // A worker's export must not reveal the address of a job they never took on.
      const hidden = b.workerId === userId && !b.acceptedAt;
      return hidden ? { ...b, addressLine: null } : b;
    });
    return { exportedAt: new Date(), profile, bookings: mine, messages, reviews, jobs, applications, notifications };
  }

  /** Accounts with money or work in progress stay open until it is settled. */
  private async requireSettled(userId: string) {
    const [active, owed] = await Promise.all([
      this.prisma.booking.count({
        where: {
          OR: [{ buyerId: userId }, { workerId: userId }],
          status: { in: ['awaiting_payment', 'pending', 'accepted', 'delivered', 'disputed'] },
        },
      }),
      this.prisma.payout.count({ where: { workerId: userId, status: { not: 'done' } } }),
    ]);
    if (active) throw new ConflictException('You still have bookings in progress. Finish or cancel them first.');
    if (owed) throw new ConflictException('You still have money on the way. Wait for it to arrive first.');
  }

  async deactivate(userId: string) {
    await this.requireSettled(userId);
    await this.prisma.user.update({ where: { id: userId }, data: { status: 'deactivated' } });
    await this.auth.endOtherSessions(userId);
    return { message: 'Account deactivated. Sign in again whenever you want it back.' };
  }

  /** Removes personal details and keeps the financial records that must be retained. */
  async remove(user: AuthUser, password: string) {
    await this.auth.requirePassword(user.id, password);
    if (user.role === 'admin') throw new BadRequestException('Admin accounts are removed by a super admin');
    await this.requireSettled(user.id);
    const id = user.id;
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: {
          email: `deleted-${id}@deleted.invalid`,
          name: 'Deleted user',
          passwordHash: `!${randomToken()}`,
          phone: null, addressLine: null, city: null, state: null, zip: null, avatarFileId: null,
          twoFactorSecret: null, twoFactorEnabled: false,
          emailCodeHash: null, resetCodeHash: null, emailVerifiedAt: null,
          status: 'deleted',
        },
      }),
      this.prisma.session.deleteMany({ where: { userId: id } }),
      this.prisma.notification.deleteMany({ where: { userId: id } }),
      this.prisma.booking.updateMany({ where: { buyerId: id }, data: { addressLine: 'Removed', notes: null } }),
      this.prisma.job.updateMany({ where: { buyerId: id }, data: { addressLine: null, status: 'closed' } }),
      this.prisma.jobApplication.updateMany({ where: { workerId: id, status: 'pending' }, data: { status: 'withdrawn' } }),
      this.prisma.workerService.updateMany({ where: { workerId: id }, data: { active: false } }),
      this.prisma.portfolioItem.deleteMany({ where: { workerId: id } }),
      this.prisma.workerProfile.updateMany({
        where: { userId: id },
        data: { headline: null, bio: null, isAvailable: false, verificationFileId: null, verificationStatus: 'unsubmitted' },
      }),
      this.prisma.storedFile.deleteMany({ where: { ownerId: id } }),
    ]);
    return { message: 'Your account has been deleted' };
  }
}
