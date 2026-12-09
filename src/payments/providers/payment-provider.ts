export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** The gateway definitively refused the request (4xx): safe to mark the operation failed. */
export class GatewayRejectedError extends Error {}
/** Outcome unknown (timeout / 5xx / network): the operation may or may not have happened — reconcile, don't assume. */
export class GatewayUnavailableError extends Error {}

export interface InitializeInput {
  email: string;
  amountKobo: number;
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}

export interface VerifiedCharge {
  status: 'success' | 'failed' | 'pending';
  amountKobo: number;
  currency: string;
  reference: string;
}

export type TransferStatus = 'success' | 'pending' | 'failed';

export interface PaymentProvider {
  readonly name: string;
  initialize(input: InitializeInput): Promise<{ authorizationUrl: string; reference: string; accessCode?: string }>;
  verify(reference: string): Promise<VerifiedCharge>;
  transfer(input: { amountKobo: number; recipientCode: string; reference: string; reason: string }): Promise<{ status: TransferStatus; transferCode?: string; failureReason?: string }>;
  /** Returns null when the gateway has never seen this reference. */
  verifyTransfer(reference: string): Promise<{ status: TransferStatus; transferCode?: string; failureReason?: string } | null>;
  refund(input: { reference: string; amountKobo: number; note?: string }): Promise<{ status: 'pending' | 'processed'; refundId?: string }>;
  createRecipient(input: { name: string; accountNumber: string; bankCode: string }): Promise<{ recipientCode: string; accountName: string }>;
  resolveAccount(input: { accountNumber: string; bankCode: string }): Promise<{ accountName: string }>;
  listBanks(): Promise<{ name: string; code: string }[]>;
  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean;
}
