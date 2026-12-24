import { randomUUID } from 'crypto';
import { config } from '../config';
import { CheckoutRequest, CheckoutState, PaymentEvent, PaymentProvider, RefundRequest, TransferRequest } from './provider';

/** Pretend payments for development and tests. The server refuses to start with this in production. */
export class SandboxProvider extends PaymentProvider {
  readonly checkouts = new Map<string, CheckoutState & { successUrl: string; cancelUrl: string; title: string }>();
  readonly accounts = new Map<string, { ready: boolean; returnUrl: string }>();
  readonly refunds: RefundRequest[] = [];
  readonly transfers: TransferRequest[] = [];
  /** Tests set this to make the next refund or transfer fail. */
  failNext: string | null = null;

  private maybeFail() {
    if (this.failNext) {
      const message = this.failNext;
      this.failNext = null;
      throw new Error(message);
    }
  }

  async createCheckout(req: CheckoutRequest) {
    const sessionId = `sandbox_${randomUUID()}`;
    this.checkouts.set(sessionId, {
      status: 'open', amountCents: req.amountCents, successUrl: req.successUrl, cancelUrl: req.cancelUrl, title: req.title,
    });
    return { sessionId, url: `${config.apiUrl}/api/v1/payments/sandbox/checkout/${sessionId}` };
  }

  async getCheckout(sessionId: string): Promise<CheckoutState> {
    // A restarted dev server has forgotten its sessions; treat those as abandoned.
    return this.checkouts.get(sessionId) ?? { status: 'expired', amountCents: 0 };
  }

  async expireCheckout(sessionId: string) {
    const c = this.checkouts.get(sessionId);
    if (c?.status === 'paid') throw new Error('Already paid');
    if (c) c.status = 'expired';
  }

  pay(sessionId: string) {
    const c = this.checkouts.get(sessionId);
    if (!c || c.status === 'expired') return null;
    c.status = 'paid';
    c.paymentIntentId ??= `sandbox_pi_${randomUUID()}`;
    c.chargeId ??= `sandbox_ch_${randomUUID()}`;
    return c;
  }

  async refund(req: RefundRequest) {
    this.maybeFail();
    if (!this.refunds.some((r) => r.refundId === req.refundId)) this.refunds.push(req);
    return { ref: `sandbox_re_${req.refundId}` };
  }

  async transfer(req: TransferRequest) {
    this.maybeFail();
    if (!this.transfers.some((t) => t.payoutId === req.payoutId)) this.transfers.push(req);
    return { ref: `sandbox_tr_${req.payoutId}` };
  }

  async createAccount(worker: { id: string }) {
    const id = `sandbox_acct_${worker.id}`;
    if (!this.accounts.has(id)) this.accounts.set(id, { ready: false, returnUrl: '' });
    return id;
  }

  async accountOnboardingUrl(accountId: string, returnUrl: string) {
    this.accounts.set(accountId, { ready: this.accounts.get(accountId)?.ready ?? false, returnUrl });
    return `${config.apiUrl}/api/v1/payments/sandbox/account/${accountId}`;
  }

  async accountDashboardUrl() {
    return `${config.workerUrl}/earnings`;
  }

  async accountReady(accountId: string) {
    return this.accounts.get(accountId)?.ready ?? false;
  }

  parseWebhook(): PaymentEvent {
    return { type: 'ignored' };
  }
}
