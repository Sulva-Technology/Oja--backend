import { createHmac } from 'crypto';
import { GatewayRejectedError, GatewayUnavailableError } from './payment-provider';
import { PaystackProvider } from './paystack.provider';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body as string) : undefined });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { provider: new PaystackProvider('sk_test_secret', 'https://api.paystack.test', http), calls };
}

describe('PaystackProvider', () => {
  it('initialises a charge in kobo/NGN with bearer auth', async () => {
    const { provider, calls } = setup(() => json(200, { status: true, data: { authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: 'ch_1' } }));
    const r = await provider.initialize({ email: 'b@x.com', amountKobo: 1_000_000, reference: 'ch_1', callbackUrl: 'https://shop/cb', metadata: { bookingId: 'b1' } });
    expect(r).toEqual({ authorizationUrl: 'https://checkout.paystack.com/abc', reference: 'ch_1', accessCode: 'abc' });
    expect(calls[0].url).toBe('https://api.paystack.test/transaction/initialize');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer sk_test_secret');
    expect(calls[0].body).toMatchObject({ amount: 1_000_000, currency: 'NGN', reference: 'ch_1', callback_url: 'https://shop/cb', email: 'b@x.com' });
  });

  it.each([
    ['success', 'success'], ['failed', 'failed'], ['abandoned', 'failed'], ['reversed', 'failed'], ['ongoing', 'pending'], ['pending', 'pending'],
  ])('maps charge status %s → %s', async (gateway, ours) => {
    const { provider } = setup(() => json(200, { status: true, data: { status: gateway, amount: 5000, currency: 'NGN', reference: 'r' } }));
    expect((await provider.verify('r')).status).toBe(ours);
  });

  it('classifies 4xx as a definitive rejection and 5xx/429/network as inconclusive', async () => {
    const rejected = setup(() => json(400, { status: false, message: 'Insufficient balance' }));
    await expect(rejected.provider.transfer({ amountKobo: 1, recipientCode: 'RCP', reference: 'po_1', reason: 'x' })).rejects.toThrow(GatewayRejectedError);
    for (const status of [500, 502, 429]) {
      const s = setup(() => json(status, { message: 'boom' }));
      await expect(s.provider.transfer({ amountKobo: 1, recipientCode: 'RCP', reference: 'po_1', reason: 'x' })).rejects.toThrow(GatewayUnavailableError);
    }
    const down = setup(() => { throw new TypeError('fetch failed'); });
    await expect(down.provider.verify('r')).rejects.toThrow(GatewayUnavailableError);
  });

  it('treats status:false in a 200 body as a rejection', async () => {
    const { provider } = setup(() => json(200, { status: false, message: 'Invalid key' }));
    await expect(provider.listBanks()).rejects.toThrow(GatewayRejectedError);
  });

  it('maps transfer outcomes, including OTP-required as a failure', async () => {
    const t = (status: string) => setup(() => json(200, { status: true, data: { status, transfer_code: 'TRF_1' } })).provider.transfer({ amountKobo: 1, recipientCode: 'R', reference: 'po', reason: 'x' });
    expect(await t('success')).toMatchObject({ status: 'success', transferCode: 'TRF_1' });
    expect(await t('pending')).toMatchObject({ status: 'pending' });
    expect(await t('reversed')).toMatchObject({ status: 'failed' });
    expect(await t('otp')).toMatchObject({ status: 'failed', failureReason: expect.stringMatching(/OTP/) });
  });

  it('returns null for an unknown transfer reference so callers can safely send', async () => {
    const { provider } = setup(() => json(404, { status: false, message: 'Transfer not found' }));
    expect(await provider.verifyTransfer('po_unknown')).toBeNull();
  });

  it('requests refunds against the original reference', async () => {
    const { provider, calls } = setup(() => json(200, { status: true, data: { status: 'pending', id: 99 } }));
    expect(await provider.refund({ reference: 'ch_1', amountKobo: 500_000, note: 'n' })).toEqual({ status: 'pending', refundId: '99' });
    expect(calls[0].body).toMatchObject({ transaction: 'ch_1', amount: 500_000 });
  });

  it('url-encodes user-controlled path/query values', async () => {
    const { provider, calls } = setup(() => json(200, { status: true, data: { account_name: 'A B' } }));
    await provider.resolveAccount({ accountNumber: '01 23&x=1', bankCode: '058' });
    expect(calls[0].url).toContain('account_number=01%2023%26x%3D1');
  });

  describe('webhook signatures', () => {
    const { provider } = setup(() => json(200, {}));
    const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ch_1' } }));
    const sig = createHmac('sha512', 'sk_test_secret').update(body).digest('hex');

    it('accepts the genuine signature', () => expect(provider.verifyWebhookSignature(body, sig)).toBe(true));
    it('rejects a missing, wrong or truncated signature', () => {
      expect(provider.verifyWebhookSignature(body, undefined)).toBe(false);
      expect(provider.verifyWebhookSignature(body, 'a'.repeat(128))).toBe(false);
      expect(provider.verifyWebhookSignature(body, sig.slice(0, -1))).toBe(false);
    });
    it('rejects a valid signature replayed over a modified body', () => {
      const tampered = Buffer.from(body.toString().replace('ch_1', 'ch_2'));
      expect(provider.verifyWebhookSignature(tampered, sig)).toBe(false);
    });
  });
});
