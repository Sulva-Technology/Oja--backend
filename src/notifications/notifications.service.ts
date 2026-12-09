import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MailService, renderEmail } from '../mail/mail.service';
import { APP_CONFIG, AppConfig } from '../config/config';

export type NotificationEvent =
  | 'booking_requested'
  | 'booking_accepted'
  | 'booking_cancelled'
  | 'payment_received'
  | 'work_delivered'
  | 'payment_released'
  | 'dispute_opened'
  | 'dispute_resolved'
  | 'refund_issued'
  | 'verification_result'
  | 'job_application'
  | 'application_accepted';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Fire-and-forget e-mail honouring the user's notification preferences
   * (default: enabled). Never throws into the caller's business flow.
   */
  notify(userId: string, event: NotificationEvent, subject: string, lines: string[], path = ''): void {
    void this.deliver(userId, event, subject, lines, path).catch((e) =>
      this.logger.warn(`notify(${event}) failed: ${(e as Error).message}`),
    );
  }

  private async deliver(userId: string, event: NotificationEvent, subject: string, lines: string[], path: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, role: true, deletedAt: true, suspendedAt: true },
    });
    if (!user || user.deletedAt || user.suspendedAt) return;
    const pref = await this.prisma.notificationPreference.findUnique({
      where: { userId_channel_eventType: { userId, channel: 'email', eventType: event } },
    });
    if (pref && !pref.enabled) return;
    const base = user.role === 'worker' ? this.config.urls.worker : user.role === 'admin' ? this.config.urls.admin : this.config.urls.buyer;
    const url = `${base}${path}`;
    await this.mail.send({
      to: user.email,
      subject,
      text: `${lines.join('\n\n')}\n\n${url}`,
      html: renderEmail(subject, lines, { label: 'Open Oja', url }),
    });
  }
}
