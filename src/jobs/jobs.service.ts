import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BookingsService, requireBookableTime } from '../bookings/bookings.service';
import { milesBetween } from '../common/geo';
import { dollars, personSelect, toPublicPerson } from '../common/people';
import { NotificationsService } from '../notifications/notifications.service';
import { EscrowService } from '../payments/escrow.service';
import { PrismaService } from '../prisma/prisma.service';
import { ApplyDto, CreateJobDto } from './jobs.dto';

const category = { select: { id: true, name: true } };

@Injectable()
export class JobsService {
  constructor(
    private prisma: PrismaService,
    private bookings: BookingsService,
    private escrow: EscrowService,
    private notifications: NotificationsService,
  ) {}

  async create(buyerId: string, dto: CreateJobDto) {
    requireBookableTime(dto.scheduledAt);
    const found = await this.prisma.serviceCategory.findFirst({ where: { id: dto.categoryId, active: true } });
    if (!found) throw new NotFoundException('Choose a service category');
    if ((await this.prisma.job.count({ where: { buyerId, status: 'open' } })) >= 20) {
      throw new ConflictException('You can have up to 20 open jobs');
    }
    return this.prisma.job.create({ data: { ...dto, description: dto.description || null, buyerId }, include: { category } });
  }

  async mine(buyerId: string) {
    const jobs = await this.prisma.job.findMany({
      where: { buyerId },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        category,
        applications: {
          where: { status: { not: 'withdrawn' } },
          orderBy: { createdAt: 'desc' },
          include: { worker: { select: { ...personSelect, workerProfile: true } } },
        },
      },
    });
    return jobs.map((j) => ({
      ...j,
      applications: j.applications.map((a) => ({
        id: a.id, message: a.message, priceCents: a.priceCents, status: a.status, createdAt: a.createdAt,
        worker: {
          ...toPublicPerson(a.worker),
          ratingAvg: a.worker.workerProfile?.ratingAvg ?? 0,
          ratingCount: a.worker.workerProfile?.ratingCount ?? 0,
          completedJobs: a.worker.workerProfile?.completedJobs ?? 0,
        },
      })),
    }));
  }

  /** Open jobs for a worker to browse. The street address stays hidden until they are hired. */
  async open(workerId: string) {
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: workerId }, include: { workerProfile: true } });
    const jobs = await this.prisma.job.findMany({
      where: {
        status: 'open',
        scheduledAt: { gt: new Date() },
        buyer: { status: 'active', blocksMade: { none: { blockedId: workerId } }, blocksReceived: { none: { blockerId: workerId } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        category,
        buyer: { select: personSelect },
        applications: { where: { workerId }, select: { id: true, status: true, priceCents: true } },
        _count: { select: { applications: { where: { status: 'pending' } } } },
      },
    });
    return jobs
      .map(({ addressLine: _hidden, buyerId: _id, applications, _count, buyer, ...job }) => ({
        ...job,
        buyer: toPublicPerson(buyer),
        applicants: _count.applications,
        myApplication: applications[0] ?? null,
        miles: milesBetween(me.zip, job.zip),
      }))
      .filter((j) => j.miles === null || j.miles <= (me.workerProfile?.serviceRadius ?? 100) || j.myApplication);
  }

  async apply(jobId: string, workerId: string, dto: ApplyDto) {
    const profile = await this.prisma.workerProfile.findUniqueOrThrow({ where: { userId: workerId } });
    if (profile.verificationStatus !== 'approved') {
      throw new ForbiddenException('Your ID needs to be approved before you can apply for jobs');
    }
    const job = await this.prisma.job.findUnique({ where: { id: jobId } });
    if (!job || job.status !== 'open' || job.scheduledAt < new Date()) throw new NotFoundException('This job is no longer open');
    await this.bookings.requireNotBlocked(workerId, job.buyerId);
    try {
      // Someone who withdrew, or was passed over before the job reopened, may offer again.
      const again = await this.prisma.jobApplication.updateMany({
        where: { jobId, workerId, status: { in: ['withdrawn', 'rejected'] } },
        data: { ...dto, status: 'pending', createdAt: new Date() },
      });
      const application = again.count
        ? await this.prisma.jobApplication.findUniqueOrThrow({ where: { jobId_workerId: { jobId, workerId } } })
        : await this.prisma.jobApplication.create({ data: { ...dto, jobId, workerId } });
      await this.notifications.notify(job.buyerId, {
        type: 'bookings',
        title: 'New offer on your job',
        body: `A worker offered to do "${job.title}" for ${dollars(dto.priceCents)}.`,
        link: '/posted-jobs',
      });
      return application;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('You have already applied for this job');
      }
      throw e;
    }
  }

  async withdraw(jobId: string, workerId: string) {
    const done = await this.prisma.jobApplication.updateMany({
      where: { jobId, workerId, status: 'pending' }, data: { status: 'withdrawn' },
    });
    if (!done.count) throw new ConflictException('This offer can no longer be withdrawn');
    return { message: 'Offer withdrawn' };
  }

  private async ownApplication(jobId: string, applicationId: string, buyerId: string) {
    const application = await this.prisma.jobApplication.findFirst({
      where: { id: applicationId, jobId, job: { buyerId } },
      include: { job: { include: { category: true } }, worker: { select: { status: true } } },
    });
    if (!application) throw new NotFoundException('Offer not found');
    return application;
  }

  /** Accepting an offer creates the booking and sends the buyer to pay for it. */
  async accept(jobId: string, applicationId: string, buyerId: string) {
    const { job, ...application } = await this.ownApplication(jobId, applicationId, buyerId);
    if (application.worker.status !== 'active') throw new ConflictException('This worker is no longer available');
    if (job.scheduledAt < new Date()) throw new ConflictException('The date of this job has passed. Post it again with a new date.');
    await this.bookings.requireNotBlocked(buyerId, application.workerId);

    const bookingId = await this.prisma.$transaction(async (tx) => {
      // Locks the job row, so two offers cannot be accepted at the same moment.
      const locked = await tx.job.updateMany({ where: { id: jobId, status: 'open' }, data: { updatedAt: new Date() } });
      if (!locked.count) throw new ConflictException('This job is no longer open');
      const waiting = await tx.booking.findFirst({ where: { status: 'awaiting_payment', application: { jobId } } });
      if (waiting) {
        if (waiting.applicationId === applicationId) return waiting.id;
        throw new ConflictException('You already accepted another offer. Pay for it or cancel it under Bookings first.');
      }
      const claimed = await tx.jobApplication.updateMany({
        where: { id: applicationId, status: 'pending' }, data: { status: 'accepted' },
      });
      if (!claimed.count) throw new ConflictException('This offer is no longer available');
      const booking = await tx.booking.create({
        data: {
          buyerId,
          workerId: application.workerId,
          categoryId: job.categoryId,
          applicationId,
          title: job.title,
          notes: job.description,
          addressLine: job.addressLine ?? '', city: job.city, state: job.state, zip: job.zip,
          scheduledAt: job.scheduledAt,
          priceCents: application.priceCents,
          commissionBps: job.category.commissionBps,
          paymentExpiresAt: this.escrow.newPaymentDeadline(),
        },
      });
      return booking.id;
    });
    return { bookingId, checkoutUrl: await this.escrow.checkout(bookingId) };
  }

  async reject(jobId: string, applicationId: string, buyerId: string) {
    const application = await this.ownApplication(jobId, applicationId, buyerId);
    const done = await this.prisma.jobApplication.updateMany({
      where: { id: applicationId, status: 'pending' }, data: { status: 'rejected' },
    });
    if (!done.count) throw new ConflictException('This offer can no longer be declined');
    await this.notifications.notify(application.workerId, {
      type: 'bookings', title: 'Offer not selected', body: `The buyer chose not to go ahead with your offer for "${application.job.title}".`,
      link: '/jobs', inAppOnly: true,
    });
    return { message: 'Offer declined' };
  }

  async close(jobId: string, buyerId: string) {
    const waiting = await this.prisma.booking.count({
      where: { status: 'awaiting_payment', application: { jobId, job: { buyerId } } },
    });
    if (waiting) throw new ConflictException('Cancel the unpaid booking for this job first');
    const done = await this.prisma.job.updateMany({ where: { id: jobId, buyerId, status: 'open' }, data: { status: 'closed' } });
    if (!done.count) throw new ConflictException('This job is not open');
    await this.prisma.jobApplication.updateMany({ where: { jobId, status: 'pending' }, data: { status: 'rejected' } });
    return { message: 'Job closed' };
  }
}
