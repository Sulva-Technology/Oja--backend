import { AdminTier } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsEnum, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { PageQuery, Text } from '../common/dto';

export class UsersQuery extends PageQuery {
  @IsOptional() @Text(100, 0) q?: string;
  @IsOptional() @IsIn(['buyer', 'worker', 'admin']) role?: 'buyer' | 'worker' | 'admin';
  @IsOptional() @IsIn(['active', 'suspended', 'banned', 'deactivated', 'deleted'])
  status?: 'active' | 'suspended' | 'banned' | 'deactivated' | 'deleted';
}

export class UserStatusDto {
  @IsIn(['active', 'suspended', 'banned']) status!: 'active' | 'suspended' | 'banned';
  @IsOptional() @Text(500, 0) reason?: string;
}

export class VerificationDecisionDto {
  @IsBoolean() approve!: boolean;
  @IsOptional() @Text(500, 0) note?: string;
}

export class TransactionsQuery extends PageQuery {
  @IsOptional() @IsIn(['held', 'released', 'refunded', 'split']) escrow?: 'held' | 'released' | 'refunded' | 'split';
  @IsOptional() @Text(100, 0) q?: string;
}

export class MessageDto {
  @Text(4000) content!: string;
}

export class ResolveDisputeDto {
  @IsIn(['refund', 'release', 'split']) outcome!: 'refund' | 'release' | 'split';
  /** Only for a split: how much the buyer gets back */
  @IsOptional() @IsInt() @Min(1) refundCents?: number;
  @Text(2000, 5) resolution!: string;
}

export class ReportDecisionDto {
  @IsIn(['removed', 'escalated', 'dismissed']) status!: 'removed' | 'escalated' | 'dismissed';
}

export class CategoryDto {
  @Text(60, 2) name!: string;
  @IsOptional() @Text(8, 0) icon?: string;
  @IsInt() @Min(0) @Max(5000) commissionBps!: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class InviteAdminDto {
  @Transform(({ value }) => String(value).trim().toLowerCase()) @IsEmail() email!: string;
  @Text(80, 2) name!: string;
  @IsEnum(AdminTier) tier!: AdminTier;
}

export class TierDto {
  @IsEnum(AdminTier) tier!: AdminTier;
}
