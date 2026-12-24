import { Type } from 'class-transformer';
import { IsBoolean, IsDate, IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Cents, PageQuery, Text, Zip } from '../common/dto';

export class SearchWorkersQuery extends PageQuery {
  @IsOptional() @Text(80, 0) q?: string;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @Zip() zip?: string;
  @IsOptional() @IsIn(['rating', 'priceAsc', 'priceDesc']) sort: 'rating' | 'priceAsc' | 'priceDesc' = 'rating';
}

export class UpdateWorkerDto {
  @IsOptional() @Text(100, 0) headline?: string;
  @IsOptional() @Text(2000, 0) bio?: string;
  @IsOptional() @IsBoolean() isAvailable?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(100) serviceRadius?: number;
}

export class ServiceDto {
  @IsUUID() categoryId!: string;
  @Text(100, 3) title!: string;
  @IsOptional() @Text(1000, 0) description?: string;
  @Cents() priceCents!: number;
  @IsIn(['hour', 'fixed']) unit!: 'hour' | 'fixed';
}

export class UpdateServiceDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @Text(100, 3) title?: string;
  @IsOptional() @Text(1000, 0) description?: string;
  @IsOptional() @Cents() priceCents?: number;
  @IsOptional() @IsIn(['hour', 'fixed']) unit?: 'hour' | 'fixed';
  @IsOptional() @IsBoolean() active?: boolean;
}

export class PortfolioDto {
  @IsUUID() fileId!: string;
  @Text(100) title!: string;
  @IsOptional() @Text(60, 0) category?: string;
}

export class TimeOffDto {
  @Text(100) title!: string;
  @Type(() => Date) @IsDate() startsAt!: Date;
  @Type(() => Date) @IsDate() endsAt!: Date;
}

export class VerificationDto {
  @IsUUID() fileId!: string;
}
