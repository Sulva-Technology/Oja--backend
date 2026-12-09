import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { commissionFor, dec } from '../common/money';
import { pageParams } from '../common/selects';
import { ApplyDto, CreateJobDto, ListJobsDto } from './dto/jobs.dto';

const jobInclude = {
  category: { select: { id: true, name: true } },
  buyer: { select: { id: true, name: true } },
} satisfies Prisma.JobInclude;

type JobRow = Prisma.JobGetPayload<{ include: typeof jobInclude }>;

/** API shape expected by the portals: `category` is the category name. */
const view = (j: JobRow, extra: Record<string, unknown> = {}) => ({
  id: j.id,
  buyerId: j.buyerId,
  buyerName: j.buyer.name ?? 'Oja buyer',
  title: j.title,
  categoryId: j.category.id,
  category: j.category.name,
  location: j.location,
  budget: j.budget,
  scheduledDate: j.scheduledDate,
  description: j.description,
  status: j.status,
  createdAt: j.createdAt,
  ...extra,
});

@Injectable()
export class JobsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(buyerId: string, dto: CreateJobDto) {
    const category = await this.prisma.serviceCategory.findFirst({ where: { id: dto.categoryId, active: true } });
    if (!category) throw new BadRequestException('Unknown or inactive service category');
    if (dto.scheduledDate && new Date(dto.scheduledDate).getTime() < Date.now() - 5 * 60_000) {
      throw new BadRequestException('The scheduled date must be in the future');
    }
    const job = await this.prisma.job.create({
      data: { buyerId, categoryId: dto.categoryId, title: dto.title, location: dto.location, budget: dto.budget, scheduledDate: dto.scheduledDate ? new Date(dto.scheduledDate) : undefined, description: dto.description },
      include: jobInclude,
    });
    return view(job, { applications: [] });
  }

  /** Open jobs for workers. Applicants are never exposed here; only whether *you* applied. */
  async listOpen(workerId: string, q: ListJobsDto) {
    const { take, skip, page } = pageParams(q.page, q.limit, 50);
    const where: Prisma.JobWhereInput = {
      status: 'open',
      buyer: { deletedAt: null, suspendedAt: null, blocksMade: { none: { blockedId: workerId } }, blocksReceived: { none: { blockerId: workerId } } },
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.q ? { OR: [{ title: { contains: q.q, mode: 'insensitive' } }, { description: { contains: q.q, mode: 'insensitive' } }, { location: { contains: q.q, mode: 'insensitive' } }] } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.job.findMany({
        where, orderBy: { createdAt: 'desc' }, take, skip,
        include: { ...jobInclude, _count: { select: { applications: true } }, applications: { where: { workerId }, select: { id: true, status: true } } },
      }),
      this.prisma.job.count({ where }),
    ]);
    return {
      items: rows.map((j) => view(j, { applicationCount: j._count.applications, applications: [], myApplication: j.applications[0] ?? null })),
      total, page, pageSize: take,
    };
  }

  async listMine(buyerId: string) {
    const rows = await this.prisma.job.findMany({
      where: { buyerId },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        ...jobInclude,
        booking: { select: { id: true, status: true, escrowStatus: true } },
        applications: {
          orderBy: { createdAt: 'desc' },
          include: { worker: { select: { id: true, name: true, workerProfile: { select: { ratingAvg: true, ratingCount: true, completedJobs: true } } } } },
        },
      },
    });
    return rows.map((j) =>
      view(j, {
        booking: j.booking,
        applications: j.applications.map((a) => ({
          id: a.id,
          jobId: a.jobId,
          workerId: a.workerId,
          workerName: a.worker.name ?? 'Oja worker',
          message: a.message,
          proposedBudget: a.proposedBudget,
          status: a.status,
          createdAt: a.createdAt,
          rating: a.worker.workerProfile?.ratingCount ? Math.round(a.worker.workerProfile.ratingAvg * 10) / 10 : null,
          completedJobs: a.worker.workerProfile?.completedJobs ?? 0,
        })),
      }),
    );
  }

  async myApplications(workerId: string) {
    const rows = await this.prisma.jobApplication.findMany({
      where: { workerId },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { job: { include: jobInclude } },
    });
    return rows.map((a) => ({
      id: a.id, jobId: a.jobId, message: a.message, proposedBudget: a.proposedBudget, status: a.status, createdAt: a.createdAt,
      job: view(a.job),
    }));
  }

  async apply(jobId: string, workerId: string, dto: ApplyDto) {
    const [job, worker] = await Promise.all([
      this.prisma.job.findUnique({ where: { id: jobId }, include: { buyer: { select: { id: true, deletedAt: true, suspendedAt: true } } } }),
      this.prisma.user.findUnique({ where: { id: workerId }, select: { name: true, workerProfile: { select: { verificationStatus: true } } } }),
    ]);
    if (!job || job.buyer.deletedAt || job.buyer.suspendedAt) throw new NotFoundException('Job not found');
    if (job.status !== 'open') throw new ConflictException('This job is no longer open');
    if (worker?.workerProfile?.verificationStatus !== 'approved') throw new BadRequestException('Your profile must be verified before you can apply to jobs');
    const blocked = await this.prisma.block.findFirst({ where: { OR: [{ blockerId: job.buyerId, blockedId: workerId }, { blockerId: workerId, blockedId: job.buyerId }] }, select: { id: true } });
    if (blocked) throw new NotFoundException('Job not found');

    try {
      const application = await this.prisma.jobApplication.create({
        data: { jobId, workerId, message: dto.message, proposedBudget: dto.proposedBudget },
        select: { id: true, jobId: true, status: true, message: true, proposedBudget: true, createdAt: true },
      });
      this.notifications.notify(job.buyerId, 'job_application', `New application for "${job.title}"`, [`${worker?.name ?? 'A worker'} applied to your job.`], '/posted-jobs');
      return application;
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('You have already applied to this job');
      throw e;
    }
  }

  /**
   * Accepting an application assigns the job and creates the booking in ONE
   * transaction, so a job can never end up assigned without a booking (or
   * assigned twice to two workers).
   */
  async updateApplication(jobId: string, applicationId: string, buyerId: string, status: 'accepted' | 'rejected') {
    const job = await this.prisma.job.findFirst({ where: { id: jobId, buyerId }, include: { category: true } });
    if (!job) throw new NotFoundException('Job not found');
    const application = await this.prisma.jobApplication.findFirst({ where: { id: applicationId, jobId } });
    if (!application) throw new NotFoundException('Application not found');
    if (application.status !== 'pending') throw new ConflictException(`This application was already ${application.status}`);

    if (status === 'rejected') {
      await this.prisma.jobApplication.updateMany({ where: { id: applicationId, status: 'pending' }, data: { status: 'rejected' } });
      return { application: { ...application, status: 'rejected' }, booking: null };
    }

    const price = application.proposedBudget ?? job.budget;
    if (!price) throw new BadRequestException('This job has no budget and the applicant proposed no price');
    const { minAmount, maxAmount } = this.config.booking;
    if (dec(price).lt(minAmount) || dec(price).gt(maxAmount)) throw new BadRequestException('The agreed price is outside the allowed range');

    const result = await this.prisma.$transaction(async (db) => {
      const claimed = await db.job.updateMany({ where: { id: jobId, status: 'open' }, data: { status: 'assigned' } });
      if (claimed.count !== 1) throw new ConflictException('This job is no longer open');
      await db.jobApplication.updateMany({ where: { jobId, id: { not: applicationId }, status: 'pending' }, data: { status: 'rejected' } });
      const accepted = await db.jobApplication.update({ where: { id: applicationId }, data: { status: 'accepted' } });
      const booking = await db.booking.create({
        data: {
          buyerId, workerId: application.workerId, serviceId: job.categoryId, jobId,
          status: 'accepted', // both sides agreed on the price; the buyer pays next
          scheduledDate: job.scheduledDate ?? new Date(Date.now() + 24 * 3_600_000),
          price, commission: commissionFor(price, job.category.commissionRate),
          notes: job.description, address: job.location,
        },
        select: { id: true, status: true, escrowStatus: true, price: true },
      });
      return { application: accepted, booking };
    });

    this.notifications.notify(application.workerId, 'application_accepted', 'You got the job!', [`Your application for "${job.title}" was accepted. The buyer will now pay into escrow.`], '/jobs');
    return result;
  }

  async close(jobId: string, buyerId: string) {
    const r = await this.prisma.job.updateMany({ where: { id: jobId, buyerId, status: 'open' }, data: { status: 'closed' } });
    if (r.count !== 1) throw new ConflictException('Only your open jobs can be closed');
    await this.prisma.jobApplication.updateMany({ where: { jobId, status: 'pending' }, data: { status: 'rejected' } });
    return { message: 'Job closed' };
  }
}
