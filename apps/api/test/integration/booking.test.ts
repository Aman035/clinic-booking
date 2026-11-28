import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { bookSlot, MAX_UPCOMING_ONLINE_BOOKINGS, type BookingInput } from '../../src/modules/booking/booking.service.js';
import { transition } from '../../src/modules/appointments/appointment.service.js';
import { createTestContext, makeSlot, makeStaff, phone, resetDb, slotState } from '../helpers.js';

const ctx = createTestContext();
afterAll(() => ctx.close());
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

const input = (slotId: string, i: number, extra: Partial<BookingInput> = {}): BookingInput => ({
  slotId,
  patientName: `Patient ${i}`,
  patientPhone: phone(i),
  source: 'online',
  idempotencyKey: randomUUID(),
  ...extra,
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
}

describe('booking concurrency', () => {
  it('lets exactly one of 200 concurrent attempts take a single-seat slot', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 1 });

    const outcomes = await Promise.all(
      Array.from({ length: 200 }, (_, i) => codeOf(bookSlot(ctx.deps, input(slotId, i)))),
    );

    expect(outcomes.filter((o) => o === 'OK')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'SLOT_FULL')).toHaveLength(199);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
  });

  it('honours a doctor-chosen overbook capacity exactly', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 3 });

    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, i) => codeOf(bookSlot(ctx.deps, input(slotId, i)))),
    );

    expect(outcomes.filter((o) => o === 'OK')).toHaveLength(3);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 3, live: 3 });
  });

  it('lets exactly one of many concurrent attempts take a seat freed by a cancellation', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 1 });
    const first = await bookSlot(ctx.deps, input(slotId, 1000));
    await transition(ctx.deps, first.appointment.id, 'cancel', { actor: 'patient' });
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 0, live: 0 });

    const outcomes = await Promise.all(
      Array.from({ length: 100 }, (_, i) => codeOf(bookSlot(ctx.deps, input(slotId, i)))),
    );
    expect(outcomes.filter((o) => o === 'OK')).toHaveLength(1);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
  });

  it('rejects the second booking of the same patient in an overbooked slot', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 2 });
    await bookSlot(ctx.deps, input(slotId, 1));
    expect(await codeOf(bookSlot(ctx.deps, input(slotId, 1)))).toBe('ALREADY_BOOKED');
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
  });

  it('refuses slots that have already started', async () => {
    const { slotId } = await makeSlot(ctx.db, { startsInMinutes: -5 });
    expect(await codeOf(bookSlot(ctx.deps, input(slotId, 1)))).toBe('SLOT_IN_PAST');
  });
});

describe('per-patient limit', () => {
  it('caps upcoming online bookings per phone number, even when they race', async () => {
    const slots = await Promise.all(Array.from({ length: 6 }, () => makeSlot(ctx.db)));
    const outcomes = await Promise.all(
      slots.map(({ slotId }) => codeOf(bookSlot(ctx.deps, input(slotId, 42)))),
    );
    expect(outcomes.filter((o) => o === 'OK')).toHaveLength(MAX_UPCOMING_ONLINE_BOOKINGS);
    expect(outcomes.filter((o) => o === 'BOOKING_LIMIT')).toHaveLength(6 - MAX_UPCOMING_ONLINE_BOOKINGS);
  });

  it('does not limit receptionists booking by phone', async () => {
    const slots = await Promise.all(Array.from({ length: 5 }, () => makeSlot(ctx.db)));
    for (const { slotId } of slots) {
      expect(await codeOf(bookSlot(ctx.deps, input(slotId, 43, { source: 'phone' })))).toBe('OK');
    }
  });
});

