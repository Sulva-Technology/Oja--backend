import Stripe from 'stripe';
import { config } from '../src/config';
import { StripeProvider } from '../src/payments/stripe.provider';

const real = new Stripe('sk_test_unused');
const secret = 'whsec_test';

/** A provider talking to a fake Stripe client that records what it was asked. */
function fake(overrides: Record<string, unknown> = {}) {
  const client = {
    webhooks: real.webhooks,
    checkout: { sessions: { create: jest.fn().mockResolvedValue({ id: 'cs_1', url: 'https://pay' }), retrieve: jest.fn(), expire: jest.fn() } },
    refunds: { create: jest.fn().mockResolvedValue({ id: 're_1', status: 'succeeded' }), list: jest.fn().mockResolvedValue({ data: [] }) },
    transfers: { create: jest.fn().mockResolvedValue({ id: 'tr_1' }), list: jest.fn().mockResolvedValue({ data: [] }) },
    ...overrides,
  };
  return { client, provider: new StripeProvider(client as unknown as Stripe) };
}

const payout = { payoutId: 'p1', bookingId: 'b1', attempt: 1, amountCents: 9000, accountId: 'acct_1', chargeId: 'ch_1' };
const refund = { refundId: 'r1', bookingId: 'b1', attempt: 1, amountCents: 10_000, paymentIntentId: 'pi_1' };

describe('Stripe provider', () => {
  it('creates a checkout for the exact amount', async () => {
    const { client, provider } = fake();
    await provider.createCheckout({
      paymentId: 'pay1', bookingId: 'b1', attempt: 7, amountCents: 12_345, title: 'Deep clean', buyerEmail: 'b@example.com',
      successUrl: 'https://ok', cancelUrl: 'https://no', expiresAt: new Date(1_800_000_000_000),
    });
    const [params, options] = client.checkout.sessions.create.mock.calls[0];
    expect(params).toMatchObject({
      mode: 'payment', expires_at: 1_800_000_000, payment_intent_data: { transfer_group: 'b1' },
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 12_345 } }],
    });
    expect(options.idempotencyKey).toBe('checkout-pay1-7');
  });

  it('transfers from the original charge to the worker account', async () => {
    const { client, provider } = fake();
    expect(await provider.transfer(payout)).toEqual({ ref: 'tr_1' });
    expect(client.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 9000, destination: 'acct_1', source_transaction: 'ch_1', transfer_group: 'b1' }),
      { idempotencyKey: 'payout-p1-1' },
    );
  });

  it('finds an earlier transfer or refund instead of paying twice on retry', async () => {
    const { client, provider } = fake();
    client.transfers.list.mockResolvedValue({ data: [{ id: 'tr_old', metadata: { payoutId: 'p1' }, reversed: false }] });
    client.refunds.list.mockResolvedValue({ data: [{ id: 're_old', metadata: { refundId: 'r1' }, status: 'pending' }] });
    expect(await provider.transfer({ ...payout, attempt: 2 })).toEqual({ ref: 'tr_old' });
    expect(await provider.refund({ ...refund, attempt: 2 })).toEqual({ ref: 're_old' });
    expect(client.transfers.create).not.toHaveBeenCalled();
    expect(client.refunds.create).not.toHaveBeenCalled();
  });

  it('treats a failed refund as a failure', async () => {
    const { client, provider } = fake();
    client.refunds.create.mockResolvedValue({ id: 're_1', status: 'failed', failure_reason: 'lost_or_stolen_card' });
    await expect(provider.refund(refund)).rejects.toThrow('lost_or_stolen_card');
  });

  it('accepts only signed webhooks, from either secret', () => {
    config.stripeWebhookSecrets = ['whsec_other', secret];
    const { provider } = fake();
    const body = JSON.stringify({
      id: 'evt_1', object: 'event', type: 'account.updated',
      data: { object: { id: 'acct_1', payouts_enabled: true, capabilities: { transfers: 'active' } } },
    });
    const signature = real.webhooks.generateTestHeaderString({ payload: body, secret });
    expect(provider.parseWebhook(Buffer.from(body), signature)).toEqual({ type: 'account', accountId: 'acct_1', payoutsEnabled: true });
    expect(() => provider.parseWebhook(Buffer.from(body.replace('acct_1', 'acct_2')), signature)).toThrow();
    expect(() => provider.parseWebhook(Buffer.from(body), '')).toThrow();
  });
});
