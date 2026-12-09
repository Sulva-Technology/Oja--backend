import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class ReferralsService {
  constructor(private readonly prisma: PrismaService) {}

  async generateCode(userId: string) {
    const existing = await this.prisma.referral.findFirst({ where: { referrerId: userId, referredUserId: null }, select: { code: true } });
    if (existing) return existing;
    // 8 chars of base32-ish entropy; retry on the (unlikely) unique collision.
    for (let i = 0; i < 5; i++) {
      const code = randomBytes(5).toString('hex').slice(0, 8).toUpperCase();
      try {
        return await this.prisma.referral.create({ data: { referrerId: userId, code }, select: { code: true } });
      } catch (e: any) {
        if (e.code !== 'P2002') throw e;
      }
    }
    throw new Error('Could not allocate a referral code');
  }

  async getMyReferrals(userId: string) {
    const [open, referrals] = await Promise.all([
      this.generateCode(userId),
      this.prisma.referral.findMany({
        where: { referrerId: userId, referredUserId: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { code: true, status: true, rewardStatus: true, createdAt: true, referredUser: { select: { id: true, name: true, createdAt: true } } },
      }),
    ]);
    return {
      code: open.code,
      invited: referrals.length,
      referredCount: referrals.length,
      converted: referrals.filter((r) => r.status === 'completed').length,
      rewardsEarned: referrals.filter((r) => r.rewardStatus === 'paid').length,
      rewardStatus: referrals.some((r) => r.rewardStatus === 'paid') ? 'paid' : 'pending',
      referrals,
    };
  }
}
