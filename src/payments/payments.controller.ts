import { Body, Controller, Get, Headers, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { AdminTiers, Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';
import { PaymentsService } from './payments.service';
import { IdempotencyService } from './idempotency.service';
import { PayoutsService, SetBankDto } from './payouts.service';

class BookingRefDto {
  @ApiProperty() @IsUUID() bookingId!: string;
}

class RefundDto extends BookingRefDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}

@ApiTags('Payments')
@Controller()
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly payouts: PayoutsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('buyer')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('payments/initialize')
  @ApiOperation({ summary: 'Start paying for an accepted booking into escrow — returns the gateway checkout URL' })
  initialize(@CurrentUser() user: AuthUser, @Body() dto: BookingRefDto) {
    return this.payments.initialize(user.userId, dto.bookingId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('buyer')
  @Get('payments/verify/:reference')
  @ApiOperation({ summary: 'Confirm a payment after returning from the gateway' })
  verify(@CurrentUser() user: AuthUser, @Param('reference') reference: string) {
    return this.payments.verifyCharge(user.userId, reference);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('buyer', 'admin')
  @HttpCode(200)
  @Post('payments/release')
  @ApiHeader({ name: 'idempotency-key', required: false })
  @ApiOperation({ summary: 'Release escrow to the worker (buyer confirms delivery; finance admins may override)' })
  release(@CurrentUser() user: AuthUser, @Headers('idempotency-key') key: string | undefined, @Body() dto: BookingRefDto) {
    const actor = user.role === 'admin' ? ({ kind: 'admin', userId: user.userId, tier: user.tier } as const) : ({ kind: 'buyer', userId: user.userId } as const);
    return this.idempotency.run(user.userId, key, 'release', dto.bookingId, () => this.payments.release(dto.bookingId, actor));
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @AdminTiers('finance')
  @HttpCode(200)
  @Post('payments/refund')
  @ApiHeader({ name: 'idempotency-key', required: false })
  @ApiOperation({ summary: 'Refund escrowed funds to the buyer (finance admins)' })
  refund(@CurrentUser() user: AuthUser, @Headers('idempotency-key') key: string | undefined, @Body() dto: RefundDto) {
    return this.idempotency.run(user.userId, key, 'refund', dto.bookingId, () => this.payments.refundEscrow(dto.bookingId, dto.reason));
  }

  /** Gateway → us. Authenticated by HMAC signature over the raw body, not by JWT. */
  @SkipThrottle()
  @HttpCode(200)
  @Post('payments/webhook')
  @ApiOperation({ summary: 'Payment gateway webhook (signature-verified)' })
  webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-paystack-signature') signature?: string) {
    return this.payments.handleWebhook(req.rawBody, signature);
  }

  // ── Worker money ──

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('worker')
  @Get('workers/me/earnings')
  @ApiOperation({ summary: 'Escrow balance, pending/paid payouts and bank account' })
  earnings(@CurrentUser() user: AuthUser) {
    return this.payments.earnings(user.userId);
  }

  @Get('banks')
  @ApiOperation({ summary: 'Supported Nigerian banks (public)' })
  banks() {
    return this.payouts.listBanks();
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('worker')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('workers/me/bank')
  @ApiOperation({ summary: 'Set the bank account earnings are paid to (verified with the bank)' })
  setBank(@CurrentUser() user: AuthUser, @Body() dto: SetBankDto) {
    return this.payouts.setBank(user.userId, dto);
  }
}
