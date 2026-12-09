import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { PaginationDto } from '../../common/pagination.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateJobDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(5) @MaxLength(120) title!: string;

  @ApiProperty({ description: 'Service category id (see GET /categories)' })
  @IsUUID() categoryId!: string;

  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(200) location!: string;

  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(100_000_000) budget?: number;

  @ApiPropertyOptional() @IsOptional() @IsDateString() scheduledDate?: string;

  @ApiPropertyOptional() @Transform(trim) @IsOptional() @IsString() @MaxLength(3000) description?: string;
}

export class ApplyDto {
  @ApiProperty() @Transform(trim) @IsString() @MinLength(10, { message: 'Tell the buyer a little about how you will do the job' }) @MaxLength(2000) message!: string;

  @ApiPropertyOptional({ description: 'Your price in Naira; defaults to the buyer\'s budget' })
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(100_000_000) proposedBudget?: number;
}

export class UpdateApplicationDto {
  @ApiProperty({ enum: ['accepted', 'rejected'] }) @IsIn(['accepted', 'rejected']) status!: 'accepted' | 'rejected';
}

export class ListJobsDto extends PaginationDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional() @Transform(trim) @IsOptional() @IsString() @MaxLength(100) q?: string;
}
