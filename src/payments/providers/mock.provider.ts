import { createHmac } from 'crypto';
import { safeEqual } from '../../common/crypto';
import { InitializeInput, PaymentProvider, VerifiedCharge } from './payment-provider';

/**
 * In-memory gateway for local development and automated tests ONLY. The config
 * loader refuses to boot in production with PAYMENT_PROVIDER=mock.
 * Any initialised reference verifies as paid, so the buyer flow is testable
 * end-to-end without Paystack credentials.
 */
export class MockProvider implements PaymentProvider {
  readonly name = 'mock';
  readonly charges = new Map<string, { amountKobo: number; status: VerifiedCharge['status'] }>();
  readonly transfers = new Map<string, { status: 'success' | 'pending' | 'failed'; amountKobo: number }>();
  readonly refunds: { reference: string; amountKobo: number }[] = [];
  /** Tests set this to simulate gateway failures. */
  failNextTransfer: 'rejected' | 'unavailable' | null = null;

  constructor(private readonly webhookSecret: string, private readonly buyerUrl: string) {}

  async initialize(input: InitializeInput) {
    this.charges.set(input.reference, { amountKobo: input.amountKobo, status: 'success' });
    return { authorizationUrl: `${this.buyerUrl}/bookings?pay=${input.reference}&mock=1`, reference: input.reference, accessCode: 'mock' };
  }

  async verify(reference: string): Promise<VerifiedCharge> {
    const c = this.charges.get(reference);
    if (!c) return { status: 'failed', amountKobo: 0, currency: 'NGN', reference };
    return { status: c.status, amountKobo: c.amountKobo, currency: 'NGN', reference };
  }

  async transfer(input: { amountKobo: number; recipientCode: string; reference: string; reason: string }) {
    if (this.failNextTransfer) {
      const mode = this.failNextTransfer;
      this.failNextTransfer = null;
      const { GatewayRejectedError, GatewayUnavailableError } = await import('./payment-provider');
      throw mode === 'rejected' ? new GatewayRejectedError('Insufficient balance') : new GatewayUnavailableError('timeout');
    }
    this.transfers.set(input.reference, { status: 'success', amountKobo: input.amountKobo });
    return { status: 'success' as const, transferCode: `TRF_${input.reference}` };
  }

  async verifyTransfer(reference: string) {
    const t = this.transfers.get(reference);
    return t ? { status: t.status, transferCode: `TRF_${reference}` } : null;
  }

  async refund(input: { reference: string; amountKobo: number }) {
    this.refunds.push({ reference: input.reference, amountKobo: input.amountKobo });
    return { status: 'pending' as const, refundId: `RF_${this.refunds.length}` };
  }

  async resolveAccount(input: { accountNumber: string; bankCode: string }) {
    return { accountName: `TEST ACCOUNT ${input.accountNumber.slice(-4)}` };
  }

  async createRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
    return { recipientCode: `RCP_${input.bankCode}_${input.accountNumber}`, accountName: input.name };
  }

  async listBanks() {
    return [
      { name: 'Access Bank', code: '044' },
      { name: 'Guaranty Trust Bank', code: '058' },
      { name: 'First Bank of Nigeria', code: '011' },
      { name: 'United Bank for Africa', code: '033' },
      { name: 'Zenith Bank', code: '057' },
    ];
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;
    return safeEqual(createHmac('sha512', this.webhookSecret).update(rawBody).digest('hex'), signature);
  }
}
