import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { PaginationDto } from '../../common/pagination.dto';
import { PASSWORD_MESSAGE, PASSWORD_REGEX } from '../../auth/dto/auth.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class ListUsersDto extends PaginationDto {
  @ApiPropertyOptional({ enum: ['buyer', 'worker', 'admin'] }) @IsOptional() @IsIn(['buyer', 'worker', 'admin']) role?: string;
  @ApiPropertyOptional({ enum: ['active', 'suspended', 'deactivated'] }) @IsOptional() @IsIn(['active', 'suspended', 'deactivated']) status?: string;
  @ApiPropertyOptional() @Transform(trim) @IsOptional() @IsString() @MaxLength(100) q?: string;
}

export class SuspendUserDto {
  @ApiProperty() @IsBoolean() suspended!: boolean;
  @ApiPropertyOptional() @Transform(trim) @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class UpdateRoleDto {
  @ApiProperty({ enum: ['buyer', 'worker', 'admin'] }) @IsIn(['buyer', 'worker', 'admin']) role!: string;
  @ApiPropertyOptional({ enum: ['super_admin', 'support_agent', 'finance', 'moderator'] }) @IsOptional() @IsIn(['super_admin', 'support_agent', 'finance', 'moderator']) tier?: string;
}

export class CreateAdminDto {
  @ApiProperty() @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value)) @IsEmail() email!: string;
  @ApiProperty() @Transform(trim) @IsString() @MinLength(2) @MaxLength(100) name!: string;
  @ApiProperty() @IsString() @Matches(PASSWORD_REGEX, { message: PASSWORD_MESSAGE }) password!: string;
  @ApiProperty({ enum: ['super_admin', 'support_agent', 'finance', 'moderator'] }) @IsIn(['super_admin', 'support_agent', 'finance', 'moderator']) tier!: string;
}

export class ReviewVerificationDto {
  @ApiProperty({ enum: ['approved', 'rejected'] }) @IsIn(['approved', 'rejected']) status!: 'approved' | 'rejected';
  @ApiPropertyOptional({ description: 'Required when rejecting' }) @Transform(trim) @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class ReviewReportDto {
  @ApiProperty({ enum: ['reviewed', 'dismissed'] }) @IsIn(['reviewed', 'dismissed']) status!: 'reviewed' | 'dismissed';
}

export class ListByStatusDto extends PaginationDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(30) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(30) type?: string;
}

export class AnalyticsDto {
  @ApiPropertyOptional({ default: 30 }) @IsOptional() @Type(() => Number) @IsInt() @Min(7) @Max(365) days?: number;
}
export { IsNotEmpty };
