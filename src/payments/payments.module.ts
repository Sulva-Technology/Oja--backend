import {
  BadRequestException, Controller, Get, Global, Headers, HttpCode, Logger, Module, NotFoundException, Param, Post, RawBodyRequest,
  Req, Res, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, Roles, VerifiedEmail } from '../auth/guards';
import { dollars } from '../common/people';
import { config } from '../config';
import { EscrowService } from './escrow.service';
import { PaymentProvider } from './provider';
import { SandboxProvider } from './sandbox.provider';
import { StripeProvider } from './stripe.provider';

@ApiExcludeController()
@SkipThrottle()
@Controller('payments/webhooks')
export class WebhookController {
  private readonly logger = new Logger(WebhookController.name);

  constructor(private provider: PaymentProvider, private escrow: EscrowService) {}

  @Post('stripe') @HttpCode(200)
  async stripe(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature = '') {
    if (config.paymentsProvider !== 'stripe') throw new NotFoundException();
    let event: ReturnType<PaymentProvider['parseWebhook']>;
    try {
      event = this.provider.parseWebhook(req.rawBody ?? Buffer.alloc(0), signature);
    } catch (e) {
      this.logger.warn(`Rejected webhook: ${(e as Error).message}`);
      throw new BadRequestException('Invalid signature');
    }
    if (event.type === 'checkout') await this.escrow.syncCheckout(event.sessionId);
    if (event.type === 'account') await this.escrow.setPayoutsEnabled(event.accountId, event.payoutsEnabled);
    if (event.type === 'chargeback') await this.escrow.chargeback(event.paymentIntentId);
    return { received: true };
  }
}

@ApiTags('Worker payouts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Roles('worker')
@Controller('worker/payouts')
export class WorkerPayoutsController {
  constructor(private escrow: EscrowService) {}

  @VerifiedEmail()
  @Post('setup') @HttpCode(200)
  async setup(@CurrentUser() user: AuthUser) {
    return { url: await this.escrow.onboardingUrl(user) };
  }

  @Post('dashboard') @HttpCode(200)
  async dashboard(@CurrentUser() user: AuthUser) {
    return { url: await this.escrow.dashboardUrl(user.id) };
  }

  @Post('refresh') @HttpCode(200)
  refresh(@CurrentUser() user: AuthUser) {
    return this.escrow.refreshAccount(user.id);
  }
}

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui;max-width:420px;margin:12vh auto;padding:0 20px;line-height:1.5}
button,a{display:block;width:100%;box-sizing:border-box;padding:14px;margin-top:12px;border-radius:10px;font:inherit;text-align:center;text-decoration:none}
button{background:#111;color:#fff;border:0;cursor:pointer}a{color:#333;border:1px solid #ccc}
.tag{background:#fde68a;border-radius:6px;padding:2px 8px;font-size:13px}</style>
<span class="tag">Sandbox: no real money moves</span>${body}`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Stand-in for Stripe's hosted pages during development. Answers 404 unless the sandbox is active. */
@ApiExcludeController()
@Controller('payments/sandbox')
export class SandboxController {
  constructor(private provider: PaymentProvider, private escrow: EscrowService) {}

  private sandbox(): SandboxProvider {
    if (!(this.provider instanceof SandboxProvider)) throw new NotFoundException();
    return this.provider;
  }

  private html(res: Response, content: string) {
    res.removeHeader('Content-Security-Policy');
    res.type('html').send(content);
  }

  @Get('checkout/:id')
  checkoutPage(@Param('id') id: string, @Res() res: Response) {
    const c = this.sandbox().checkouts.get(id);
    if (!c || c.status === 'expired') throw new NotFoundException('This checkout has expired');
    this.html(res, page('Sandbox checkout', `<h1>${dollars(c.amountCents)}</h1><p>${escapeHtml(c.title)}</p>
<form method="post"><button>Pay ${dollars(c.amountCents)}</button></form><a href="${escapeHtml(c.cancelUrl)}">Go back without paying</a>`));
  }

  @Post('checkout/:id')
  async pay(@Param('id') id: string, @Res() res: Response) {
    const c = this.sandbox().pay(id);
    if (!c) throw new NotFoundException('This checkout has expired');
    await this.escrow.syncCheckout(id);
    res.removeHeader('Content-Security-Policy');
    res.redirect(303, c.successUrl);
  }

  @Get('account/:id')
  accountPage(@Param('id') id: string, @Res() res: Response) {
    if (!this.sandbox().accounts.has(id)) throw new NotFoundException();
    this.html(res, page('Sandbox payout setup', `<h1>Payout setup</h1><p>With Stripe, the worker enters bank and identity details here.</p>
<form method="post"><button>Finish setup</button></form>`));
  }

  @Post('account/:id')
  async finishAccount(@Param('id') id: string, @Res() res: Response) {
    const account = this.sandbox().accounts.get(id);
    if (!account) throw new NotFoundException();
    account.ready = true;
    await this.escrow.setPayoutsEnabled(id, true);
    res.removeHeader('Content-Security-Policy');
    res.redirect(303, account.returnUrl);
  }
}

@Global()
@Module({
  controllers: [WebhookController, WorkerPayoutsController, SandboxController],
  providers: [
    EscrowService,
    {
      provide: PaymentProvider,
      useFactory: () => (config.paymentsProvider === 'stripe' ? new StripeProvider() : new SandboxProvider()),
    },
  ],
  exports: [EscrowService, PaymentProvider],
})
export class PaymentsModule {}
