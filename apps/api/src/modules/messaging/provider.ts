/**
 * Outbound messaging. The build uses a mock; a real deployment plugs in a WhatsApp Business
 * API provider and a DLT-registered SMS provider behind the same interface.
 *
 * Costs are per message in paise, before 18% GST: a WhatsApp utility template at a typical BSP
 * rate and a DLT transactional SMS. Sources and dates are in docs/DESIGN.md section 6.2; update them
 * there too.
 */
export type Channel = 'whatsapp' | 'sms';

export const COST_PAISE: Record<Channel, number> = {
  whatsapp: 16,
  sms: 25,
};

export interface OutboundMessage {
  id: string; // our message id, sent as the provider's client reference for dedupe
  to: string; // E.164
  channel: Channel;
  body: string;
}

export interface SendResult {
  ok: boolean;
  costPaise: number;
  error?: string;
}

export interface MessageProvider {
  send(message: OutboundMessage): Promise<SendResult>;
}

/**
 * Stands in for WhatsApp/SMS. Keeps the most recent messages in memory so the optional dev inbox
 * (DEV_INBOX=true) can show what patients would have received. Logs never include the full number
 * or the body, because the body carries a link token.
 */
export class MockProvider implements MessageProvider {
  private static readonly KEEP = 500;
  readonly sent: Array<OutboundMessage & { at: string }> = [];

  constructor(private readonly log: (msg: string) => void = () => undefined) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    this.sent.push({ ...message, at: new Date().toISOString() });
    if (this.sent.length > MockProvider.KEEP) this.sent.shift();
    this.log(`mock ${message.channel} to ${message.to.slice(0, 5)}XXXXX${message.to.slice(-3)}`);
    return { ok: true, costPaise: COST_PAISE[message.channel] };
  }

  inboxFor(phone: string): Array<{ channel: Channel; body: string; at: string }> {
    return this.sent
      .filter((m) => m.to === phone)
      .map(({ channel, body, at }) => ({ channel, body, at }))
      .reverse();
  }
}
