import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { transition } from '../../src/modules/appointments/appointment.service.js';
import { bookSlot } from '../../src/modules/booking/booking.service.js';
import { MockProvider } from '../../src/modules/messaging/provider.js';
import { processDueMessages } from '../../src/modules/messaging/worker.js';
import { dayStats } from '../../src/modules/reception/stats.js';
import { createTestContext, makeStaff, phone, resetDb } from '../helpers.js';

const ctx = createTestContext();
afterAll(() => ctx.close());
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

/** One clinic, one doctor, `n` slots an hour from now, 15 minutes apart. */
async function clinicWithSlots(n: number) {
  const { rows: c } = await ctx.db.query(
    `INSERT INTO clinics (slug, name, address) VALUES ($1, 'Stats Clinic', 'Road') RETURNING id`,
    [`stats-${randomUUID()}`],
  );
  const { rows: d } = await ctx.db.query(
    `INSERT INTO doctors (clinic_id, name, specialty) VALUES ($1, 'Dr. S', 'GP') RETURNING id`,
    [c[0].id],
  );
  const base = Date.now() + 60 * 60_000;
  const slotIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const start = new Date(base + i * 15 * 60_000);
    const { rows } = await ctx.db.query(
      `INSERT INTO slots (doctor_id, starts_at, ends_at) VALUES ($1, $2, $3) RETURNING id`,
      [d[0].id, start, new Date(start.getTime() + 15 * 60_000)],
    );
    slotIds.push(rows[0].id);
  }
  // The measured window starts two hours back, so a slot can be moved into the past and still count.
  return { clinicId: c[0].id as string, slotIds, from: new Date(Date.now() - 2 * 60 * 60_000), to: new Date(base + n * 15 * 60_000) };
}

describe('day stats', () => {
  it('reports the numbers behind each product goal', async () => {
    const { clinicId, slotIds, from, to } = await clinicWithSlots(4);
    const staff = await makeStaff(ctx.db, clinicId);
    const clinic = { actor: 'clinic' as const, ...staff };
    const ids: string[] = [];
    for (const [i, slotId] of slotIds.entries()) {
      const r = await bookSlot(ctx.deps, {
        slotId,
        patientName: `P${i}`,
        patientPhone: phone(i),
        source: 'online',
        idempotencyKey: randomUUID(),
      });
      ids.push(r.appointment.id);
    }
    await processDueMessages(ctx.deps, new MockProvider()); // 4 confirmations sent

    // P0: checked in early, called in 25 minutes after the slot started.
    await transition(ctx.deps, ids[0]!, 'check_in', clinic);
    await transition(ctx.deps, ids[0]!, 'call_in', clinic);
    await ctx.db.query(
      `UPDATE appointments a SET checked_in_at = s.starts_at - interval '10 minutes',
                                 called_in_at = s.starts_at + interval '25 minutes'
         FROM slots s WHERE s.id = a.slot_id AND a.id = $1`,
      [ids[0]],
    );
    // P2: cancelled by the clinic. P3: cancelled by the patient.
    await transition(ctx.deps, ids[2]!, 'cancel', clinic);
    await transition(ctx.deps, ids[3]!, 'cancel', { actor: 'patient' });
    // P1: no-show, which is only possible once their time has come. Move their slot into the past
    // while keeping it inside the day being measured.
    await ctx.db.query(
      `UPDATE slots SET starts_at = now() - interval '30 minutes', ends_at = now() - interval '15 minutes' WHERE id = $1`,
      [slotIds[1]],
    );
    await transition(ctx.deps, ids[1]!, 'no_show', clinic);

    const stats = await dayStats(ctx.db, clinicId, from, to);
    expect(stats).toMatchObject({
      appointments: 2, // P0 and the no-show; cancellations do not count
      noShows: 1,
      clinicCancellations: 1,
      patientCancellations: 1,
      avgWaitMinutes: 25, // only P0 was called in; early arrival is not counted as waiting
      // 4 sent confirmations at 16p = 64p, over the 2 appointments that went ahead
      messagePaisePerAppointment: 32,
    });
  });

  it('moves through check-in, call-in and done', async () => {
    const { clinicId, slotIds } = await clinicWithSlots(1);
    const staff = await makeStaff(ctx.db, clinicId);
    const clinic = { actor: 'clinic' as const, ...staff };
    const { appointment } = await bookSlot(ctx.deps, {
      slotId: slotIds[0]!,
      patientName: 'P',
      patientPhone: phone(1),
      source: 'phone',
      idempotencyKey: randomUUID(),
    });
    await transition(ctx.deps, appointment.id, 'check_in', clinic);
    const called = await transition(ctx.deps, appointment.id, 'call_in', clinic);
    const done = await transition(ctx.deps, appointment.id, 'complete', clinic);
    expect(called.appointment).toMatchObject({ status: 'in_consultation' });
    expect(called.appointment.calledInAt).not.toBeNull();
    expect(done.appointment.status).toBe('completed');
  });
});
