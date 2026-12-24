import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength,
} from 'class-validator';

/** A trimmed, length-limited string. */
export const Text = (max: number, min = 1) =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)),
    IsString(),
    MinLength(min),
    MaxLength(max),
  );

export const Zip = () =>
  applyDecorators(Matches(/^\d{5}$/, { message: 'Enter a 5-digit US zip code' }));

/** $1 to $50,000, in cents. */
export const Cents = () => applyDecorators(IsInt(), Min(100), Max(5_000_000));

export class PageQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize: number = 25;
}

export const paging = (q: PageQuery) => ({ skip: (q.page - 1) * q.pageSize, take: q.pageSize });
