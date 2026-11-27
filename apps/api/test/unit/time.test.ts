import { describe, expect, it } from 'vitest';
import { dayRange, localDate, zonedTime } from '../../src/lib/time.js';

describe('time helpers (Asia/Kolkata, UTC+5:30)', () => {
  it('converts local wall time to UTC', () => {
    expect(zonedTime('2026-11-28', '09:00', 'Asia/Kolkata').toISOString()).toBe('2026-11-28T03:30:00.000Z');
  });

  it('builds a local day range', () => {
    const { from, to } = dayRange('2026-11-28', 'Asia/Kolkata');
    expect(from.toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(to.toISOString()).toBe('2026-11-28T18:30:00.000Z');
  });

  it('reads the local date of an instant', () => {
    expect(localDate(new Date('2026-11-27T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-11-28');
  });
});
