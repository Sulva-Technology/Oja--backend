import { Injectable, Logger } from '@nestjs/common';
import { createTransport, Transporter } from 'nodemailer';
import { config } from '../config';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transport: Transporter | null = config.smtpUrl
    ? createTransport(config.smtpUrl)
    : null;

  /** Last messages sent, kept only under test. */
  readonly outbox: { to: string; subject: string; text: string }[] = [];

  /** Never throws: a mail outage must not undo the action that triggered it. */
  async send(to: string, subject: string, text: string, link?: { label: string; url: string }) {
    if (config.isTest) {
      this.outbox.push({ to, subject, text });
      return;
    }
    if (!this.transport) {
      this.logger.log(`[no SMTP_URL] To: ${to} | ${subject} | ${text}${link ? ` | ${link.url}` : ''}`);
      return;
    }
    const paragraphs = text.split('\n').map((l) => `<p>${escapeHtml(l)}</p>`).join('');
    const button = link
      ? `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>`
      : '';
    try {
      await this.transport.sendMail({
        from: config.mailFrom,
        to,
        subject,
        text: link ? `${text}\n\n${link.label}: ${link.url}` : text,
        html: `<div style="font-family:sans-serif;max-width:520px;line-height:1.5"><h2>Oja</h2>${paragraphs}${button}</div>`,
      });
    } catch (e) {
      this.logger.error(`Email "${subject}" could not be sent: ${(e as Error).message}`);
    }
  }
}
