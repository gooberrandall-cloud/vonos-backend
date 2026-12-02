import { Injectable, Logger } from '@nestjs/common';
import { StoreFulfillmentType } from '@prisma/client';
import { MailService, type MailSendResult } from '../../common/mail/mail.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  WhatsAppNotifyService,
  type WhatsAppSendResult,
} from '../../common/whatsapp/whatsapp-notify.service';

export type StoreOrderNotifyResult = {
  email?: MailSendResult;
  whatsapp?: WhatsAppSendResult;
};

function flagEnabled(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function shopName(): string {
  return process.env.STORE_SHOP_NAME?.trim() || 'Vonos Parts Shop';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency: currency || 'NGN',
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency || 'NGN'} ${value.toFixed(2)}`;
  }
}

function deliveryAddressFromNotes(notes: string | null): string | null {
  if (!notes?.trim()) return null;
  const match = notes.match(/Delivery address:\s*(.+?)(?:\n|$)/i);
  return match?.[1]?.trim() || null;
}

function firstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/)[0];
  return first || 'there';
}

type NotifyLine = {
  name: string;
  sku: string;
  qty: number;
  lineTotal: number;
};

/**
 * Buyer-facing messages for public shop orders: a confirmation email and a
 * WhatsApp message once payment succeeds.
 *
 * Env:
 * - STORE_NOTIFY_EMAIL=true|false      (default on)
 * - STORE_NOTIFY_WHATSAPP=true|false   (default on; uses WhatsAppNotifyService)
 * - STORE_SHOP_NAME                    (default "Vonos Parts Shop")
 * - STORE_SUPPORT_PHONE                (optional; shown in the email footer)
 */
@Injectable()
export class StoreOrderNotifyService {
  private readonly logger = new Logger(StoreOrderNotifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly whatsapp: WhatsAppNotifyService,
  ) {}

  emailEnabled(): boolean {
    return flagEnabled('STORE_NOTIFY_EMAIL');
  }

  whatsappEnabled(): boolean {
    return flagEnabled('STORE_NOTIFY_WHATSAPP');
  }

  /** Confirmation email + WhatsApp for a paid store order (safe to call once). */
  async notifyPaidOrder(
    orderId: string,
  ): Promise<StoreOrderNotifyResult> {
    const order = await this.prisma.storeOrder.findUnique({
      where: { id: orderId },
      include: { lines: true },
    });
    if (!order) {
      this.logger.warn(`Store order ${orderId} not found for notification`);
      return {};
    }

    const currency = order.currency || 'NGN';
    const total = Number(order.total);
    const lines: NotifyLine[] = order.lines.map((line) => ({
      name: line.name,
      sku: line.sku,
      qty: line.qty,
      lineTotal: Number(line.lineTotal),
    }));

    const context = {
      reference: order.reference,
      customerName: order.customerName,
      currency,
      total,
      lines,
      fulfillment: order.fulfillment,
      deliveryAddress: deliveryAddressFromNotes(order.notes),
    };

    const [email, whatsapp] = await Promise.all([
      this.emailEnabled()
        ? this.sendConfirmationEmail({
            orderId,
            email: order.customerEmail,
            ...context,
          })
        : Promise.resolve<MailSendResult | undefined>(undefined),
      this.whatsappEnabled()
        ? this.sendConfirmationWhatsApp({
            phone: order.customerPhone,
            ...context,
          })
        : Promise.resolve<WhatsAppSendResult | undefined>(undefined),
    ]);

    return {
      ...(email ? { email } : {}),
      ...(whatsapp ? { whatsapp } : {}),
    };
  }

  private async sendConfirmationEmail(args: {
    orderId: string;
    email: string;
    reference: string;
    customerName: string;
    currency: string;
    total: number;
    lines: NotifyLine[];
    fulfillment: StoreFulfillmentType;
    deliveryAddress: string | null;
  }): Promise<MailSendResult> {
    const shop = shopName();
    const money = (value: number) => formatMoney(value, args.currency);
    const isDelivery = args.fulfillment === StoreFulfillmentType.delivery;
    const fulfilmentLine = isDelivery
      ? args.deliveryAddress
        ? `Delivery to: ${args.deliveryAddress}`
        : 'Delivery — our team will contact you to confirm the address.'
      : 'Pickup at the parts counter — bring this order reference.';

    const rows = args.lines
      .map(
        (line) => `
          <tr>
            <td style="padding:10px 8px;border-bottom:1px solid #eee;">
              <strong>${escapeHtml(line.name)}</strong><br />
              <span style="color:#777;font-size:12px;">${escapeHtml(line.sku)}</span>
            </td>
            <td style="padding:10px 8px;border-bottom:1px solid #eee;text-align:center;">${line.qty}</td>
            <td style="padding:10px 8px;border-bottom:1px solid #eee;text-align:right;">${escapeHtml(money(line.lineTotal))}</td>
          </tr>`,
      )
      .join('');

    const support = process.env.STORE_SUPPORT_PHONE?.trim();

    const html = `<!doctype html>
<html>
  <body style="margin:0;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111;">
    <div style="max-width:600px;margin:0 auto;padding:24px;">
      <div style="background:#ffffff;border-radius:12px;padding:28px;border:1px solid #e7e8ec;">
        <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#777;">${escapeHtml(shop)}</p>
        <h1 style="margin:0 0 12px;font-size:22px;">Payment received — order confirmed</h1>
        <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
          Hi ${escapeHtml(firstName(args.customerName))}, thanks for your order.
          We’ve received ${escapeHtml(money(args.total))} and your parts are being prepared.
        </p>
        <p style="margin:0 0 20px;font-size:14px;color:#444;">
          Order reference: <strong>${escapeHtml(args.reference)}</strong>
        </p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <thead>
            <tr>
              <th style="text-align:left;padding:8px;border-bottom:2px solid #111;font-size:12px;text-transform:uppercase;">Item</th>
              <th style="text-align:center;padding:8px;border-bottom:2px solid #111;font-size:12px;text-transform:uppercase;">Qty</th>
              <th style="text-align:right;padding:8px;border-bottom:2px solid #111;font-size:12px;text-transform:uppercase;">Amount</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
          <tfoot>
            <tr>
              <td colspan="2" style="padding:12px 8px;text-align:right;font-weight:600;">Total paid</td>
              <td style="padding:12px 8px;text-align:right;font-weight:700;">${escapeHtml(money(args.total))}</td>
            </tr>
          </tfoot>
        </table>
        <p style="margin:20px 0 0;font-size:14px;line-height:1.6;color:#333;">${escapeHtml(fulfilmentLine)}</p>
        <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#666;">
          Keep this reference for any questions about your order.
          ${support ? `Call or WhatsApp us on ${escapeHtml(support)}.` : ''}
        </p>
      </div>
      <p style="text-align:center;font-size:12px;color:#888;margin:16px 0 0;">
        ${escapeHtml(shop)}
      </p>
    </div>
  </body>
</html>`;

    const text = [
      `${shop} — payment received, order confirmed`,
      ``,
      `Hi ${firstName(args.customerName)}, thanks for your order.`,
      `We’ve received ${money(args.total)}.`,
      ``,
      `Order reference: ${args.reference}`,
      ...args.lines.map(
        (line) =>
          `- ${line.name} (${line.sku}) x${line.qty} — ${money(line.lineTotal)}`,
      ),
      `Total paid: ${money(args.total)}`,
      ``,
      fulfilmentLine,
      support ? `Questions? Call or WhatsApp ${support}.` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return this.mail.send({
      to: args.email,
      subject: `Order ${args.reference} confirmed — ${shop}`,
      html,
      text,
    });
  }

  private async sendConfirmationWhatsApp(args: {
    phone: string;
    reference: string;
    customerName: string;
    currency: string;
    total: number;
    lines: NotifyLine[];
    fulfillment: StoreFulfillmentType;
    deliveryAddress: string | null;
  }): Promise<WhatsAppSendResult> {
    const shop = shopName();
    const money = (value: number) => formatMoney(value, args.currency);
    const isDelivery = args.fulfillment === StoreFulfillmentType.delivery;

    const shown = args.lines.slice(0, 10);
    const hidden = args.lines.length - shown.length;
    const itemLines = shown.map(
      (line) =>
        `• ${line.name} (${line.sku}) × ${line.qty} — ${money(line.lineTotal)}`,
    );
    if (hidden > 0) itemLines.push(`• and ${hidden} more item(s)`);

    const fulfilment = isDelivery
      ? args.deliveryAddress
        ? `Delivery to: ${args.deliveryAddress}`
        : 'Delivery — we will confirm your address shortly.'
      : 'Ready for pickup at the parts counter.';

    const message = [
      `*${shop}* — order confirmed ✅`,
      `Hi ${firstName(args.customerName)}, we received ${money(args.total)} for order *${args.reference}*.`,
      '',
      ...itemLines,
      `*Total paid:* ${money(args.total)}`,
      '',
      fulfilment,
      `We'll message you here again when your order is on the move.`,
    ].join('\n');

    return this.whatsapp.notifyCustomer({
      phone: args.phone,
      message,
    });
  }
}
