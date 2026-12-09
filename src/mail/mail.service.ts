import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export function renderEmail(title: string, paragraphs: string[], cta?: { label: string; url: string }): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(p)}</p>`).join('');
  const button = cta
    ? `<p style="margin:24px 0"><a href="${escapeHtml(cta.url)}" style="background:#0f766e;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(cta.label)}</a></p>`
    : '';
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827;max-width:520px;margin:0 auto;padding:24px"><h2 style="margin:0 0 16px">${escapeHtml(title)}</h2>${body}${button}<p style="color:#6b7280;font-size:12px;margin-top:32px">Oja Marketplace</p></body></html>`;
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Never throws: a mail outage must not fail a user's request. Failures are logged. */
  async send(message: MailMessage): Promise<boolean> {
    try {
      if (this.config.mail.provider === 'console') {
        this.logger.log(`[mail:console] to=${message.to} subject="${message.subject}"\n${message.text}`);
        return true;
      }
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.mail.resendApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.config.mail.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.logger.error(`Mail provider rejected message (${res.status}): ${(await res.text()).slice(0, 300)}`);
        return false;
      }
      return true;
    } catch (e) {
      this.logger.error(`Mail send failed: ${(e as Error).message}`);
      return false;
    }
  }
}
