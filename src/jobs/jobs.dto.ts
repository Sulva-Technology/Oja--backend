import { Type } from 'class-transformer';
import { IsDate, IsOptional, IsUUID } from 'class-validator';
import { AddressDto } from '../bookings/bookings.dto';
import { Cents, Text } from '../common/dto';

export class CreateJobDto extends AddressDto {
  @Text(120, 5) title!: string;
  @IsUUID() categoryId!: string;
  @IsOptional() @Text(3000, 0) description?: string;
  @IsOptional() @Cents() budgetCents?: number;
  @Type(() => Date) @IsDate({ message: 'Choose a date and time' }) scheduledAt!: Date;
}

export class ApplyDto {
  @Text(2000, 5) message!: string;
  @Cents() priceCents!: number;
}
