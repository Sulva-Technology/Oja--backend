export interface CheckoutRequest {
  paymentId: string;
  bookingId: string;
  attempt: number;
  amountCents: number;
  title: string;
  buyerEmail: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
}

export interface CheckoutState {
  status: 'open' | 'paid' | 'expired';
  amountCents: number;
  paymentIntentId?: string;
  chargeId?: string;
}

export interface TransferRequest {
  payoutId: string;
  bookingId: string;
  attempt: number;
  amountCents: number;
  accountId: string;
  chargeId: string | null;
}

export interface RefundRequest {
  refundId: string;
  bookingId: string;
  attempt: number;
  amountCents: number;
  paymentIntentId: string;
}

export type PaymentEvent =
  | { type: 'checkout'; sessionId: string }
  | { type: 'account'; accountId: string; payoutsEnabled: boolean }
  | { type: 'chargeback'; paymentIntentId: string }
  | { type: 'ignored' };

/** Everything Oja needs from a payment company. Add another country or company by implementing this. */
export abstract class PaymentProvider {
  abstract createCheckout(req: CheckoutRequest): Promise<{ sessionId: string; url: string }>;
  abstract getCheckout(sessionId: string): Promise<CheckoutState>;
  /** Closes an unpaid checkout so it can no longer be paid. */
  abstract expireCheckout(sessionId: string): Promise<void>;
  /** Must return the original refund when called again for the same refundId. */
  abstract refund(req: RefundRequest): Promise<{ ref: string }>;
  /** Must return the original transfer when called again for the same payoutId. */
  abstract transfer(req: TransferRequest): Promise<{ ref: string }>;
  abstract createAccount(worker: { id: string; email: string }): Promise<string>;
  abstract accountOnboardingUrl(accountId: string, returnUrl: string): Promise<string>;
  abstract accountDashboardUrl(accountId: string): Promise<string>;
  abstract accountReady(accountId: string): Promise<boolean>;
  /** Verifies the signature and translates the event. Throws when the signature is wrong. */
  abstract parseWebhook(rawBody: Buffer, signature: string): PaymentEvent;
}
