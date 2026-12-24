import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { milesBetween } from '../common/geo';
import { paging } from '../common/dto';
import { personSelect, toPublicPerson } from '../common/people';
import { FilesService } from '../files/files.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  PortfolioDto, SearchWorkersQuery, ServiceDto, TimeOffDto, UpdateServiceDto, UpdateWorkerDto,
} from './workers.dto';

const serviceSelect = {
  id: true, title: true, description: true, priceCents: true, unit: true, active: true,
  category: { select: { id: true, name: true, icon: true } },
} satisfies Prisma.WorkerServiceSelect;

/** Only identity-checked, active workers are ever visible to buyers. */
const listed = {
  verificationStatus: 'approved',
  user: { status: 'active' },
} satisfies Prisma.WorkerProfileWhereInput;

@Injectable()
export class WorkersService {
  constructor(private prisma: PrismaService, private files: FilesService) {}

  // --- What buyers see ------------------------------------------------------------------------

  async search(query: SearchWorkersQuery, viewerId?: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const serviceWhere: Prisma.WorkerServiceWhereInput = {
      active: true,
      category: { active: true },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
    };
    const rows = await this.prisma.workerProfile.findMany({
      where: {
        ...listed,
        isAvailable: true,
        services: { some: serviceWhere },
        ...(viewerId
          ? { user: { status: 'active', blocksMade: { none: { blockedId: viewerId } }, blocksReceived: { none: { blockerId: viewerId } } } }
          : {}),
        ...(contains
          ? {
              OR: [
                { headline: contains },
                { user: { name: contains } },
                { services: { some: { active: true, OR: [{ title: contains }, { category: { name: contains } }] } } },
              ],
            }
          : {}),
      },
      include: {
        user: { select: { ...personSelect, city: true, state: true, zip: true } },
        services: { where: serviceWhere, select: serviceSelect, orderBy: { priceCents: 'asc' } },
      },
    });

    const results = rows
      .map((w) => ({
        ...toPublicPerson(w.user),
        headline: w.headline,
        bio: w.bio,
        city: w.user.city,
        state: w.user.state,
        ratingAvg: w.ratingAvg,
        ratingCount: w.ratingCount,
        completedJobs: w.completedJobs,
        services: w.services,
        fromCents: w.services[0].priceCents,
        fromUnit: w.services[0].unit,
        miles: milesBetween(query.zip, w.user.zip),
        radius: w.serviceRadius,
      }))
      // With a zip code, show only people who travel that far.
      .filter((w) => !query.zip || (w.miles !== null && w.miles <= w.radius));

    results.sort((a, b) => {
      if (query.sort === 'priceAsc') return a.fromCents - b.fromCents;
      if (query.sort === 'priceDesc') return b.fromCents - a.fromCents;
      return b.ratingAvg - a.ratingAvg || b.ratingCount - a.ratingCount;
    });

    const { skip, take } = paging(query);
    return {
      total: results.length,
      items: results.slice(skip, skip + take).map(({ radius: _radius, ...w }) => w),
    };
  }

  async publicProfile(id: string) {
    const w = await this.prisma.workerProfile.findFirst({
      where: { userId: id, ...listed },
      include: {
        user: { select: { ...personSelect, city: true, state: true, createdAt: true } },
        services: { where: { active: true, category: { active: true } }, select: serviceSelect, orderBy: { priceCents: 'asc' } },
        portfolio: { orderBy: { createdAt: 'desc' }, select: { id: true, fileId: true, title: true, category: true } },
      },
    });
    if (!w) throw new NotFoundException('Worker not found');
    return {
      ...toPublicPerson(w.user),
      headline: w.headline,
      bio: w.bio,
      city: w.user.city,
      state: w.user.state,
      memberSince: w.user.createdAt,
      isAvailable: w.isAvailable,
      ratingAvg: w.ratingAvg,
      ratingCount: w.ratingCount,
      completedJobs: w.completedJobs,
      services: w.services,
      portfolio: w.portfolio,
      reviews: await this.reviews(id, 20),
    };
  }

  async reviews(subjectId: string, take: number) {
    const rows = await this.prisma.review.findMany({
      where: { subjectId, removedAt: null },
      orderBy: { createdAt: 'desc' },
      take,
      include: { author: { select: personSelect } },
    });
    return rows.map((r) => ({
      id: r.id, rating: r.rating, comment: r.comment, createdAt: r.createdAt, author: toPublicPerson(r.author),
    }));
  }

  // --- The worker's own side ------------------------------------------------------------------

  async mine(workerId: string) {
    const w = await this.prisma.workerProfile.findUniqueOrThrow({
      where: { userId: workerId },
      include: {
        services: { select: serviceSelect, orderBy: { createdAt: 'asc' } },
        portfolio: { orderBy: { createdAt: 'desc' } },
      },
    });
    const { payoutAccountId, verificationFileId, ...rest } = w;
    return {
      ...rest,
      hasPayoutAccount: Boolean(payoutAccountId),
      hasVerificationFile: Boolean(verificationFileId),
      reviews: await this.reviews(workerId, 20),
    };
  }

  async update(workerId: string, dto: UpdateWorkerDto) {
    await this.prisma.workerProfile.update({ where: { userId: workerId }, data: { ...dto } });
    return this.mine(workerId);
  }

  private async requireCategory(id: string) {
    const category = await this.prisma.serviceCategory.findFirst({ where: { id, active: true } });
    if (!category) throw new BadRequestException('Choose a service category');
  }

