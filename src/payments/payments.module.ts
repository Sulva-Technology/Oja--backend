import { Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { PAYMENT_PROVIDER, PaymentProvider } from './providers/payment-provider';
import { PaystackProvider } from './providers/paystack.provider';
import { MockProvider } from './providers/mock.provider';
import { PaymentsService } from './payments.service';
import { PayoutsService } from './payouts.service';
import { PaymentsController } from './payments.controller';
import { PaymentsScheduler } from './payments.scheduler';
import { IdempotencyService } from './idempotency.service';

@Module({
  controllers: [PaymentsController],
  providers: [
    {
      provide: PAYMENT_PROVIDER,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig): PaymentProvider =>
        c.payment.provider === 'paystack'
          ? new PaystackProvider(c.payment.paystackSecretKey, c.payment.paystackBaseUrl)
          : new MockProvider(c.payment.webhookSecret, c.urls.buyer),
    },
    PaymentsService,
    PayoutsService,
    PaymentsScheduler,
    IdempotencyService,
  ],
  exports: [PaymentsService, PAYMENT_PROVIDER],
})
export class PaymentsModule {}
