import { Injectable, Logger } from '@nestjs/common';

export type MailMessage = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

export type MailSendResult = {
  sent: boolean;
  provider: 'resend' | 'none';
  id?: string;
  error?: string;
};

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const RESEND_TIMEOUT_MS = 15_000;

function resendApiKey(): string | null {
  return process.env.RESEND_API_KEY?.trim() || null;
}

/**
 * Transactional mail via Resend (https://resend.com/docs/api-reference/emails/send-email).
 *
 * Env:
 * - RESEND_API_KEY   — required to actually send
 * - MAIL_FROM        — verified sender, e.g. `Vonos Parts <orders@vonosgroup.com>`
 * - MAIL_FROM_NAME   — optional display name when MAIL_FROM is a bare address
 * - MAIL_REPLY_TO    — optional reply-to address
 *
 * With no key the service logs instead of throwing, so checkout keeps working
 * in local/dev environments before mail is configured.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  isConfigured(): boolean {
    return resendApiKey() !== null;
  }

  fromAddress(): string {
    const from = process.env.MAIL_FROM?.trim();
    const name = process.env.MAIL_FROM_NAME?.trim();
    if (!from) return 'Vonos <no-reply@vonosgroup.com>';
    // Already a `Name <address>` pair — leave it alone.
    if (from.includes('<')) return from;
    return name ? `${name} <${from}>` : from;
  }

  async send(message: MailMessage): Promise<MailSendResult> {
    const apiKey = resendApiKey();
    const recipients = (Array.isArray(message.to) ? message.to : [message.to])
      .map((address) => address.trim())
      .filter(Boolean);

    if (!recipients.length) {
      return {
        sent: false,
        provider: 'none',
        error: 'No recipient address',
      };
    }

    if (!apiKey) {
      this.logger.log(
        `Mail skipped (RESEND_API_KEY unset): "${message.subject}" → ${recipients.join(', ')}`,
      );
      return { sent: false, provider: 'none', error: 'RESEND_API_KEY not set' };
    }

    const replyTo = message.replyTo?.trim() || process.env.MAIL_REPLY_TO?.trim();

    try {
      const res = await fetch(RESEND_EMAILS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.fromAddress(),
          to: recipients,
          subject: message.subject,
          html: message.html,
          ...(message.text ? { text: message.text } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      });

      const body = (await res.json().catch(() => ({}))) as {
        id?: string;
        message?: string;
        name?: string;
      };

      if (!res.ok) {
        const error =
          body.message || body.name || `Resend HTTP ${res.status}`;
        this.logger.warn(
          `Resend mail failed → ${recipients.join(', ')}: ${error}`,
        );
        return { sent: false, provider: 'resend', error };
      }

      this.logger.log(
        `Mail sent via Resend → ${recipients.join(', ')}${body.id ? ` id=${body.id}` : ''}`,
      );
      return { sent: true, provider: 'resend', id: body.id };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Resend mail error: ${error}`);
      return { sent: false, provider: 'resend', error };
    }
  }
}
