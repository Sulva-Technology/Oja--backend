import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export const conversationId = (a: string, b: string) => [a, b].sort().join(':');

@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Who may start/continue a conversation:
   *  - buyers may contact approved workers,
   *  - anyone may reply once the other side has written to them,
   *  - anyone sharing a booking or a job application,
   *  - admins may message anyone.
   * Never across a block, and never to a suspended/deleted account.
   */
  private async assertCanMessage(senderId: string, receiverId: string) {
    if (senderId === receiverId) throw new BadRequestException('You cannot message yourself');
    const [sender, receiver] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: senderId }, select: { role: true } }),
      this.prisma.user.findFirst({ where: { id: receiverId, deletedAt: null, suspendedAt: null }, select: { role: true, workerProfile: { select: { verificationStatus: true } } } }),
    ]);
    if (!sender || !receiver) throw new NotFoundException('User not found');

    const blocked = await this.prisma.block.findFirst({ where: { OR: [{ blockerId: senderId, blockedId: receiverId }, { blockerId: receiverId, blockedId: senderId }] }, select: { id: true } });
    if (blocked) throw new ForbiddenException('You cannot message this user');

    if (sender.role === 'admin' || receiver.role === 'admin') return;
    if (sender.role === 'buyer' && receiver.role === 'worker' && receiver.workerProfile?.verificationStatus === 'approved') return;

    const [replied, booking, application] = await Promise.all([
      this.prisma.message.findFirst({ where: { senderId: receiverId, receiverId: senderId }, select: { id: true } }),
      this.prisma.booking.findFirst({ where: { OR: [{ buyerId: senderId, workerId: receiverId }, { buyerId: receiverId, workerId: senderId }] }, select: { id: true } }),
      this.prisma.jobApplication.findFirst({ where: { OR: [{ workerId: senderId, job: { buyerId: receiverId } }, { workerId: receiverId, job: { buyerId: senderId } }] }, select: { id: true } }),
    ]);
    if (!replied && !booking && !application) throw new ForbiddenException('You can only message people you have a booking or job with');
  }

  async send(senderId: string, receiverId: string, rawContent: string) {
    const content = rawContent?.trim();
    if (!content) throw new BadRequestException('Message cannot be empty');
    if (content.length > 2000) throw new BadRequestException('Message is too long (max 2000 characters)');
    await this.assertCanMessage(senderId, receiverId);
    return this.prisma.message.create({ data: { senderId, receiverId, conversationId: conversationId(senderId, receiverId), content } });
  }

  async conversations(userId: string) {
    const last = await this.prisma.$queryRaw<{ id: string; senderId: string; receiverId: string; conversationId: string; content: string; timestamp: Date }[]>(Prisma.sql`
      SELECT DISTINCT ON ("conversationId") id, "senderId", "receiverId", "conversationId", content, "timestamp"
      FROM "Message" WHERE "senderId" = ${userId} OR "receiverId" = ${userId}
      ORDER BY "conversationId", "timestamp" DESC`);
    if (!last.length) return [];
    const unread = await this.prisma.message.groupBy({ by: ['conversationId'], where: { receiverId: userId, readAt: null }, _count: { _all: true } });
    const unreadBy = new Map(unread.map((u) => [u.conversationId, u._count._all]));
    const otherIds = last.map((m) => (m.senderId === userId ? m.receiverId : m.senderId));
    const users = await this.prisma.user.findMany({ where: { id: { in: otherIds } }, select: { id: true, name: true, role: true, deletedAt: true } });
    const byId = new Map(users.map((u) => [u.id, u]));
    return last
      .map((m) => {
        const otherId = m.senderId === userId ? m.receiverId : m.senderId;
        const other = byId.get(otherId);
        return {
          conversationId: m.conversationId,
          userId: otherId,
          name: other?.deletedAt ? 'Deleted user' : other?.name ?? (other?.role === 'worker' ? 'Oja worker' : 'Oja buyer'),
          role: other?.role,
          lastMessage: m.content,
          lastMessageAt: m.timestamp,
          unread: unreadBy.get(m.conversationId) ?? 0,
        };
      })
      .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
  }

  async history(userId: string, otherId: string, before?: string, limit = 50) {
    const take = Math.min(Math.max(limit, 1), 100);
    const cursorDate = before ? new Date(before) : undefined;
    if (cursorDate && Number.isNaN(cursorDate.getTime())) throw new BadRequestException('Invalid "before" cursor');
    const rows = await this.prisma.message.findMany({
      where: { conversationId: conversationId(userId, otherId), ...(cursorDate ? { timestamp: { lt: cursorDate } } : {}) },
      orderBy: { timestamp: 'desc' },
      take,
    });
    return rows.reverse();
  }

  async markRead(userId: string, otherId: string) {
    const r = await this.prisma.message.updateMany({ where: { conversationId: conversationId(userId, otherId), receiverId: userId, readAt: null }, data: { readAt: new Date() } });
    return { updated: r.count };
  }
}
