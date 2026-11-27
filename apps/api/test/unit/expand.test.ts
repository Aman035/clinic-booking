import { describe, expect, it } from 'vitest';
import { expandSchedule, type ScheduleRule } from '../../src/modules/schedule/expand.js';

const TZ = 'Asia/Kolkata';
// 2026-11-30 is a Monday.
const monMorning: ScheduleRule = { weekday: 1, startTime: '09:00', endTime: '10:00', slotMinutes: 15, capacity: 2 };

describe('expandSchedule', () => {
  it('turns a weekly rule into local-time slots', () => {
    const slots = expandSchedule([monMorning], [], '2026-11-30', 1, TZ);
    expect(slots.map((s) => s.startsAt.toISOString())).toEqual([
      '2026-11-30T03:30:00.000Z',
      '2026-11-30T03:45:00.000Z',
      '2026-11-30T04:00:00.000Z',
      '2026-11-30T04:15:00.000Z',
    ]);
    expect(slots.every((s) => s.capacity === 2)).toBe(true);
  });

  it('only uses rules for the matching weekday, across weeks', () => {
    const slots = expandSchedule([monMorning], [], '2026-11-29', 14, TZ); // Sun 29 Nov to Sat 12 Dec
    const days = new Set(slots.map((s) => s.startsAt.toISOString().slice(0, 10)));
    expect([...days]).toEqual(['2026-11-30', '2026-12-07']);
  });

  it('skips leave days, inclusive at both ends', () => {
    const slots = expandSchedule([monMorning], [{ startsOn: '2026-11-30', endsOn: '2026-11-30' }], '2026-11-30', 8, TZ);
    expect(new Set(slots.map((s) => s.startsAt.toISOString().slice(0, 10)))).toEqual(new Set(['2026-12-07']));
  });

  it('drops a trailing partial slot', () => {
    const rule = { ...monMorning, endTime: '09:40' };
    expect(expandSchedule([rule], [], '2026-11-30', 1, TZ)).toHaveLength(2);
  });
});
