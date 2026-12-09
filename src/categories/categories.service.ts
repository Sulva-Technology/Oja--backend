import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';

export class CategoryDto {
  @ApiPropertyOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  icon?: string;

  @ApiPropertyOptional({ description: 'Platform commission as a fraction, e.g. 0.1 = 10%' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(0.5)
  commissionRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateCategoryDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60) name?: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsString() @MaxLength(40) icon?: string;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) @Max(0.5) commissionRate?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

@Injectable()
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  listActive() {
    return this.prisma.serviceCategory.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, description: true, icon: true },
    });
  }

  async listAll() {
    const rows = await this.prisma.serviceCategory.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { bookings: true, workers: true } } },
    });
    return rows.map(({ _count, ...c }) => ({ ...c, bookingCount: _count.bookings, workerCount: _count.workers }));
  }

  async create(dto: CategoryDto) {
    try {
      return await this.prisma.serviceCategory.create({ data: dto });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('A category with that name already exists');
      throw e;
    }
  }

  async update(id: string, dto: UpdateCategoryDto) {
    const exists = await this.prisma.serviceCategory.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Category not found');
    try {
      return await this.prisma.serviceCategory.update({ where: { id }, data: dto });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('A category with that name already exists');
      throw e;
    }
  }

  /** Categories referenced by bookings/jobs are deactivated, never deleted, to preserve history. */
  async remove(id: string) {
    const used = await this.prisma.serviceCategory.findUnique({
      where: { id },
      include: { _count: { select: { bookings: true, jobs: true } } },
    });
    if (!used) throw new NotFoundException('Category not found');
    if (used._count.bookings + used._count.jobs > 0) {
      await this.prisma.serviceCategory.update({ where: { id }, data: { active: false } });
      return { message: 'Category is in use, so it was deactivated instead of deleted', deactivated: true };
    }
    await this.prisma.serviceCategory.delete({ where: { id } });
    return { message: 'Category deleted', deactivated: false };
  }
}
