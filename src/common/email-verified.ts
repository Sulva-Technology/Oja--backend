import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Money-moving and identity actions need a confirmed mailbox: receipts, payout
 * notices and dispute messages go there, and it is the recovery channel.
 * The error carries a stable `code` so the portals can show a "verify" prompt.
 */
export async function assertEmailVerified(prisma: PrismaService, userId: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
  if (!user?.emailVerifiedAt) {
    throw new ForbiddenException({ message: 'Please verify your email address first. Check your inbox for the link.', code: 'EMAIL_NOT_VERIFIED' });
  }
}
