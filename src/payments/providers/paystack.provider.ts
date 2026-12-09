import { createHmac } from 'crypto';
import { safeEqual } from '../../common/crypto';
import {
  GatewayRejectedError,
  GatewayUnavailableError,
  InitializeInput,
  PaymentProvider,
  TransferStatus,
  VerifiedCharge,
} from './payment-provider';

type FetchLike = typeof fetch;

/** Paystack (Nigeria). All amounts are kobo. https://paystack.com/docs/api */
export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack';

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly http: FetchLike = fetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<T | null> {
    let res: Response;
    try {
      res = await this.http(`${this.baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new GatewayUnavailableError(`Paystack unreachable: ${(e as Error).message}`);
    }
    if (res.status === 404 && opts.allow404) return null;
    const json: any = await res.json().catch(() => ({}));
    if (res.status >= 500 || res.status === 429) throw new GatewayUnavailableError(`Paystack ${res.status}: ${json?.message ?? 'server error'}`);
    if (!res.ok || json?.status === false) throw new GatewayRejectedError(json?.message ?? `Paystack ${res.status}`);
    return json.data as T;
  }

  async initialize(input: InitializeInput) {
    const d = await this.call<{ authorization_url: string; access_code: string; reference: string }>('POST', '/transaction/initialize', {
      email: input.email,
      amount: input.amountKobo,
      currency: 'NGN',
      reference: input.reference,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    });
    return { authorizationUrl: d!.authorization_url, reference: d!.reference, accessCode: d!.access_code };
  }

  async verify(reference: string): Promise<VerifiedCharge> {
    const d = await this.call<{ status: string; amount: number; currency: string; reference: string }>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    const status = d!.status === 'success' ? 'success' : ['failed', 'abandoned', 'reversed'].includes(d!.status) ? 'failed' : 'pending';
    return { status, amountKobo: d!.amount, currency: d!.currency, reference: d!.reference };
  }

  private mapTransfer(d: { status: string; transfer_code?: string; reason?: string }): { status: TransferStatus; transferCode?: string; failureReason?: string } {
    if (d.status === 'success') return { status: 'success', transferCode: d.transfer_code };
    if (['failed', 'reversed', 'blocked', 'rejected', 'otp'].includes(d.status)) {
      return { status: 'failed', transferCode: d.transfer_code, failureReason: d.status === 'otp' ? 'Gateway requires OTP approval — disable transfer OTP in the Paystack dashboard' : `Transfer ${d.status}` };
    }
    return { status: 'pending', transferCode: d.transfer_code };
  }

  async transfer(input: { amountKobo: number; recipientCode: string; reference: string; reason: string }) {
    const d = await this.call<{ status: string; transfer_code: string }>('POST', '/transfer', {
      source: 'balance',
      amount: input.amountKobo,
      recipient: input.recipientCode,
      reference: input.reference,
      reason: input.reason,
      currency: 'NGN',
    });
    return this.mapTransfer(d!);
  }

  async verifyTransfer(reference: string) {
    const d = await this.call<{ status: string; transfer_code: string }>('GET', `/transfer/verify/${encodeURIComponent(reference)}`, undefined, { allow404: true });
    return d ? this.mapTransfer(d) : null;
  }

  async refund(input: { reference: string; amountKobo: number; note?: string }) {
    const d = await this.call<{ status: string; id?: number }>('POST', '/refund', {
      transaction: input.reference,
      amount: input.amountKobo,
      merchant_note: input.note,
    });
    return { status: d!.status === 'processed' ? ('processed' as const) : ('pending' as const), refundId: d!.id !== undefined ? String(d!.id) : undefined };
  }

  async resolveAccount(input: { accountNumber: string; bankCode: string }) {
    const d = await this.call<{ account_name: string }>('GET', `/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`);
    return { accountName: d!.account_name };
  }

  async createRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
    const d = await this.call<{ recipient_code: string; details?: { account_name?: string } }>('POST', '/transferrecipient', {
      type: 'nuban',
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: 'NGN',
    });
    return { recipientCode: d!.recipient_code, accountName: d!.details?.account_name ?? input.name };
  }

  async listBanks() {
    const d = await this.call<{ name: string; code: string; active?: boolean }[]>('GET', '/bank?country=nigeria&currency=NGN&perPage=200');
    return (d ?? []).filter((b) => b.active !== false).map((b) => ({ name: b.name, code: b.code }));
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;
    const expected = createHmac('sha512', this.secretKey).update(rawBody).digest('hex');
    return safeEqual(expected, signature);
  }
}
