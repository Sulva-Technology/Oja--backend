import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { toPlain } from '../common/decimal.interceptor';

/**
 * Same (user, Idempotency-Key) → same result, executed once. The state-machine
 * guards in PaymentsService make every money action safe to retry on their own;
 * this adds exact response replay for clients that send the header.
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  async run<T>(userId: string, key: string | undefined, action: string, bookingId: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    if (key.length > 128) throw new ConflictException('Idempotency-Key too long');
    try {
      await this.prisma.paymentIdempotency.create({ data: { userId, key, action, bookingId } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const existing = await this.prisma.paymentIdempotency.findUnique({ where: { userId_key: { userId, key } } });
        if (existing?.response) return existing.response as T;
        throw new ConflictException('A request with this Idempotency-Key is still being processed');
      }
      throw e;
    }
    try {
      const result = await fn();
      await this.prisma.paymentIdempotency.update({
        where: { userId_key: { userId, key } },
        data: { response: toPlain(result) as Prisma.InputJsonValue },
      });
      return result;
    } catch (e) {
      // Let the client retry the same key after a failure.
      await this.prisma.paymentIdempotency.delete({ where: { userId_key: { userId, key } } }).catch(() => undefined);
      throw e;
    }
  }
}
