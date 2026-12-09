import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { pageParams } from '../common/selects';
import { dec } from '../common/money';
import { AnalyticsDto, CreateAdminDto, ListByStatusDto, ListUsersDto, ReviewVerificationDto } from './dto/admin.dto';

const adminUserSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  twoFactorEnabled: true,
  suspendedAt: true,
  suspendedReason: true,
  deletedAt: true,
  lastLoginAt: true,
  createdAt: true,
  adminProfile: { select: { permissionTier: true } },
  workerProfile: { select: { verificationStatus: true, ratingAvg: true, ratingCount: true, completedJobs: true } },
} satisfies Prisma.UserSelect; // credentials, tokens and 2FA secrets are never selectable here

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ─── Overview & analytics ────────────────────────────────────────────────

  async overview() {
    const [users, workers, buyers, bookings, completed, held, byStatus, pendingVerifications, openDisputes, openReports, failedMoney] = await Promise.all([
      this.prisma.user.count({ where: { role: { not: 'admin' }, deletedAt: null } }),
      this.prisma.user.count({ where: { role: 'worker', deletedAt: null } }),
      this.prisma.user.count({ where: { role: 'buyer', deletedAt: null } }),
      this.prisma.booking.count(),
      this.prisma.booking.aggregate({ where: { status: 'completed' }, _sum: { price: true, commission: true }, _count: true }),
      this.prisma.booking.aggregate({ where: { escrowStatus: 'held' }, _sum: { price: true }, _count: true }),
      this.prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.workerProfile.count({ where: { verificationStatus: 'pending' } }),
      this.prisma.dispute.count({ where: { status: 'open' } }),
      this.prisma.report.count({ where: { status: 'pending' } }),
      this.prisma.transaction.count({ where: { OR: [{ type: 'payout', payoutStatus: 'failed' }, { type: 'refund', status: 'failed' }] } }),
    ]);
    return {
      totalUsers: users,
      totalWorkers: workers,
      totalBuyers: buyers,
      totalBookings: bookings,
      completedBookings: completed._count,
      gmv: completed._sum.price ?? dec(0),
      totalRevenue: completed._sum.commission ?? dec(0), // platform commission earned on completed jobs
      escrowHeld: held._sum.price ?? dec(0),
      escrowHeldCount: held._count,
      bookingsByStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      pendingVerifications,
      openDisputes,
      openReports,
      failedMoneyMovements: failedMoney,
    };
  }

  async analytics({ days = 30 }: AnalyticsDto) {
    const since = new Date(Date.now() - days * 86_400_000);
    const [series, byCategory] = await Promise.all([
      this.prisma.$queryRaw<{ day: Date; newUsers: number; bookings: number; gmv: Prisma.Decimal; revenue: Prisma.Decimal }[]>(Prisma.sql`
        WITH d AS (SELECT generate_series(date_trunc('day', ${since}::timestamp), date_trunc('day', now()), interval '1 day') AS day)
        SELECT d.day,
          (SELECT COUNT(*)::int FROM "User" u WHERE date_trunc('day', u."createdAt") = d.day AND u.role <> 'admin') AS "newUsers",
          (SELECT COUNT(*)::int FROM "Booking" b WHERE date_trunc('day', b."createdAt") = d.day) AS bookings,
          COALESCE((SELECT SUM(b.price) FROM "Booking" b WHERE b.status = 'completed' AND date_trunc('day', b."completedAt") = d.day), 0) AS gmv,
          COALESCE((SELECT SUM(b.commission) FROM "Booking" b WHERE b.status = 'completed' AND date_trunc('day', b."completedAt") = d.day), 0) AS revenue
        FROM d ORDER BY d.day`),
      this.prisma.$queryRaw<{ name: string; bookings: number; gmv: Prisma.Decimal }[]>(Prisma.sql`
        SELECT c.name, COUNT(b.id)::int AS bookings, COALESCE(SUM(b.price) FILTER (WHERE b.status = 'completed'), 0) AS gmv
        FROM "ServiceCategory" c LEFT JOIN "Booking" b ON b."serviceId" = c.id AND b."createdAt" >= ${since}
        GROUP BY c.name ORDER BY bookings DESC`),
    ]);
    return { days, series: series.map((s) => ({ ...s, day: s.day.toISOString().slice(0, 10) })), byCategory };
  }

  // ─── Users ───────────────────────────────────────────────────────────────

  async listUsers(q: ListUsersDto) {
    const { take, skip, page } = pageParams(q.page, q.limit);
    const where: Prisma.UserWhereInput = {
      ...(q.role ? { role: q.role } : {}),
      ...(q.status === 'suspended' ? { suspendedAt: { not: null } } : q.status === 'deactivated' ? { deletedAt: { not: null } } : q.status === 'active' ? { suspendedAt: null, deletedAt: null } : {}),
      ...(q.q ? { OR: [{ email: { contains: q.q, mode: 'insensitive' } }, { name: { contains: q.q, mode: 'insensitive' } }] } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip, select: adminUserSelect }),
      this.prisma.user.count({ where }),
    ]);
    return { items, total, page, pageSize: take };
  }

  async getUser(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...adminUserSelect,
        bookingsAsBuyer: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, status: true, escrowStatus: true, price: true, createdAt: true } },
        bookingsAsWorker: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, status: true, escrowStatus: true, price: true, createdAt: true } },
        reportsReceived: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, reason: true, context: true, status: true, createdAt: true } },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async setSuspended(admin: AuthUser, id: string, suspended: boolean, reason?: string) {
    if (id === admin.userId) throw new ForbiddenException('You cannot suspend your own account');
    const target = await this.prisma.user.findUnique({ where: { id }, select: { id: true, role: true, adminProfile: { select: { permissionTier: true } } } });
    if (!target) throw new NotFoundException('User not found');
    if (target.role === 'admin' && admin.tier !== 'super_admin') throw new ForbiddenException('Only a super admin can suspend another admin');
    if (suspended && !reason) throw new BadRequestException('A reason is required to suspend an account');

    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: suspended ? { suspendedAt: new Date(), suspendedReason: reason } : { suspendedAt: null, suspendedReason: null } }),
      ...(suspended ? [this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } })] : []),
    ]);
    await this.audit.record(admin.userId, suspended ? 'user.suspend' : 'user.unsuspend', 'user', id, { reason });
    return this.getUser(id);
  }

  async setRole(admin: AuthUser, id: string, role: string, tier?: string) {
    if (id === admin.userId) throw new ForbiddenException('You cannot change your own role');
    const user = await this.prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');
    if (role === 'admin' && !tier) throw new BadRequestException('A permission tier is required when making someone an admin');

    await this.prisma.$transaction(async (db) => {
      await db.user.update({ where: { id }, data: { role } });
      if (role === 'admin') await db.adminProfile.upsert({ where: { userId: id }, create: { userId: id, permissionTier: tier! }, update: { permissionTier: tier! } });
      else await db.adminProfile.deleteMany({ where: { userId: id } });
      if (role === 'worker') await db.workerProfile.upsert({ where: { userId: id }, create: { userId: id }, update: {} });
      if (role === 'buyer') await db.buyerProfile.upsert({ where: { userId: id }, create: { userId: id }, update: {} });
      await db.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } }); // force re-login with the new role
    });
    await this.audit.record(admin.userId, 'user.role', 'user', id, { role, tier });
    return this.getUser(id);
  }

  async createAdmin(admin: AuthUser, dto: CreateAdminDto) {
    try {
      const user = await this.prisma.user.create({
        data: { email: dto.email, name: dto.name, password: await bcrypt.hash(dto.password, 12), role: 'admin', emailVerifiedAt: new Date(), adminProfile: { create: { permissionTier: dto.tier } } },
        select: { id: true },
      });
      await this.audit.record(admin.userId, 'admin.create', 'user', user.id, { tier: dto.tier });
      return this.getUser(user.id);
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('A user with that email already exists');
      throw e;
    }
  }

  // ─── Verification queue ──────────────────────────────────────────────────

  async listVerifications(q: ListByStatusDto) {
    const status = q.status ?? 'pending';
    const rows = await this.prisma.workerProfile.findMany({
      where: { verificationStatus: status },
      orderBy: { verificationSubmittedAt: 'asc' },
      take: 200,
      select: {
        userId: true, skills: true, location: true, verificationStatus: true, rejectionReason: true, verificationSubmittedAt: true, verifiedAt: true,
        user: { select: { name: true, email: true, phone: true, createdAt: true } },
        document: { select: { mimeType: true, sizeBytes: true } },
        categories: { select: { name: true } },
      },
    });
    return rows.map((r) => ({ id: r.userId, workerId: r.userId, workerName: r.user.name ?? r.user.email, email: r.user.email, phone: r.user.phone, skills: r.skills, location: r.location, categories: r.categories.map((c) => c.name), status: r.verificationStatus, rejectionReason: r.rejectionReason, submittedDate: r.verificationSubmittedAt, verifiedAt: r.verifiedAt, hasDocument: !!r.document, documentType: r.document?.mimeType ?? null }));
  }

  async getVerificationDocument(workerUserId: string) {
    const doc = await this.prisma.workerDocument.findFirst({ where: { workerProfile: { userId: workerUserId } } });
    if (!doc) throw new NotFoundException('No document uploaded');
    return doc;
  }

  async reviewVerification(admin: AuthUser, workerUserId: string, dto: ReviewVerificationDto) {
    if (dto.status === 'rejected' && !dto.reason) throw new BadRequestException('A reason is required when rejecting a worker');
    const profile = await this.prisma.workerProfile.findUnique({ where: { userId: workerUserId }, include: { document: { select: { id: true } } } });
    if (!profile) throw new NotFoundException('Worker not found');
    if (profile.verificationStatus !== 'pending') throw new ConflictException(`This submission is already ${profile.verificationStatus}`);
    if (dto.status === 'approved' && !profile.document) throw new BadRequestException('The worker has not uploaded a document');

    await this.prisma.workerProfile.update({
      where: { userId: workerUserId },
      data: dto.status === 'approved' ? { verificationStatus: 'approved', verifiedAt: new Date(), rejectionReason: null } : { verificationStatus: 'rejected', rejectionReason: dto.reason },
    });
    await this.audit.record(admin.userId, `verification.${dto.status}`, 'worker', workerUserId, { reason: dto.reason });
    this.notifications.notify(workerUserId, 'verification_result', dto.status === 'approved' ? 'You are verified on Oja' : 'Your verification needs attention', [dto.status === 'approved' ? 'Your profile is now live — buyers can find and book you.' : `Reason: ${dto.reason}. Upload a new document to try again.`], '/profile');
    return { id: workerUserId, status: dto.status };
  }

  // ─── Money ───────────────────────────────────────────────────────────────

  async listTransactions(q: ListByStatusDto) {
    const { take, skip, page } = pageParams(q.page, q.limit);
    const where: Prisma.TransactionWhereInput = { ...(q.type ? { type: q.type } : {}), ...(q.status ? { OR: [{ status: q.status }, { payoutStatus: q.status }] } : {}) };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.transaction.findMany({
        where, orderBy: { createdAt: 'desc' }, take, skip,
        include: { booking: { select: { id: true, status: true, escrowStatus: true, price: true, service: { select: { name: true } }, buyer: { select: { id: true, name: true, email: true } }, worker: { select: { id: true, name: true, email: true } } } } },
      }),
      this.prisma.transaction.count({ where }),
    ]);
    return { items: rows, total, page, pageSize: take };
  }

  // ─── Reports ─────────────────────────────────────────────────────────────

  listReports(q: ListByStatusDto) {
    return this.prisma.report.findMany({
      where: q.status ? { status: q.status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { reporter: { select: { id: true, name: true, email: true } }, reportedUser: { select: { id: true, name: true, email: true, role: true, suspendedAt: true } } },
    });
  }

  async reviewReport(admin: AuthUser, id: string, status: 'reviewed' | 'dismissed') {
    const r = await this.prisma.report.updateMany({ where: { id, status: 'pending' }, data: { status, reviewedBy: admin.userId } });
    if (r.count !== 1) throw new ConflictException('Report not found or already handled');
    await this.audit.record(admin.userId, `report.${status}`, 'report', id);
    return { id, status };
  }

  // ─── Audit ───────────────────────────────────────────────────────────────

  async auditLog(q: ListByStatusDto) {
    const { take, skip, page } = pageParams(q.page, q.limit);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take, skip, include: { actor: { select: { name: true, email: true } } } }),
      this.prisma.auditLog.count(),
    ]);
    return { items, total, page, pageSize: take };
  }
}
