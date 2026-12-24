import { Injectable, Logger } from '@nestjs/common';
import { config } from '../config';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from './realtime.service';

export const EVENT_TYPES = ['bookings', 'messages', 'payments'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface Notice {
  type: EventType | 'account';
  title: string;
  body: string;
  /** Path inside the recipient's own app, such as /bookings */
  link?: string;
  /** Skip the email, for example when a chat message arrives while the person is online */
  inAppOnly?: boolean;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private prisma: PrismaService,
    private mail: MailService,
    private realtime: RealtimeService,
  ) {}

  /** Never throws: a failed notification must not undo the action that triggered it. */
  async notify(userId: string, notice: Notice) {
    try {
      const { type, title, body, link } = notice;
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, role: true, status: true, notificationPrefs: true },
      });
      if (!user || user.status === 'deleted') return;

      const saved = await this.prisma.notification.create({
        data: { userId, type, title, body, link },
      });
      this.realtime.toUser(userId, 'notification', saved);

      const pref = user.notificationPrefs.find((p) => p.eventType === type);
      if (notice.inAppOnly || pref?.email === false) return;
      const app =
        user.role === 'worker' ? config.workerUrl
        : user.role === 'admin' ? config.adminUrl
        : config.marketplaceUrl;
      await this.mail.send(user.email, title, body, { label: 'Open Oja', url: `${app}${link ?? '/'}` });
    } catch (e) {
      this.logger.error(`Could not notify ${userId}: ${(e as Error).message}`);
    }
  }

  async list(userId: string) {
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return { items, unread };
  }

  async markAllRead(userId: string) {
    await this.prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });
    return { unread: 0 };
  }

  async preferences(userId: string) {
    const saved = await this.prisma.notificationPreference.findMany({ where: { userId } });
    return EVENT_TYPES.map((eventType) => ({
      eventType,
      email: saved.find((p) => p.eventType === eventType)?.email ?? true,
    }));
  }

  async setPreference(userId: string, eventType: EventType, email: boolean) {
    await this.prisma.notificationPreference.upsert({
      where: { userId_eventType: { userId, eventType } },
      update: { email },
      create: { userId, eventType, email },
    });
    return this.preferences(userId);
  }
}
