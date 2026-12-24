import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/guards';
import { personSelect, shortName, toPublicPerson } from '../common/people';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../notifications/realtime.service';
import { PrismaService } from '../prisma/prisma.service';

const EMAIL_QUIET_MS = 30 * 60_000;

@Injectable()
export class ChatService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private notifications: NotificationsService,
  ) {}

  /** Buyers may write to any listed worker. Workers may write to buyers they already have dealings with. */
  async start(user: AuthUser, otherId: string) {
    const other = await this.prisma.user.findUnique({ where: { id: otherId }, include: { workerProfile: true } });
    if (!other || other.status !== 'active' || other.role === user.role || other.role === 'admin') {
      throw new NotFoundException('Person not found');
    }
    const [buyerId, workerId] = user.role === 'buyer' ? [user.id, otherId] : [otherId, user.id];
    const key = { buyerId_workerId: { buyerId, workerId } };
    const existing = await this.prisma.conversation.findUnique({ where: key });
    if (existing) return { id: existing.id };

    await this.requireNotBlocked(user.id, otherId);
    const dealings = await this.prisma.booking.count({ where: { buyerId, workerId, escrowStatus: { not: 'unpaid' } } })
      || await this.prisma.jobApplication.count({ where: { workerId, job: { buyerId } } });
    const allowed = dealings || (user.role === 'buyer' && other.workerProfile?.verificationStatus === 'approved');
    if (!allowed) throw new ForbiddenException('You can message this person once you have a booking or job together');
    const created = await this.prisma.conversation.upsert({ where: key, update: {}, create: { buyerId, workerId } });
    return { id: created.id };
  }

  private async requireNotBlocked(a: string, b: string) {
    const block = await this.prisma.block.findFirst({
      where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    });
    if (block) throw new ForbiddenException('You cannot message this person');
  }

  private async own(id: string, userId: string) {
    const c = await this.prisma.conversation.findFirst({
      where: { id, OR: [{ buyerId: userId }, { workerId: userId }] },
      include: { buyer: { select: personSelect }, worker: { select: personSelect } },
    });
    if (!c) throw new NotFoundException('Conversation not found');
    return { ...c, other: c.buyerId === userId ? c.worker : c.buyer };
  }

  async list(userId: string) {
    const rows = await this.prisma.conversation.findMany({
      where: { OR: [{ buyerId: userId }, { workerId: userId }] },
      orderBy: { lastMessageAt: 'desc' },
      take: 100,
      include: {
        buyer: { select: personSelect },
        worker: { select: personSelect },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 },
        _count: { select: { messages: { where: { readAt: null, senderId: { not: userId } } } } },
      },
    });
    return rows.map((c) => ({
      id: c.id,
      other: toPublicPerson(c.buyerId === userId ? c.worker : c.buyer),
      lastMessage: c.messages[0] ? { content: c.messages[0].content, createdAt: c.messages[0].createdAt, mine: c.messages[0].senderId === userId } : null,
      unread: c._count.messages,
    }));
  }

  /** Newest first page of 50; pass `before` (a message id) for older ones. Returned oldest to newest. */
  async messages(id: string, userId: string, before?: string) {
    const conversation = await this.own(id, userId);
    const rows = await this.prisma.message.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      ...(before ? { cursor: { id: before }, skip: 1 } : {}),
    });
    return { id, other: toPublicPerson(conversation.other), hasMore: rows.length === 50, messages: rows.reverse() };
  }

  async send(id: string, user: AuthUser, content: string) {
    const conversation = await this.own(id, user.id);
    const otherId = conversation.other.id;
    await this.requireNotBlocked(user.id, otherId);
    const recent = await this.prisma.message.findFirst({
      where: { conversationId: id, senderId: user.id, createdAt: { gt: new Date(Date.now() - EMAIL_QUIET_MS) } },
    });
    const message = await this.prisma.message.create({ data: { conversationId: id, senderId: user.id, content } });
    await this.prisma.conversation.update({ where: { id }, data: { lastMessageAt: message.createdAt } });
    this.realtime.toUser(otherId, 'message', message);
    this.realtime.toUser(user.id, 'message', message);
    if (!recent) {
      // One alert per burst of messages, not one per line.
      await this.notifications.notify(otherId, {
        type: 'messages', title: `New message from ${shortName(user.name)}`, body: content.slice(0, 200), link: '/messages',
      });
    }
    return message;
  }

  async markRead(id: string, userId: string) {
    const conversation = await this.own(id, userId);
    const done = await this.prisma.message.updateMany({
      where: { conversationId: id, senderId: { not: userId }, readAt: null }, data: { readAt: new Date() },
    });
    if (done.count) this.realtime.toUser(conversation.other.id, 'read', { conversationId: id });
    return { read: done.count };
  }
}
