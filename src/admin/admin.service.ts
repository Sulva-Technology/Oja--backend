import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthService } from '../auth/auth.service';
import type { AuthUser } from '../auth/guards';
import { BookingsService } from '../bookings/bookings.service';
import { randomToken, referralCode } from '../common/crypto';
import { paging } from '../common/dto';
import { dollars } from '../common/people';
import { config } from '../config';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { commissionOf, EscrowService } from '../payments/escrow.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CategoryDto, InviteAdminDto, ReportDecisionDto, ResolveDisputeDto, TierDto, TransactionsQuery, UsersQuery,
  UserStatusDto, VerificationDecisionDto,
} from './admin.dto';

const DAY = 86_400_000;
const named = { select: { id: true, name: true, email: true } };

@Injectable()
export class AdminService {
  constructor(
    private prisma: PrismaService,
    private auth: AuthService,
    private escrow: EscrowService,
    private bookings: BookingsService,
    private notifications: NotificationsService,
    private mail: MailService,
  ) {}

  private log(admin: AuthUser, action: string, target: string, detail?: string) {
    return this.prisma.adminAction.create({ data: { adminId: admin.id, action, target, detail } });
  }

  // --- Numbers --------------------------------------------------------------------------------

  /** What was earned between two moments, counted when the work was completed. */
  private async totals(from: Date, to: Date) {
    const [row] = await this.prisma.$queryRaw<{ jobs: number; gmv: number; commission: number }[]>`
      SELECT count(*)::int AS jobs,
             coalesce(sum(p."amountCents" + p."commissionCents"), 0)::float8 AS gmv,
             coalesce(sum(p."commissionCents"), 0)::float8 AS commission
      FROM "Payout" p WHERE p."createdAt" >= ${from} AND p."createdAt" < ${to}`;
    return { jobs: row.jobs, gmvCents: row.gmv, commissionCents: row.commission };
  }

  async overview() {
    const now = new Date();
    const [last30, previous30, workers, buyers, held, disputes, verifications, reports, tickets, stuck, daily, categories, cities] =
      await Promise.all([
        this.totals(new Date(now.getTime() - 30 * DAY), now),
        this.totals(new Date(now.getTime() - 60 * DAY), new Date(now.getTime() - 30 * DAY)),
        this.prisma.user.count({ where: { role: 'worker', status: 'active' } }),
        this.prisma.user.count({ where: { role: 'buyer', status: 'active' } }),
        this.prisma.booking.aggregate({ where: { escrowStatus: 'held' }, _sum: { priceCents: true }, _count: true }),
        this.prisma.dispute.count({ where: { status: { not: 'resolved' } } }),
        this.prisma.workerProfile.count({ where: { verificationStatus: 'pending' } }),
        this.prisma.report.count({ where: { status: { in: ['pending', 'escalated'] } } }),
        this.prisma.supportTicket.count({ where: { status: 'open' } }),
        this.stuckTransfers(),
        this.prisma.$queryRaw<{ day: string; cents: number }[]>`
          SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(sum(p."amountCents"), 0)::float8 AS cents
          FROM generate_series(date_trunc('day', now()) - interval '6 days', date_trunc('day', now()), interval '1 day') d
          LEFT JOIN "Payment" p ON p."paidAt" >= d AND p."paidAt" < d + interval '1 day'
          GROUP BY d ORDER BY d`,
        this.prisma.$queryRaw<{ name: string; cents: number }[]>`
          SELECT c.name, sum(b."priceCents")::float8 AS cents
          FROM "Booking" b JOIN "ServiceCategory" c ON c.id = b."categoryId"
          WHERE b."escrowStatus" <> 'unpaid' GROUP BY c.name ORDER BY cents DESC LIMIT 6`,
        this.prisma.$queryRaw<{ name: string; jobs: number }[]>`
          SELECT initcap(b.city) || ', ' || b.state AS name, count(*)::int AS jobs
          FROM "Booking" b WHERE b."escrowStatus" <> 'unpaid' GROUP BY 1 ORDER BY jobs DESC LIMIT 6`,
      ]);
    return {
      last30, previous30,
      activeWorkers: workers, activeBuyers: buyers,
      heldCents: held._sum.priceCents ?? 0, heldCount: held._count,
      openDisputes: disputes, pendingVerifications: verifications, openReports: reports, openTickets: tickets,
      stuckTransfers: stuck.length,
      dailyPayments: daily, categories, cities,
    };
  }

