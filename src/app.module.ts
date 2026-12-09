import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { ConfigModule } from './config/config';
import { PrismaModule } from './prisma/prisma.module';
import { MailModule } from './mail/mail.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AuditModule } from './audit/audit.service';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { CategoriesModule } from './categories/categories.module';
import { WorkersModule } from './workers/workers.module';
import { BookingsModule } from './bookings/bookings.module';
import { PaymentsModule } from './payments/payments.module';
import { JobsModule } from './jobs/jobs.module';
import { ChatModule } from './chat/chat.module';
import { ReferralsModule } from './referrals/referrals.module';
import { AdminModule } from './admin/admin.module';
import { HealthModule } from './health/health.module';
import { MaintenanceService } from './common/maintenance.service';
import { PrismaService } from './prisma/prisma.service';
import { PrismaThrottlerStorage } from './common/prisma-throttler.storage';
import { AppThrottlerGuard } from './auth/auth-throttler.guard';
import { DecimalInterceptor } from './common/decimal.interceptor';

@Module({
  imports: [
    ConfigModule,
    ScheduleModule.forRoot(),
    // Baseline: 120 requests/min per client. Sensitive routes override with tighter limits.
    // Counters live in Postgres so limits hold across restarts and across several API instances.
    PrismaModule,
    ThrottlerModule.forRootAsync({
      imports: [PrismaModule],
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => ({
        throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        storage: new PrismaThrottlerStorage(prisma),
      }),
    }),
    MailModule,
    NotificationsModule,
    AuditModule,
    AuthModule,
    UsersModule,
    CategoriesModule,
    WorkersModule,
    PaymentsModule,
    BookingsModule,
    JobsModule,
    ChatModule,
    ReferralsModule,
    AdminModule,
    HealthModule,
  ],
  providers: [
    MaintenanceService,
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_INTERCEPTOR, useClass: DecimalInterceptor },
  ],
})
export class AppModule {}
