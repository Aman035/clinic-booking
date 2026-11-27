import { describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { MemoryEventBus } from '../../src/lib/events.js';
import { StreamHub } from '../../src/modules/reception/stream-hub.js';

function fakeRes() {
  const r = { ended: false, written: [] as string[], end() { r.ended = true; }, write(s: string) { r.written.push(s); return true; } };
  return r;
}

describe('stream hub', () => {
  it('ends only the streams of a signed-out session', () => {
    const hub = new StreamHub(new MemoryEventBus());
    const a = fakeRes();
    const b = fakeRes();
    hub.add('clinic-1', a as unknown as ServerResponse, 'session-a');
    hub.add('clinic-1', b as unknown as ServerResponse, 'session-b');

    hub.closeSessions(['session-a']);

    expect(a.ended).toBe(true);
    expect(b.ended).toBe(false);
    hub.close();
  });

  it('routes events only to screens of the same clinic', async () => {
    const bus = new MemoryEventBus();
    const hub = new StreamHub(bus);
    const mine = fakeRes();
    const theirs = fakeRes();
    hub.add('clinic-1', mine as unknown as ServerResponse, 's1');
    hub.add('clinic-2', theirs as unknown as ServerResponse, 's2');

    await bus.publish({ type: 'board.changed', clinicId: 'clinic-1' });

    expect(mine.written.join('')).toContain('board.changed');
    expect(theirs.written).toHaveLength(0);
    hub.close();
  });
});