  async analytics() {
    const [monthly, funnel, byCategory, rating] = await Promise.all([
      this.prisma.$queryRaw<{ month: string; commission: number; gmv: number; jobs: number }[]>`
        SELECT to_char(m, 'Mon YYYY') AS month,
               coalesce(sum(p."commissionCents"), 0)::float8 AS commission,
               coalesce(sum(p."amountCents" + p."commissionCents"), 0)::float8 AS gmv,
               count(p.id)::int AS jobs
        FROM generate_series(date_trunc('month', now()) - interval '5 months', date_trunc('month', now()), interval '1 month') m
        LEFT JOIN "Payout" p ON p."createdAt" >= m AND p."createdAt" < m + interval '1 month'
        GROUP BY m ORDER BY m`,
      this.prisma.$queryRaw<{ signup: number; verified: number; first: number; repeat: number }[]>`
        SELECT count(*)::int AS signup,
               count(*) FILTER (WHERE w."verificationStatus" = 'approved')::int AS verified,
               count(*) FILTER (WHERE w."completedJobs" >= 1)::int AS first,
               count(*) FILTER (WHERE w."completedJobs" >= 2)::int AS repeat
        FROM "WorkerProfile" w`,
      this.prisma.$queryRaw<{ name: string; jobs: number }[]>`
        SELECT c.name, count(*)::int AS jobs FROM "Booking" b JOIN "ServiceCategory" c ON c.id = b."categoryId"
        WHERE b.status = 'completed' GROUP BY c.name ORDER BY jobs DESC LIMIT 6`,
      this.prisma.review.aggregate({ where: { removedAt: null }, _avg: { rating: true }, _count: true }),
    ]);
    const f = funnel[0];
    return {
      monthly,
      workerFunnel: [
        { name: 'Signed up', value: f.signup },
        { name: 'ID approved', value: f.verified },
        { name: 'First job', value: f.first },
        { name: 'Repeat jobs', value: f.repeat },
      ],
      byCategory,
      ratingAvg: rating._avg.rating,
      ratingCount: rating._count,
    };
  }

  // --- People ---------------------------------------------------------------------------------

