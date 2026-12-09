import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { BOOKING_STATUSES } from '../booking-state';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateBookingDto {
  @ApiProperty({ description: 'User id of the worker' })
  @IsUUID()
  workerId!: string;

  @ApiProperty({ description: 'Service category id' })
  @IsUUID()
  serviceId!: string;

  @ApiProperty({ example: '2026-12-20T10:00:00.000Z' })
  @IsDateString()
  scheduledDate!: string;

  @ApiProperty({ description: 'Offered price in Naira. The worker must accept it before any payment.' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  price!: number;

  @ApiPropertyOptional()
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @ApiPropertyOptional()
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;
}

export class UpdateBookingStatusDto {
  @ApiProperty({ enum: BOOKING_STATUSES })
  @IsIn(BOOKING_STATUSES)
  status!: string;

  @ApiPropertyOptional({ description: 'Why (used for cancellations)' })
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class OpenDisputeDto {
  @ApiProperty()
  @Transform(trim)
  @IsString()
  @MinLength(10, { message: 'Please describe the problem (at least 10 characters)' })
  @MaxLength(2000)
  reason!: string;
}

export class CreateReviewDto {
  @ApiProperty({ minimum: 1, maximum: 5 })
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiPropertyOptional()
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ResolveDisputeDto {
  @ApiProperty({ enum: ['release', 'refund'], description: 'release = pay the worker, refund = return money to the buyer' })
  @IsIn(['release', 'refund'])
  resolution!: 'release' | 'refund';

  @ApiProperty()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  note!: string;
}
