import { Prisma } from '@prisma/client';
import { counterpartSelect } from '../common/selects';

/** Standard booking projection: counterpart users expose id + name only. */
export const bookingInclude = {
  service: { select: { id: true, name: true } },
  buyer: { select: counterpartSelect },
  worker: { select: counterpartSelect },
} satisfies Prisma.BookingInclude;