  async users(query: UsersQuery) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.UserWhereInput = {
      role: query.role, status: query.status,
      ...(contains ? { OR: [{ name: contains }, { email: contains }] } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where, ...paging(query), orderBy: { createdAt: 'desc' },
        include: {
          workerProfile: true,
          sessions: { orderBy: { rotatedAt: 'desc' }, take: 1, select: { rotatedAt: true } },
          _count: { select: { bookingsAsBuyer: { where: { status: 'completed' } } } },
        },
      }),
    ]);
    return {
      total,
      items: rows.map((u) => ({
        id: u.id, name: u.name, email: u.email, role: u.role, status: u.status, statusReason: u.statusReason,
        createdAt: u.createdAt,
        lastActiveAt: u.sessions[0]?.rotatedAt ?? null,
        ratingAvg: u.workerProfile?.ratingCount ? u.workerProfile.ratingAvg : null,
        completedJobs: u.workerProfile?.completedJobs ?? u._count.bookingsAsBuyer,
        verificationStatus: u.workerProfile?.verificationStatus ?? null,
      })),
    };
  }

  async setUserStatus(admin: AuthUser, id: string, dto: UserStatusDto) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (user.role === 'admin') throw new BadRequestException('Manage admins on the Settings page');
    if (user.status === 'deleted') throw new ConflictException('This account was deleted');
    await this.prisma.user.update({ where: { id }, data: { status: dto.status, statusReason: dto.reason || null } });
    if (dto.status !== 'active') {
      await this.auth.endOtherSessions(id);
      await this.freezeBookings(id);
    }
    await this.log(admin, `Set account to ${dto.status}`, user.email, dto.reason);
    return { id, status: dto.status };
  }

  /** Money tied to a suspended person waits for a decision instead of releasing itself. */
  private async freezeBookings(userId: string) {
    const held = await this.prisma.booking.findMany({
      where: {
        OR: [{ buyerId: userId }, { workerId: userId }],
        escrowStatus: 'held', status: { in: ['pending', 'accepted', 'delivered'] },
      },
      select: { id: true },
    });
    for (const { id } of held) {
      await this.prisma.$transaction(async (tx) => {
        const done = await tx.booking.updateMany({
          where: { id, escrowStatus: 'held', status: { in: ['pending', 'accepted', 'delivered'] } },
          data: { status: 'disputed', autoReleaseAt: null },
        });
        if (done.count) await tx.dispute.create({ data: { bookingId: id, category: 'account_suspended' } });
      });
    }
  }

  async verifications() {
    const rows = await this.prisma.workerProfile.findMany({
      where: { verificationStatus: { in: ['pending', 'approved', 'rejected'] }, user: { status: { not: 'deleted' } } },
      orderBy: { verificationSentAt: 'desc' },
      take: 200,
      include: { user: true, services: { include: { category: true } } },
    });
    return rows.map((w) => ({
      workerId: w.userId, name: w.user.name, email: w.user.email, phone: w.user.phone,
      city: w.user.city, state: w.user.state,
      services: [...new Set(w.services.map((s) => s.category.name))],
      status: w.verificationStatus, note: w.verificationNote, submittedAt: w.verificationSentAt, fileId: w.verificationFileId,
    }));
  }

  async decideVerification(admin: AuthUser, workerId: string, dto: VerificationDecisionDto) {
    if (!dto.approve && !dto.note) throw new BadRequestException('Tell the worker what to fix');
    const status = dto.approve ? 'approved' : 'rejected';
    const done = await this.prisma.workerProfile.updateMany({
      where: { userId: workerId, verificationStatus: 'pending' },
      data: { verificationStatus: status, verificationNote: dto.approve ? null : dto.note },
    });
    if (!done.count) throw new ConflictException('This request was already decided');
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: workerId } });
    await this.log(admin, dto.approve ? 'Approved ID' : 'Rejected ID', user.email, dto.note);
    await this.notifications.notify(workerId, {
      type: 'account',
      title: dto.approve ? 'You are verified' : 'Please send your ID again',
      body: dto.approve ? 'Your ID was approved. Buyers can now find and book you.' : dto.note!,
      link: dto.approve ? '/' : '/onboarding',
    });
    return { workerId, status };
  }

  // --- Money ----------------------------------------------------------------------------------

  /** Refunds and payouts that keep failing and need a person to look. */
  private async stuckTransfers() {
    const where = { status: { in: ['pending' as const, 'processing' as const] }, attempts: { gte: 3 } };
    const include = { booking: { select: { id: true, title: true } } };
    const [refunds, payouts] = await Promise.all([
      this.prisma.refund.findMany({ where, include }), this.prisma.payout.findMany({ where, include }),
    ]);
    return [
      ...refunds.map((r) => ({ ...r, kind: 'refund' as const })),
      ...payouts.map((p) => ({ ...p, kind: 'payout' as const })),
    ];
  }

  async transactions(query: TransactionsQuery) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.BookingWhereInput = {
      escrowStatus: query.escrow ?? { not: 'unpaid' },
      ...(contains
        ? { OR: [{ title: contains }, { buyer: { name: contains } }, { worker: { name: contains } }, { payment: { paymentIntentId: contains } }] }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where, ...paging(query), orderBy: { createdAt: 'desc' },
        include: { buyer: named, worker: named, payment: true, refund: true, payout: true },
      }),
    ]);
    const transfer = (t: { amountCents: number; status: string; attempts: number; lastError: string | null; id: string } | null) =>
      t && { id: t.id, amountCents: t.amountCents, status: t.status, attempts: t.attempts, lastError: t.lastError };
    return {
      total,
      items: rows.map((b) => ({
        bookingId: b.id, title: b.title, status: b.status, escrowStatus: b.escrowStatus,
        buyer: b.buyer, worker: b.worker,
        amountCents: b.priceCents,
        commissionCents: b.payout ? b.payout.commissionCents : b.refund ? 0 : commissionOf(b.priceCents, b.commissionBps),
        paymentRef: b.payment?.paymentIntentId, paidAt: b.payment?.paidAt,
        refund: transfer(b.refund), payout: transfer(b.payout),
      })),
    };
  }

  async retry(admin: AuthUser, kind: 'refund' | 'payout', id: string) {
    if (kind === 'refund') await this.escrow.sendRefund(id);
    else await this.escrow.sendPayout(id);
    const row = kind === 'refund'
      ? await this.prisma.refund.findUnique({ where: { id } })
      : await this.prisma.payout.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Transfer not found');
    await this.log(admin, `Retried ${kind}`, id, row.lastError ?? undefined);
    return { status: row.status, lastError: row.lastError };
  }

  // --- Disputes -------------------------------------------------------------------------------

  async disputes() {
    const rows = await this.prisma.dispute.findMany({
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 200,
      include: {
        openedBy: named,
        booking: { include: { buyer: named, worker: named } },
        messages: { orderBy: { createdAt: 'asc' }, include: { author: { select: { name: true, role: true } } } },
      },
    });
    return rows.map((d) => ({
      id: d.id, category: d.category, status: d.status, outcome: d.outcome, refundCents: d.refundCents,
      resolution: d.resolution, chargeback: d.chargeback, createdAt: d.createdAt, resolvedAt: d.resolvedAt,
      openedBy: d.openedBy?.name ?? 'System',
      booking: {
        id: d.booking.id, title: d.booking.title, priceCents: d.booking.priceCents, escrowStatus: d.booking.escrowStatus,
        scheduledAt: d.booking.scheduledAt, deliveredAt: d.booking.deliveredAt, notes: d.booking.notes,
        buyer: d.booking.buyer, worker: d.booking.worker,
      },
      messages: d.messages.map((m) => ({
        id: m.id, content: m.content, createdAt: m.createdAt, author: m.author?.name ?? 'System', role: m.author?.role ?? null,
      })),
    }));
  }

  private async openDispute(id: string) {
    const d = await this.prisma.dispute.findUnique({ where: { id }, include: { booking: true } });
    if (!d) throw new NotFoundException('Dispute not found');
    if (d.status === 'resolved') throw new ConflictException('This dispute is already resolved');
    return d;
  }

  async disputeMessage(admin: AuthUser, id: string, content: string) {
    const d = await this.openDispute(id);
    await this.prisma.$transaction([
      this.prisma.disputeMessage.create({ data: { disputeId: id, authorId: admin.id, content } }),
      this.prisma.dispute.update({ where: { id }, data: { status: 'in_review' } }),
    ]);
    for (const [userId, link] of [[d.booking.buyerId, '/bookings'], [d.booking.workerId, '/jobs']]) {
      await this.notifications.notify(userId, {
        type: 'bookings', title: 'Oja Support replied to your dispute', body: content.slice(0, 300), link,
      });
    }
    return { message: 'Sent' };
  }

  async resolveDispute(admin: AuthUser, id: string, dto: ResolveDisputeDto) {
    const d = await this.openDispute(id);
    const price = d.booking.priceCents;
    if (dto.outcome === 'split' && (!dto.refundCents || dto.refundCents >= price)) {
      throw new BadRequestException(`For a split, the refund must be less than ${dollars(price)}`);
    }
    const refundCents = dto.outcome === 'refund' ? price : dto.outcome === 'split' ? dto.refundCents! : 0;
    const resolution = {
      status: 'resolved' as const, outcome: dto.outcome, refundCents, resolution: dto.resolution, resolvedAt: new Date(),
    };
    if (d.booking.escrowStatus === 'held') {
      if (d.chargeback && dto.outcome === 'split') {
        throw new BadRequestException('A bank dispute is won or lost in full: choose refund or release');
      }
      await this.escrow.settle(d.bookingId, {
        from: ['disputed'],
        status: dto.outcome === 'refund' ? 'cancelled' : 'completed',
        refundCents,
        refundTakenByBank: d.chargeback,
        data: dto.outcome === 'refund' ? { cancelReason: 'Refunded after a dispute' } : { completedAt: new Date() },
        also: (tx) => tx.dispute.update({ where: { id }, data: resolution }),
      });
    } else {
      // A bank dispute that arrived after the money had already moved: only the record is closed.
      await this.prisma.dispute.update({ where: { id }, data: { ...resolution, refundCents: null } });
    }
    await this.log(admin, `Resolved dispute: ${dto.outcome}`, d.bookingId, dto.resolution);
    const result = dto.outcome === 'refund' ? `${dollars(price)} goes back to the buyer.`
      : dto.outcome === 'release' ? 'The payment goes to the worker.'
      : `${dollars(refundCents)} goes back to the buyer and the rest to the worker.`;
    for (const [userId, link] of [[d.booking.buyerId, '/bookings'], [d.booking.workerId, '/jobs']]) {
      await this.notifications.notify(userId, {
        type: 'bookings', title: 'Your dispute has been decided', body: `${result} ${dto.resolution}`, link,
      });
    }
    return { id, ...resolution };
  }

  // --- Reports and support --------------------------------------------------------------------

  async reports() {
    const rows = await this.prisma.report.findMany({
      orderBy: { createdAt: 'desc' }, take: 200, include: { reporter: named, reported: named },
    });
    const reviews = await this.prisma.review.findMany({
      where: { id: { in: rows.flatMap((r) => r.reviewId ?? []) } }, select: { id: true, rating: true, comment: true, removedAt: true },
    });
    return rows.map((r) => ({ ...r, review: reviews.find((x) => x.id === r.reviewId) ?? null }));
  }

  async decideReport(admin: AuthUser, id: string, dto: ReportDecisionDto) {
    const report = await this.prisma.report.findUnique({ where: { id }, include: { reported: named } });
    if (!report) throw new NotFoundException('Report not found');
    if (dto.status === 'removed') {
      if (!report.reviewId) throw new BadRequestException('Only reviews can be removed. Suspend the account on the Users page instead.');
      const review = await this.prisma.review.findUnique({ where: { id: report.reviewId } });
      if (!review || review.authorId !== report.reportedId) throw new NotFoundException('Review not found');
      await this.prisma.review.update({ where: { id: review.id }, data: { removedAt: new Date() } });
      await this.bookings.refreshRating(review.subjectId);
    }
    await this.prisma.report.update({ where: { id }, data: { status: dto.status } });
    await this.log(admin, `Report ${dto.status}`, report.reported.email, report.reason);
    return { id, status: dto.status };
  }

  tickets() {
    return this.prisma.supportTicket.findMany({
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 200,
      include: { user: { select: { id: true, name: true, email: true, role: true } } },
    });
  }

  async answerTicket(admin: AuthUser, id: string, content: string) {
    const ticket = await this.prisma.supportTicket.findUnique({ where: { id }, include: { user: true } });
    if (!ticket) throw new NotFoundException('Ticket not found');
    await this.notifications.notify(ticket.userId, { type: 'account', title: `Re: ${ticket.subject}`, body: content });
    await this.prisma.supportTicket.update({ where: { id }, data: { status: 'closed' } });
    await this.log(admin, 'Answered support ticket', ticket.user.email, ticket.subject);
    return { id, status: 'closed' };
  }

  // --- Categories -----------------------------------------------------------------------------

  categories() {
    return this.prisma.serviceCategory.findMany({
      orderBy: { name: 'asc' }, include: { _count: { select: { services: true, bookings: true } } },
    });
  }

  async saveCategory(admin: AuthUser, dto: CategoryDto, id?: string) {
    try {
      const saved = id
        ? await this.prisma.serviceCategory.update({ where: { id }, data: { ...dto } })
        : await this.prisma.serviceCategory.create({ data: { ...dto } });
      await this.log(admin, id ? 'Updated category' : 'Created category', saved.name, `${saved.commissionBps / 100}% commission`);
      return saved;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError) {
        if (e.code === 'P2002') throw new ConflictException('A category with this name already exists');
        if (e.code === 'P2025') throw new NotFoundException('Category not found');
      }
      throw e;
    }
  }

  async removeCategory(admin: AuthUser, id: string) {
    const c = await this.prisma.serviceCategory.findUnique({
      where: { id }, include: { _count: { select: { services: true, bookings: true, jobs: true } } },
    });
    if (!c) throw new NotFoundException('Category not found');
    if (c._count.services || c._count.bookings || c._count.jobs) {
      throw new ConflictException('This category is in use. Switch it off instead of deleting it.');
    }
    await this.prisma.serviceCategory.delete({ where: { id } });
    await this.log(admin, 'Deleted category', c.name);
    return { message: 'Category deleted' };
  }

  // --- Team -----------------------------------------------------------------------------------

  audit() {
    return this.prisma.adminAction.findMany({ orderBy: { createdAt: 'desc' }, take: 200, include: { admin: named } });
  }

  async team() {
    const rows = await this.prisma.user.findMany({
      where: { role: 'admin', status: 'active' }, include: { adminProfile: true }, orderBy: { createdAt: 'asc' },
    });
    return rows.map((u) => ({
      id: u.id, name: u.name, email: u.email, tier: u.adminProfile?.tier, twoFactorEnabled: u.twoFactorEnabled, createdAt: u.createdAt,
    }));
  }

  async invite(admin: AuthUser, dto: InviteAdminDto) {
    if (await this.prisma.user.findUnique({ where: { email: dto.email } })) {
      throw new ConflictException('This email already has an Oja account. Use a different address for the admin.');
    }
    const user = await this.prisma.user.create({
      data: {
        email: dto.email, name: dto.name, role: 'admin', referralCode: referralCode(),
        passwordHash: `!${randomToken()}`, // unusable until they choose their own
        adminProfile: { create: { tier: dto.tier } },
      },
    });
    await this.log(admin, `Invited admin (${dto.tier})`, dto.email);
    await this.mail.send(
      dto.email, 'You have been added to the Oja admin team',
      'Open the admin portal, choose "Forgot password" and enter this email address to set your password.',
      { label: 'Open the admin portal', url: config.adminUrl },
    );
    return { id: user.id };
  }

  private async requireOtherAdmin(admin: AuthUser, id: string) {
    if (admin.id === id) throw new BadRequestException('Ask another super admin to change your own access');
    const user = await this.prisma.user.findFirst({ where: { id, role: 'admin', status: 'active' } });
    if (!user) throw new NotFoundException('Admin not found');
    return user;
  }

  async setTier(admin: AuthUser, id: string, dto: TierDto) {
    const user = await this.requireOtherAdmin(admin, id);
    await this.prisma.adminProfile.update({ where: { userId: id }, data: { tier: dto.tier } });
    await this.log(admin, `Changed admin role to ${dto.tier}`, user.email);
    return { id, tier: dto.tier };
  }

  async removeAdmin(admin: AuthUser, id: string) {
    const user = await this.requireOtherAdmin(admin, id);
    await this.prisma.user.update({ where: { id }, data: { status: 'banned', statusReason: 'Removed from the admin team' } });
    await this.auth.endOtherSessions(id);
    await this.log(admin, 'Removed admin', user.email);
    return { message: 'Admin removed' };
  }
}
