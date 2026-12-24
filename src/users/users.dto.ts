import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { Text, Zip } from '../common/dto';

export class UpdateMeDto {
  @IsOptional() @Text(80, 2) name?: string;
  @IsOptional() @Matches(/^\+?[\d\s().-]{7,20}$/, { message: 'Enter a valid phone number' }) phone?: string;
  @IsOptional() @Text(200) addressLine?: string;
  @IsOptional() @Text(80) city?: string;
  @IsOptional() @Transform(({ value }) => String(value).trim().toUpperCase())
  @Matches(/^[A-Z]{2}$/, { message: 'Use the 2-letter state code' }) state?: string;
  @IsOptional() @Zip() zip?: string;
  @IsOptional() @IsUUID() avatarFileId?: string;
}

export class ReportDto {
  @Text(1000, 3) reason!: string;
  @IsIn(['profile', 'message', 'review']) context!: string;
  @IsOptional() @IsUUID() reviewId?: string;
}

export class DeleteAccountDto {
  @IsString() @MaxLength(200) password!: string;
}
