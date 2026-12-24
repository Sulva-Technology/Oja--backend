import { Transform, Type } from 'class-transformer';
import { IsDate, IsIn, IsInt, IsNumber, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';
import { Text, Zip } from '../common/dto';

export class AddressDto {
  @Text(200, 3) addressLine!: string;
  @Text(80) city!: string;
  @Transform(({ value }) => String(value).trim().toUpperCase())
  @Matches(/^[A-Z]{2}$/, { message: 'Use the 2-letter state code' }) state!: string;
  @Zip() zip!: string;
}

export class CreateBookingDto extends AddressDto {
  @IsUUID() serviceId!: string;
  /** Needed for services priced by the hour */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 1 }) @Min(0.5) @Max(80) hours?: number;
  @Type(() => Date) @IsDate({ message: 'Choose a date and time' }) scheduledAt!: Date;
  @IsOptional() @Text(2000, 0) notes?: string;
}

export class CancelDto {
  @IsOptional() @Text(500, 0) reason?: string;
}

export class DisputeDto {
  @IsIn(['incomplete', 'quality', 'no_show', 'damage', 'payment', 'other']) category!: string;
  @Text(3000, 10) details!: string;
}

export class DisputeMessageDto {
  @Text(3000) content!: string;
}

export class ReviewDto {
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @Text(2000, 0) comment?: string;
}
