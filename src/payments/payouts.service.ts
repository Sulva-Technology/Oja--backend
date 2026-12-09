import { BadGatewayException, BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { PAYMENT_PROVIDER, PaymentProvider } from './providers/payment-provider';
import { PaymentsService } from './payments.service';
import { assertEmailVerified } from '../common/email-verified';

export class SetBankDto {
  @ApiProperty({ example: '0123456789' })
  @IsString()
  @Matches(/^\d{10}$/, { message: 'accountNumber must be a 10-digit NUBAN account number' })
  accountNumber!: string;

  @ApiProperty({ example: '058' })
  @IsString()
  @Matches(/^\d{3,6}$/, { message: 'bankCode is invalid' })
  bankCode!: string;
}

@Injectable()
export class PayoutsService {
  private banks: { at: number; list: { name: string; code: string }[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly payments: PaymentsService,
  ) {}

  async listBanks() {
    if (this.banks && Date.now() - this.banks.at < 3_600_000) return this.banks.list;
    try {
      const list = await this.provider.listBanks();
      this.banks = { at: Date.now(), list };
      return list;
    } catch {
      if (this.banks) return this.banks.list; // serve stale rather than fail
      throw new BadGatewayException('Could not load the bank list. Please try again.');
    }
  }

  /** Verifies the account with the bank, then registers it as a transfer recipient. Only the last 4 digits are ever stored. */
  async setBank(workerId: string, dto: SetBankDto) {
    await assertEmailVerified(this.prisma, workerId);
    const bank = (await this.listBanks()).find((b) => b.code === dto.bankCode);
    if (!bank) throw new BadRequestException('Unknown bank');
    let accountName: string;
    let recipientCode: string;
    try {
      ({ accountName } = await this.provider.resolveAccount({ accountNumber: dto.accountNumber, bankCode: dto.bankCode }));
      ({ recipientCode } = await this.provider.createRecipient({ name: accountName, accountNumber: dto.accountNumber, bankCode: dto.bankCode }));
    } catch (e) {
      if ((e as Error).constructor.name === 'GatewayRejectedError') throw new BadRequestException('We could not verify that bank account. Check the number and bank.');
      throw new BadGatewayException('Bank verification is unavailable right now. Please try again.');
    }

    await this.prisma.workerProfile.update({
      where: { userId: workerId },
      data: { bankCode: bank.code, bankName: bank.name, accountName, accountNumberLast4: dto.accountNumber.slice(-4), paystackRecipientCode: recipientCode },
    });

    // Release any earnings that were waiting for a destination.
    const waiting = await this.prisma.transaction.findMany({ where: { type: 'payout', payoutStatus: 'awaiting_bank', booking: { workerId } }, select: { id: true } });
    for (const w of waiting) await this.payments.executePayout(w.id);

    return { bankName: bank.name, accountName, last4: dto.accountNumber.slice(-4), releasedPayouts: waiting.length };
  }
}
