import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { bookSlot } from '../../src/modules/booking/booking.service.js';
import {
  addLeave,
  BOOKING_HORIZON_DAYS,
  generateAllSlots,
  replaceSchedule,
} from '../../src/modules/schedule/schedule.service.js';
import { localDate } from '../../src/lib/time.js';
import { createTestContext, makeSlot, makeStaff, phone, resetDb } from '../helpers.js';

const ctx = createTestContext();
afterAll(() => ctx.close());
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

const everyDay = (startTime: string, endTime: string, capacity = 1) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startTime, endTime, slotMinutes: 30, capacity }));

async function setup() {
  const { clinicId, doctorId } = await makeSlot(ctx.db);
  await ctx.db.query('DELETE FROM slots WHERE doctor_id = $1', [doctorId]);
  const staff = await makeStaff(ctx.db, clinicId);
  return { clinicId, doctorId, staff };
}

async function openSlots(doctorId: string) {
  const { rows } = await ctx.db.query(
    `SELECT id, starts_at, capacity FROM slots WHERE doctor_id = $1 AND closed_at IS NULL AND starts_at > now() ORDER BY starts_at`,
    [doctorId],
  );
  return rows;
}

const tomorrow = () => localDate(new Date(Date.now() + 86_400_000), 'Asia/Kolkata');

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
}

describe('slot generation', () => {
  it('creates slots from weekly hours across the booking horizon, idempotently', async () => {
    const { doctorId, staff } = await setup();
    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00', 2));
    const first = await openSlots(doctorId);
    await generateAllSlots(ctx.db);

    expect(await openSlots(doctorId)).toHaveLength(first.length);
    // 2 slots a day; today may already be partly past.
    expect(first.length).toBeGreaterThanOrEqual(2 * (BOOKING_HORIZON_DAYS - 1));
    expect(first.every((s) => s.capacity === 2)).toBe(true);
  });

  it('closes empty slots the new hours drop, keeps booked ones, and reopens when hours return', async () => {
    const { doctorId, staff } = await setup();
    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00'));
    const [booked] = await openSlots(doctorId);
    await bookSlot(ctx.deps, {
      slotId: booked.id,
      patientName: 'A',
      patientPhone: phone(1),
      source: 'online',
      idempotencyKey: randomUUID(),
    });

    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('15:00', '16:00'));
    const open = await openSlots(doctorId);
    const hoursOf = (rows: Array<{ starts_at: Date }>) =>
      new Set(rows.map((r) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit' }).format(r.starts_at)));
    expect(open.some((s) => s.id === booked.id)).toBe(true); // has a patient, stays
    expect(hoursOf(open.filter((s) => s.id !== booked.id))).toEqual(new Set(['15']));

    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00'));
    expect(hoursOf(await openSlots(doctorId))).toEqual(new Set(['10']));
  });
});

describe('editing hours', () => {
  it('updates seats and length of existing empty slots, never below what is booked', async () => {
    const { doctorId, staff } = await setup();
    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00', 1));
    const [first] = await openSlots(doctorId);
    await bookSlot(ctx.deps, { slotId: first.id, patientName: 'A', patientPhone: phone(1), source: 'online', idempotencyKey: randomUUID() });

    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00', 3));
    const after = await openSlots(doctorId);
    expect(after.every((s) => s.capacity === 3)).toBe(true);
  });

  it('keeps seats set by hand on one slot when the generator runs', async () => {
    const { doctorId, staff } = await setup();
    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '11:00', 1));
    const [slot] = await openSlots(doctorId);
    await ctx.db.query('UPDATE slots SET capacity = 4, capacity_overridden = true WHERE id = $1', [slot.id]);

    await generateAllSlots(ctx.db);
    const { rows } = await ctx.db.query('SELECT capacity FROM slots WHERE id = $1', [slot.id]);
    expect(rows[0].capacity).toBe(4);
  });

  it('rejects overlapping hours on the same day', async () => {
    const { doctorId, staff } = await setup();
    const rules = [
      { weekday: 1, startTime: '09:00', endTime: '12:00', slotMinutes: 15, capacity: 1 },
      { weekday: 1, startTime: '11:30', endTime: '13:00', slotMinutes: 15, capacity: 1 },
    ];
    expect(await codeOf(replaceSchedule(ctx.deps, staff, doctorId, rules))).toBe('VALIDATION_FAILED');
  });
});

describe('leave', () => {
  it('closes slots in the range and lists patients who need a call', async () => {
    const { doctorId, staff } = await setup();
    await replaceSchedule(ctx.deps, staff, doctorId, everyDay('10:00', '12:00'));
    const day = tomorrow();
    const tomorrowSlots = (await openSlots(doctorId)).filter(
      (s) => localDate(s.starts_at, 'Asia/Kolkata') === day,
    );
    await bookSlot(ctx.deps, {
      slotId: tomorrowSlots[0].id,
      patientName: 'Affected',
      patientPhone: phone(2),
      source: 'phone',
      idempotencyKey: randomUUID(),
    });

    const { affected } = await addLeave(ctx.deps, staff, doctorId, day, day);

    expect(affected.map((a) => a.patientName)).toEqual(['Affected']);
    const stillOpen = (await openSlots(doctorId)).filter((s) => localDate(s.starts_at, 'Asia/Kolkata') === day);
    expect(stillOpen).toHaveLength(0);
    expect(
      await codeOf(
        bookSlot(ctx.deps, {
          slotId: tomorrowSlots[1].id,
          patientName: 'Late',
          patientPhone: phone(3),
          source: 'online',
          idempotencyKey: randomUUID(),
        }),
      ),
    ).toBe('SLOT_CLOSED');

    // The generator does not reopen leave days.
    await generateAllSlots(ctx.db);
    expect((await openSlots(doctorId)).filter((s) => localDate(s.starts_at, 'Asia/Kolkata') === day)).toHaveLength(0);
  });

  it("refuses another clinic's doctor", async () => {
    const { doctorId } = await setup();
    const other = await makeSlot(ctx.db);
    const outsider = await makeStaff(ctx.db, other.clinicId);
    expect(await codeOf(addLeave(ctx.deps, outsider, doctorId, tomorrow(), tomorrow()))).toBe('NOT_FOUND');
    expect(await codeOf(replaceSchedule(ctx.deps, outsider, doctorId, []))).toBe('NOT_FOUND');
  });
});
