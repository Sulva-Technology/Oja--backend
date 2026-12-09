import { Global, Injectable, Module } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Append-only trail of privileged actions. Failure to write an audit row fails the action (never act unrecorded). */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  record(actorId: string, action: string, targetType: string, targetId: string, metadata?: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actorId, action, targetType, targetId, metadata: (metadata ?? {}) as Prisma.InputJsonValue },
    });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
