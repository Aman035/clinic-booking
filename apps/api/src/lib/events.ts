import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';

/**
 * Clinic events fan out to receptionist screens. Every API instance subscribes to every clinic
 * channel and forwards to the SSE connections it holds, so a booking made on instance A shows up
 * on a screen connected to instance B.
 */
export type ClinicEvent =
  | { type: 'appointment.upserted'; clinicId: string; appointment: unknown }
  | { type: 'slot.updated'; clinicId: string; slot: unknown }
  | { type: 'doctor.updated'; clinicId: string; doctor: unknown }
  /** Many slots changed at once (schedule or leave). Screens reload the board. */
  | { type: 'board.changed'; clinicId: string };

export interface EventBus {
  publish(event: ClinicEvent): Promise<void>;
  subscribe(handler: (event: ClinicEvent) => void): void;
  close(): Promise<void>;
}

const CHANNEL_PREFIX = 'clinic:';

export class RedisEventBus implements EventBus {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers: Array<(e: ClinicEvent) => void> = [];

  constructor(url: string, onError: (err: Error) => void) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 2 });
    this.sub = new Redis(url);
    this.pub.on('error', onError);
    this.sub.on('error', onError);
    void this.sub.psubscribe(`${CHANNEL_PREFIX}*`);
    this.sub.on('pmessage', (_pattern, _channel, raw) => {
      const event = JSON.parse(raw) as ClinicEvent;
      for (const h of this.handlers) h(event);
    });
  }

  async publish(event: ClinicEvent): Promise<void> {
    await this.pub.publish(`${CHANNEL_PREFIX}${event.clinicId}`, JSON.stringify(event));
  }

  subscribe(handler: (event: ClinicEvent) => void): void {
    this.handlers.push(handler);
  }

  async ping(): Promise<boolean> {
    return (await this.pub.ping()) === 'PONG';
  }

  async close(): Promise<void> {
    this.sub.disconnect();
    this.pub.disconnect();
  }
}

/** Single-process bus for tests and for running without Redis. */
export class MemoryEventBus implements EventBus {
  private readonly emitter = new EventEmitter().setMaxListeners(0);

  async publish(event: ClinicEvent): Promise<void> {
    this.emitter.emit('event', event);
  }

  subscribe(handler: (event: ClinicEvent) => void): void {
    this.emitter.on('event', handler);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}
