import type { ServerResponse } from 'node:http';
import type { ClinicEvent, EventBus } from '../../lib/events.js';

const HEARTBEAT_MS = 25_000;

/**
 * Holds the receptionist SSE connections on this instance, grouped by clinic.
 * One bus subscription per instance; events are routed locally by clinic id.
 *
 * At the 18-month target (1,500 screens) this is ~1,500 idle sockets spread over a few
 * instances, which Node handles comfortably. The heartbeat keeps proxies from closing them.
 */
export class StreamHub {
  private readonly clients = new Map<string, Set<ServerResponse>>();
  /** Which staff session each open stream belongs to. */
  private readonly sessions = new Map<ServerResponse, string>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(bus: EventBus) {
    bus.subscribe((event) => this.broadcast(event));
    this.heartbeat = setInterval(() => this.ping(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  add(clinicId: string, res: ServerResponse, sessionKey: string): () => void {
    let set = this.clients.get(clinicId);
    if (!set) this.clients.set(clinicId, (set = new Set()));
    set.add(res);
    this.sessions.set(res, sessionKey);
    return () => {
      set.delete(res);
      this.sessions.delete(res);
      if (set.size === 0) this.clients.delete(clinicId);
    };
  }

  /** Session keys behind the streams open on this instance. */
  sessionKeys(): string[] {
    return [...new Set(this.sessions.values())];
  }

  /** Ends every stream that belongs to one of these sessions (signed out or expired). */
  closeSessions(keys: Iterable<string>): void {
    const dead = new Set(keys);
    for (const [res, key] of this.sessions) if (dead.has(key)) res.end();
  }

  get size(): number {
    let n = 0;
    for (const s of this.clients.values()) n += s.size;
    return n;
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.clients.clear();
    this.sessions.clear();
  }

  private broadcast(event: ClinicEvent): void {
    const set = this.clients.get(event.clinicId);
    if (!set) return;
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of set) res.write(frame);
  }

  private ping(): void {
    for (const set of this.clients.values()) for (const res of set) res.write(': ping\n\n');
  }
}