  async addService(workerId: string, dto: ServiceDto) {
    await this.requireCategory(dto.categoryId);
    if ((await this.prisma.workerService.count({ where: { workerId } })) >= 50) {
      throw new ConflictException('You can list up to 50 services');
    }
    return this.prisma.workerService.create({ data: { ...dto, workerId }, select: serviceSelect });
  }

  private async requireService(workerId: string, id: string) {
    if (!(await this.prisma.workerService.findFirst({ where: { id, workerId } }))) {
      throw new NotFoundException('Service not found');
    }
  }

  async updateService(workerId: string, id: string, dto: UpdateServiceDto) {
    await this.requireService(workerId, id);
    if (dto.categoryId) await this.requireCategory(dto.categoryId);
    return this.prisma.workerService.update({ where: { id }, data: { ...dto }, select: serviceSelect });
  }

  async removeService(workerId: string, id: string) {
    await this.requireService(workerId, id);
    await this.prisma.workerService.delete({ where: { id } });
    return { message: 'Service removed' };
  }

  async addPortfolio(workerId: string, dto: PortfolioDto) {
    await this.files.requireOwn(dto.fileId, workerId, 'portfolio');
    return this.prisma.portfolioItem.create({ data: { ...dto, workerId } });
  }

  async removePortfolio(workerId: string, id: string) {
    const item = await this.prisma.portfolioItem.findFirst({ where: { id, workerId } });
    if (!item) throw new NotFoundException('Photo not found');
    await this.prisma.portfolioItem.delete({ where: { id } });
    await this.files.remove(item.fileId, workerId);
    return { message: 'Photo removed' };
  }

  async submitVerification(workerId: string, fileId: string) {
    await this.files.requireOwn(fileId, workerId, 'verification');
    const profile = await this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } });
    if (profile.verificationStatus === 'approved') throw new ConflictException('You are already verified');
    await this.prisma.workerProfile.update({
      where: { userId: workerId },
      data: { verificationFileId: fileId, verificationStatus: 'pending', verificationNote: null, verificationSentAt: new Date() },
    });
    if (profile.verificationFileId !== fileId) await this.files.remove(profile.verificationFileId, workerId);
    return { verificationStatus: 'pending' };
  }

  // --- Calendar -------------------------------------------------------------------------------

  timeOff(workerId: string) {
    return this.prisma.timeOff.findMany({
      where: { workerId, endsAt: { gt: new Date(Date.now() - 60 * 86_400_000) } },
      orderBy: { startsAt: 'asc' },
    });
  }

  async addTimeOff(workerId: string, dto: TimeOffDto) {
    if (dto.endsAt <= dto.startsAt) throw new BadRequestException('The end must be after the start');
    return this.prisma.timeOff.create({ data: { ...dto, workerId } });
  }

  async removeTimeOff(workerId: string, id: string) {
    await this.prisma.timeOff.deleteMany({ where: { id, workerId } });
    return { message: 'Time off removed' };
  }

  // --- Dashboard and money --------------------------------------------------------------------

  async dashboard(workerId: string) {
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    const [profile, week, asked, declined] = await Promise.all([
      this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } }),
      this.prisma.payout.aggregate({ where: { workerId, createdAt: { gte: weekAgo } }, _sum: { amountCents: true } }),
      this.prisma.booking.count({
        where: { workerId, OR: [{ acceptedAt: { not: null } }, { status: 'declined' }] },
      }),
      this.prisma.booking.count({ where: { workerId, status: 'declined' } }),
    ]);
    return {
      weekCents: week._sum.amountCents ?? 0,
      completedJobs: profile.completedJobs,
      ratingAvg: profile.ratingAvg,
      ratingCount: profile.ratingCount,
      acceptanceRate: asked ? Math.round(((asked - declined) / asked) * 100) : null,
      isAvailable: profile.isAvailable,
      verificationStatus: profile.verificationStatus,
      verificationNote: profile.verificationNote,
      payoutsEnabled: profile.payoutsEnabled,
      reviews: await this.reviews(workerId, 3),
    };
  }

  async earnings(workerId: string) {
    const [profile, payouts, held, onWay, paid] = await Promise.all([
      this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } }),
      this.prisma.payout.findMany({
        where: { workerId },
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: { booking: { select: { id: true, title: true, buyer: { select: personSelect } } } },
      }),
      this.prisma.booking.findMany({
        where: { workerId, escrowStatus: 'held', status: { in: ['accepted', 'delivered', 'disputed'] } },
        select: { priceCents: true, commissionBps: true },
      }),
      this.prisma.payout.aggregate({ where: { workerId, status: { not: 'done' } }, _sum: { amountCents: true } }),
      this.prisma.payout.aggregate({ where: { workerId, status: 'done' }, _sum: { amountCents: true } }),
    ]);
    return {
      payoutsEnabled: profile.payoutsEnabled,
      hasPayoutAccount: Boolean(profile.payoutAccountId),
      heldCents: held.reduce((sum, b) => sum + b.priceCents - Math.round((b.priceCents * b.commissionBps) / 10_000), 0),
      onTheWayCents: onWay._sum.amountCents ?? 0,
      paidCents: paid._sum.amountCents ?? 0,
      payouts: payouts.map((p) => ({
        id: p.id,
        amountCents: p.amountCents,
        commissionCents: p.commissionCents,
        status: p.status === 'processing' ? 'pending' : p.status,
        createdAt: p.createdAt,
        doneAt: p.doneAt,
        booking: { id: p.booking.id, title: p.booking.title, buyerName: p.booking.buyer.name },
      })),
    };
  }
}