describe('idempotent retries', () => {
  it('returns the original booking and link when a request is retried', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const req = input(slotId, 1);

    const a = await bookSlot(ctx.deps, req);
    const b = await bookSlot(ctx.deps, req);

    expect(b.replayed).toBe(true);
    expect(b.appointment.id).toBe(a.appointment.id);
    expect(b.linkToken).toBe(a.linkToken);
  });

  it('creates one booking when the same request arrives many times at once', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 5 });
    const req = input(slotId, 1);

    const results = await Promise.all(Array.from({ length: 20 }, () => bookSlot(ctx.deps, req)));

    expect(new Set(results.map((r) => r.appointment.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
  });

  it('rejects an idempotency key reused for a different slot', async () => {
    const one = await makeSlot(ctx.db);
    const two = await makeSlot(ctx.db);
    const key = randomUUID();
    await bookSlot(ctx.deps, input(one.slotId, 1, { idempotencyKey: key }));
    expect(await codeOf(bookSlot(ctx.deps, input(two.slotId, 1, { idempotencyKey: key })))).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
  });

  it('rejects a retry that reuses the key with a different phone number', async () => {
    const { slotId } = await makeSlot(ctx.db, { capacity: 2 });
    const key = randomUUID();
    await bookSlot(ctx.deps, input(slotId, 1, { idempotencyKey: key }));
    expect(await codeOf(bookSlot(ctx.deps, input(slotId, 2, { idempotencyKey: key })))).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
  });
});

describe('cancellation', () => {
  it('frees the seat once, even if cancel is sent twice', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const { appointment } = await bookSlot(ctx.deps, input(slotId, 1));

    const first = await transition(ctx.deps, appointment.id, 'cancel', { actor: 'patient' });
    const second = await transition(ctx.deps, appointment.id, 'cancel', { actor: 'patient' });

    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 0, live: 0 });
  });

  it('stops pending reminders for a cancelled appointment', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const { appointment } = await bookSlot(ctx.deps, input(slotId, 1));
    await transition(ctx.deps, appointment.id, 'cancel', { actor: 'patient' });

    const { rows } = await ctx.db.query(
      `SELECT kind, status FROM messages WHERE appointment_id = $1 ORDER BY kind`,
      [appointment.id],
    );
    expect(rows).toEqual([
      { kind: 'booking_confirmation', status: 'skipped' },
      { kind: 'reminder', status: 'skipped' },
    ]);
  });

  it('does not let a patient cancel after the appointment has started', async () => {
    const { slotId } = await makeSlot(ctx.db, { startsInMinutes: 30 });
    const { appointment } = await bookSlot(ctx.deps, input(slotId, 1));
    await ctx.db.query(`UPDATE slots SET starts_at = now() - interval '1 minute' WHERE id = $1`, [slotId]);

    expect(await codeOf(transition(ctx.deps, appointment.id, 'cancel', { actor: 'patient' }))).toBe('TOO_LATE');
  });

  it('only allows a no-show once the appointment has started', async () => {
    const { slotId, clinicId } = await makeSlot(ctx.db, { startsInMinutes: 30 });
    const { appointment } = await bookSlot(ctx.deps, input(slotId, 1));
    const staff = await makeStaff(ctx.db, clinicId);
    const clinic = { actor: 'clinic' as const, ...staff };

    expect(await codeOf(transition(ctx.deps, appointment.id, 'no_show', clinic))).toBe('TOO_EARLY');
    await ctx.db.query(`UPDATE slots SET starts_at = now() - interval '5 minutes' WHERE id = $1`, [slotId]);
    expect((await transition(ctx.deps, appointment.id, 'no_show', clinic)).appointment.status).toBe('no_show');
  });

  it('keeps clinic-only actions away from patients', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const { appointment } = await bookSlot(ctx.deps, input(slotId, 1));
    expect(await codeOf(transition(ctx.deps, appointment.id, 'check_in', { actor: 'patient' }))).toBe('INVALID_TRANSITION');
  });
});

describe('live updates', () => {
  it('publishes the appointment and the new slot count to the clinic channel', async () => {
    const { slotId, clinicId } = await makeSlot(ctx.db);
    ctx.events.length = 0;
    await bookSlot(ctx.deps, input(slotId, 1, { source: 'phone' }));

    // Published after the response, off the request path.
    await vi.waitFor(() => expect(ctx.events.map((e) => e.type)).toEqual(['appointment.upserted', 'slot.updated']));
    expect(ctx.events.every((e) => e.clinicId === clinicId)).toBe(true);
  });
});
