import Stripe from 'stripe';
import { config } from '../config';
import {
  CheckoutRequest, CheckoutState, PaymentEvent, PaymentProvider, RefundRequest, TransferRequest,
} from './provider';

const idOf = (ref: string | { id: string } | null | undefined) =>
  typeof ref === 'string' ? ref : ref?.id;

/**
 * Stripe Connect with separate charges and transfers: the buyer pays Oja's Stripe balance, and the
 * worker's share is transferred only when the work is approved.
 */
export class StripeProvider extends PaymentProvider {
  constructor(private stripe = new Stripe(config.stripeSecretKey, { maxNetworkRetries: 2 })) {
    super();
  }

  async createCheckout(req: CheckoutRequest) {
    const session = await this.stripe.checkout.sessions.create(
      {
        mode: 'payment',
        allowed_payment_method_types: ['card'],
        customer_email: req.buyerEmail,
        client_reference_id: req.bookingId,
        line_items: [
          {
            quantity: 1,
            price_data: { currency: 'usd', unit_amount: req.amountCents, product_data: { name: req.title } },
          },
        ],
        payment_intent_data: { transfer_group: req.bookingId, metadata: { bookingId: req.bookingId } },
        metadata: { bookingId: req.bookingId, paymentId: req.paymentId },
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        expires_at: Math.floor(req.expiresAt.getTime() / 1000),
      },
      { idempotencyKey: `checkout-${req.paymentId}-${req.attempt}` },
    );
    if (!session.url) throw new Error('Stripe returned no checkout address');
    return { sessionId: session.id, url: session.url };
  }

  async getCheckout(sessionId: string): Promise<CheckoutState> {
    const s = await this.stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
    const intent = typeof s.payment_intent === 'object' ? s.payment_intent : null;
    return {
      status: s.payment_status === 'paid' ? 'paid' : s.status === 'expired' ? 'expired' : 'open',
      amountCents: s.amount_total ?? 0,
      paymentIntentId: idOf(s.payment_intent),
      chargeId: idOf(intent?.latest_charge),
    };
  }

  async expireCheckout(sessionId: string) {
    await this.stripe.checkout.sessions.expire(sessionId);
  }

  async refund(req: RefundRequest) {
    // Stripe forgets idempotency keys after a day, so look for an earlier success before retrying.
    if (req.attempt > 1) {
      const existing = await this.stripe.refunds.list({ payment_intent: req.paymentIntentId, limit: 100 });
      const mine = existing.data.find((r) => r.metadata?.refundId === req.refundId && r.status !== 'failed' && r.status !== 'canceled');
      if (mine) return { ref: mine.id };
    }
    const refund = await this.stripe.refunds.create(
      {
        payment_intent: req.paymentIntentId,
        amount: req.amountCents,
        metadata: { refundId: req.refundId, bookingId: req.bookingId },
      },
      { idempotencyKey: `refund-${req.refundId}-${req.attempt}` },
    );
    if (refund.status === 'failed' || refund.status === 'canceled') {
      throw new Error(`Stripe refund ${refund.status}: ${refund.failure_reason ?? 'no reason given'}`);
    }
    return { ref: refund.id };
  }

  async transfer(req: TransferRequest) {
    if (req.attempt > 1) {
      const existing = await this.stripe.transfers.list({ transfer_group: req.bookingId, limit: 100 });
      const mine = existing.data.find((t) => t.metadata?.payoutId === req.payoutId && !t.reversed);
      if (mine) return { ref: mine.id };
    }
    const transfer = await this.stripe.transfers.create(
      {
        amount: req.amountCents,
        currency: 'usd',
        destination: req.accountId,
        source_transaction: req.chargeId ?? undefined,
        transfer_group: req.bookingId,
        metadata: { payoutId: req.payoutId, bookingId: req.bookingId },
      },
      { idempotencyKey: `payout-${req.payoutId}-${req.attempt}` },
    );
    return { ref: transfer.id };
  }

  async createAccount(worker: { id: string; email: string }) {
    const account = await this.stripe.accounts.create(
      {
        country: 'US',
        email: worker.email,
        controller: {
          fees: { payer: 'application' },
          losses: { payments: 'application' },
          stripe_dashboard: { type: 'express' },
        },
        capabilities: { transfers: { requested: true } },
        business_type: 'individual',
        metadata: { workerId: worker.id },
      },
      { idempotencyKey: `account-${worker.id}` },
    );
    return account.id;
  }

  async accountOnboardingUrl(accountId: string, returnUrl: string) {
    const link = await this.stripe.accountLinks.create({
      account: accountId, type: 'account_onboarding', refresh_url: returnUrl, return_url: returnUrl,
    });
    return link.url;
  }

  async accountDashboardUrl(accountId: string) {
    return (await this.stripe.accounts.createLoginLink(accountId)).url;
  }

  async accountReady(accountId: string) {
    return this.isReady(await this.stripe.accounts.retrieve(accountId));
  }

  private isReady(a: Stripe.Account) {
    return a.payouts_enabled && a.capabilities?.transfers === 'active';
  }

  parseWebhook(rawBody: Buffer, signature: string): PaymentEvent {
    let event: Stripe.Event | undefined;
    let failure: unknown;
    for (const secret of config.stripeWebhookSecrets) {
      try {
        event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);
        break;
      } catch (e) {
        failure = e;
      }
    }
    if (!event) throw failure ?? new Error('No webhook secret configured');

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.expired':
        return { type: 'checkout', sessionId: event.data.object.id };
      case 'account.updated':
        return { type: 'account', accountId: event.data.object.id, payoutsEnabled: this.isReady(event.data.object) };
      case 'charge.dispute.created': {
        const paymentIntentId = idOf(event.data.object.payment_intent);
        return paymentIntentId ? { type: 'chargeback', paymentIntentId } : { type: 'ignored' };
      }
      default:
        return { type: 'ignored' };
    }
  }
}
