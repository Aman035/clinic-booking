/**
 * Outbound messaging. The build uses a mock; a real deployment plugs in a WhatsApp Business
 * API provider and a DLT-registered SMS provider behind the same interface.
 *
 * Costs are per message in paise, before 18% GST: a WhatsApp utility template at a typical BSP
 * rate and a DLT transactional SMS. Sources and dates are in docs/INFRA.md section 6; update them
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

/** Records what would have been sent. Never logs the full number or the link token. */
export class MockProvider implements MessageProvider {
  readonly sent: OutboundMessage[] = [];

  constructor(private readonly log: (msg: string) => void = () => undefined) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    this.sent.push(message);
    this.log(`mock ${message.channel} to ${message.to.slice(0, 5)}XXXXX${message.to.slice(-3)}`);
    return { ok: true, costPaise: COST_PAISE[message.channel] };
  }
}
