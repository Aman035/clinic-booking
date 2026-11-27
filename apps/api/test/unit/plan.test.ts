import { describe, expect, it } from 'vitest';
import { planMessages } from '../../src/modules/messaging/plan.js';

const HOUR = 3_600_000;
const now = new Date('2026-11-28T03:00:00Z');
const at = (hoursFromNow: number) => new Date(now.getTime() + hoursFromNow * HOUR);

describe('planMessages', () => {
  it('sends a confirmation now and a reminder 24h before when booked days ahead', () => {
    const plan = planMessages(at(72), now);
    expect(plan).toEqual([
      { kind: 'booking_confirmation', sendAt: now },
      { kind: 'reminder', sendAt: at(48) },
    ]);
  });

  it('falls back to a 2h reminder when booked the same day', () => {
    const plan = planMessages(at(6), now);
    expect(plan[1]).toEqual({ kind: 'reminder', sendAt: at(4) });
  });

  it('skips the reminder when the appointment is soon', () => {
    expect(planMessages(at(2), now)).toHaveLength(1);
  });

  it('never plans more than two messages, which keeps cost under Rs 1', () => {
    for (const h of [0.5, 3, 10, 24, 25, 100]) expect(planMessages(at(h), now).length).toBeLessThanOrEqual(2);
  });
});
