import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PaginationDto } from '../common/pagination.dto';
import { pageParams } from '../common/selects';
import { assertEmailVerified } from '../common/email-verified';

export class ListWorkersDto extends PaginationDto {
  @ApiPropertyOptional({ description: 'Matches name, skills or bio' })
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MaxLength(100) q?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) location?: string;
  @ApiPropertyOptional({ enum: ['rating', 'price_asc', 'price_desc', 'newest'] })
  @IsOptional() @IsIn(['rating', 'price_asc', 'price_desc', 'newest']) sort?: string;
}

// Magic-byte sniffing: never trust the client-supplied Content-Type for uploads.
function sniffMime(buf: Buffer): 'image/jpeg' | 'image/png' | 'application/pdf' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

export const MAX_DOCUMENT_BYTES = 3 * 1024 * 1024;

const publicWorkerSelect = {
  skills: true,
  bio: true,
  location: true,
  pricing: true,
  serviceRadius: true,
  ratingAvg: true,
  ratingCount: true,
  completedJobs: true,
  categories: { select: { id: true, name: true } },
  user: { select: { id: true, name: true, createdAt: true } },
} satisfies Prisma.WorkerProfileSelect;

type PublicWorker = Prisma.WorkerProfileGetPayload<{ select: typeof publicWorkerSelect }>;

const shape = (w: PublicWorker) => ({
  id: w.user.id,
  name: w.user.name ?? 'Oja worker',
  skills: w.skills,
  bio: w.bio,
  location: w.location,
  pricing: w.pricing,
  serviceRadius: w.serviceRadius,
  rating: w.ratingCount ? Math.round(w.ratingAvg * 10) / 10 : null,
  reviewCount: w.ratingCount,
  completedJobs: w.completedJobs,
  categories: w.categories,
  memberSince: w.user.createdAt,
  verified: true,
});

@Injectable()
export class WorkersService {
  constructor(private readonly prisma: PrismaService) {}

  /** Only approved, active workers are ever publicly visible. */
  private visible(): Prisma.WorkerProfileWhereInput {
    return { verificationStatus: 'approved', user: { deletedAt: null, suspendedAt: null } };
  }

  async list(q: ListWorkersDto) {
    const { take, skip, page } = pageParams(q.page, q.limit, 50);
    const where: Prisma.WorkerProfileWhereInput = {
      ...this.visible(),
      ...(q.categoryId ? { categories: { some: { id: q.categoryId } } } : {}),
      ...(q.location ? { location: { contains: q.location, mode: 'insensitive' } } : {}),
      ...(q.q
        ? {
            OR: [
              { skills: { contains: q.q, mode: 'insensitive' } },
              { bio: { contains: q.q, mode: 'insensitive' } },
              { user: { name: { contains: q.q, mode: 'insensitive' } } },
              { categories: { some: { name: { contains: q.q, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };
    const orderBy: Prisma.WorkerProfileOrderByWithRelationInput[] =
      q.sort === 'price_asc' ? [{ pricing: { sort: 'asc', nulls: 'last' } }]
      : q.sort === 'price_desc' ? [{ pricing: { sort: 'desc', nulls: 'last' } }]
      : q.sort === 'newest' ? [{ user: { createdAt: 'desc' } }]
      : [{ ratingAvg: 'desc' }, { completedJobs: 'desc' }, { userId: 'asc' }];

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.workerProfile.findMany({ where, orderBy, take, skip, select: publicWorkerSelect }),
      this.prisma.workerProfile.count({ where }),
    ]);
    return { items: rows.map(shape), total, page, pageSize: take };
  }

  async get(userId: string) {
    const w = await this.prisma.workerProfile.findFirst({ where: { userId, ...this.visible() }, select: publicWorkerSelect });
    if (!w) throw new NotFoundException('Worker not found');
    const reviews = await this.prisma.review.findMany({
      where: { reviewerRole: 'buyer', deletedAt: null, booking: { workerId: userId } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { rating: true, comment: true, createdAt: true, booking: { select: { buyer: { select: { name: true } } } } },
    });
    return {
      ...shape(w),
      reviews: reviews.map((r) => ({ rating: r.rating, comment: r.comment, createdAt: r.createdAt, reviewer: r.booking.buyer.name ?? 'Oja buyer' })),
    };
  }

  /** Worker uploads an ID / business document; an admin then approves or rejects it. */
  async submitVerification(userId: string, file: { buffer: Buffer; size: number } | undefined) {
    await assertEmailVerified(this.prisma, userId);
    if (!file || !file.buffer?.length) throw new BadRequestException('Attach a document in the "document" field');
    if (file.size > MAX_DOCUMENT_BYTES) throw new BadRequestException('Document must be 3 MB or smaller');
    const mimeType = sniffMime(file.buffer);
    if (!mimeType) throw new BadRequestException('Document must be a JPEG, PNG or PDF file');

    const profile = await this.prisma.workerProfile.findUnique({ where: { userId }, select: { id: true, verificationStatus: true } });
    if (!profile) throw new BadRequestException('Only workers can submit verification documents');
    if (profile.verificationStatus === 'approved') throw new BadRequestException('You are already verified');

    await this.prisma.$transaction([
      this.prisma.workerDocument.upsert({
        where: { workerProfileId: profile.id },
        create: { workerProfileId: profile.id, mimeType, sizeBytes: file.size, data: file.buffer },
        update: { mimeType, sizeBytes: file.size, data: file.buffer, createdAt: new Date() },
      }),
      this.prisma.workerProfile.update({
        where: { id: profile.id },
        data: { verificationStatus: 'pending', rejectionReason: null, verificationSubmittedAt: new Date() },
      }),
    ]);
    return { verificationStatus: 'pending', message: 'Document received. Verification usually takes 1–2 business days.' };
  }
}
