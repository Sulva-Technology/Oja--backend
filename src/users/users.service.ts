import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ReportUserDto, UpdateMeDto, UpdateNotificationPreferenceDto } from './dto/users.dto';

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        twoFactorEnabled: true,
        emailVerifiedAt: true,
        createdAt: true,
        adminProfile: { select: { permissionTier: true } },
        workerProfile: {
          select: {
            skills: true,
            bio: true,
            location: true,
            pricing: true,
            serviceRadius: true,
            verificationStatus: true,
            rejectionReason: true,
            bankName: true,
            accountName: true,
            accountNumberLast4: true,
            categories: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async updateMe(userId: string, role: string, dto: UpdateMeDto) {
    const { name, phone, categoryIds, ...profile } = dto;
    const hasWorkerFields = Object.values(profile).some((v) => v !== undefined) || categoryIds !== undefined;
    if (hasWorkerFields && role !== 'worker') throw new BadRequestException('Only workers have a service profile');

    if (categoryIds?.length) {
      const found = await this.prisma.serviceCategory.count({ where: { id: { in: categoryIds }, active: true } });
      if (found !== new Set(categoryIds).size) throw new BadRequestException('One or more categories are invalid');
    }

    await this.prisma.$transaction(async (tx) => {
      if (name !== undefined || phone !== undefined) {
        await tx.user.update({ where: { id: userId }, data: { name, phone } });
      }
      if (role === 'worker' && hasWorkerFields) {
        await tx.workerProfile.update({
          where: { userId },
          data: { ...profile, ...(categoryIds ? { categories: { set: categoryIds.map((id) => ({ id })) } } : {}) },
        });
      }
    });
    return this.getMe(userId);
  }

  // ─── Preferences ─────────────────────────────────────────────────────────

  getNotificationPreferences(userId: string) {
    return this.prisma.notificationPreference.findMany({ where: { userId }, select: { channel: true, eventType: true, enabled: true } });
  }

  updateNotificationPreference(userId: string, dto: UpdateNotificationPreferenceDto) {
    return this.prisma.notificationPreference.upsert({
      where: { userId_channel_eventType: { userId, channel: dto.channel, eventType: dto.eventType } },
      update: { enabled: dto.enabled },
      create: { userId, channel: dto.channel, eventType: dto.eventType, enabled: dto.enabled },
      select: { channel: true, eventType: true, enabled: true },
    });
  }

  // ─── Safety ──────────────────────────────────────────────────────────────

  private async assertExists(userId: string) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!u) throw new NotFoundException('User not found');
  }

  async reportUser(reporterId: string, reportedUserId: string, dto: ReportUserDto) {
    if (reporterId === reportedUserId) throw new BadRequestException('You cannot report yourself');
    await this.assertExists(reportedUserId);
    await this.prisma.report.create({ data: { reporterId, reportedUserId, reason: dto.reason, context: dto.context } });
    return { message: 'Report submitted. Our team will review it.' };
  }

  async blockUser(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) throw new BadRequestException('You cannot block yourself');
    await this.assertExists(blockedId);
    await this.prisma.block.upsert({
      where: { blockerId_blockedId: { blockerId, blockedId } },
      update: {},
      create: { blockerId, blockedId },
    });
    return { message: 'User blocked' };
  }

  async unblockUser(blockerId: string, blockedId: string) {
    await this.prisma.block.deleteMany({ where: { blockerId, blockedId } });
    return { message: 'User unblocked' };
  }

  async listBlocked(userId: string) {
    const blocks = await this.prisma.block.findMany({
      where: { blockerId: userId },
      select: { createdAt: true, blocked: { select: { id: true, name: true } } },
    });
    return blocks.map((b) => ({ ...b.blocked, blockedAt: b.createdAt }));
  }

  // ─── Data rights (NDPR / GDPR) ───────────────────────────────────────────

  /** Everything we hold about the user — explicitly without credentials, tokens or 2FA secrets. */
  async exportData(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        createdAt: true,
        emailVerifiedAt: true,
        twoFactorEnabled: true,
        lastLoginAt: true,
        buyerProfile: true,
        notificationPrefs: true,
        referralsMade: true,
        referralsReceived: true,
        blocksMade: true,
        disputesOpened: true,
        workerProfile: {
          select: { skills: true, bio: true, location: true, pricing: true, serviceRadius: true, verificationStatus: true, bankName: true, accountName: true, accountNumberLast4: true },
        },
        bookingsAsBuyer: { include: { transactions: true, reviews: true, disputes: true } },
        bookingsAsWorker: { include: { transactions: true, reviews: true, disputes: true } },
        sentMessages: true,
        receivedMessages: true,
        reportsMade: true,
        jobsPosted: true,
        applications: true,
      },
    });
  }

  async deactivate(userId: string) {
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { deletedAt: new Date() } }),
      this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    return { message: 'Account deactivated. Sign in again to reactivate it.' };
  }

  /**
   * Irreversible. Personal data is erased; booking and transaction rows stay
   * (financial records must be retained) but point at an anonymised user.
   */
  async deleteAccount(userId: string) {
    const openBooking = await this.prisma.booking.findFirst({
      where: {
        OR: [{ buyerId: userId }, { workerId: userId }],
        status: { in: ['pending', 'accepted', 'delivered', 'disputed'] },
      },
      select: { id: true },
    });
    if (openBooking) throw new ConflictException('You have active bookings. Complete or cancel them before deleting your account.');

    const pendingPayout = await this.prisma.transaction.findFirst({
      where: { type: 'payout', payoutStatus: { in: ['pending', 'processing', 'awaiting_bank', 'failed'] }, booking: { workerId: userId } },
      select: { id: true },
    });
    if (pendingPayout) throw new ConflictException('You have a payout in progress. It must settle before the account can be deleted.');

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          email: `deleted_${randomUUID()}@anonymized.local`,
          name: null,
          phone: null,
          password: `!${randomUUID()}`, // not a valid bcrypt hash: nobody can ever log in
          twoFactorSecret: null,
          twoFactorEnabled: false,
          deletedAt: new Date(),
        },
      }),
      this.prisma.refreshToken.deleteMany({ where: { userId } }),
      this.prisma.passwordReset.deleteMany({ where: { userId } }),
      this.prisma.notificationPreference.deleteMany({ where: { userId } }),
      this.prisma.workerProfile.deleteMany({ where: { userId } }), // cascades KYC document
      this.prisma.buyerProfile.deleteMany({ where: { userId } }),
      this.prisma.message.updateMany({ where: { senderId: userId }, data: { content: '[deleted]' } }),
      this.prisma.jobApplication.deleteMany({ where: { workerId: userId, status: 'pending' } }),
    ]);
    return { message: 'Account deleted' };
  }

  assertNotSelf(a: string, b: string, message: string) {
    if (a === b) throw new ForbiddenException(message);
  }
}

export type Tx = Prisma.TransactionClient;
