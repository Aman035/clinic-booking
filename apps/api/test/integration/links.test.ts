import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { bookSlot } from '../../src/modules/booking/booking.service.js';
import { cancelByToken, viewByToken } from '../../src/modules/links/links.service.js';
import { transition } from '../../src/modules/appointments/appointment.service.js';
import { MockProvider } from '../../src/modules/messaging/provider.js';
import { processDueMessages } from '../../src/modules/messaging/worker.js';
import { createTestContext, makeSlot, makeStaff, phone, resetDb, slotState } from '../helpers.js';

const ctx = createTestContext();
afterAll(() => ctx.close());
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

const REASON = 'recurring chest pain and anxiety';

async function bookWithReason() {
  const { slotId } = await makeSlot(ctx.db);
  const result = await bookSlot(ctx.deps, {
    slotId,
    patientName: 'Asha Verma',
    patientPhone: phone(7),
    visitReason: REASON,
    source: 'phone',
    idempotencyKey: randomUUID(),
  });
  return { slotId, ...result };
}

describe('patient links', () => {
  it('shows only clinic, doctor, time and actions', async () => {
    const { linkToken } = await bookWithReason();
    const view = await viewByToken(ctx.deps, linkToken);

    expect(Object.keys(view).sort()).toEqual(
      ['canCancel', 'clinic', 'doctor', 'endsAt', 'startsAt', 'status', 'timezone'].sort(),
    );
    const json = JSON.stringify(view);
    expect(json).not.toContain(REASON);
    expect(json).not.toContain('Asha');
    expect(json).not.toContain(phone(7).slice(3));
  });

  it('shows a booking as booked straight away and cancels without login, safely repeatable', async () => {
    const { linkToken, slotId } = await bookWithReason();

    expect(await viewByToken(ctx.deps, linkToken)).toMatchObject({ status: 'booked', canCancel: true });
    const cancelled = await cancelByToken(ctx.deps, linkToken);
    expect(cancelled).toMatchObject({ status: 'cancelled', canCancel: false });
    expect((await cancelByToken(ctx.deps, linkToken)).status).toBe('cancelled');
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 0, live: 0 });
  });

  it('rejects unknown and expired links', async () => {
    const { linkToken, appointment } = await bookWithReason();
    await expect(viewByToken(ctx.deps, 'x'.repeat(22))).rejects.toMatchObject({ code: 'LINK_INVALID' });

    await ctx.db.query(`UPDATE appointment_links SET expires_at = now() - interval '1 second' WHERE appointment_id = $1`, [
      appointment.id,
    ]);
    const err = await viewByToken(ctx.deps, linkToken).catch((e: AppError) => e);
    expect(err).toMatchObject({ code: 'LINK_EXPIRED' });
  });

  it('shows a running-late notice only for appointments today', async () => {
    const { linkToken, appointment } = await bookWithReason(); // 48h ahead
    await ctx.db.query(
      `UPDATE doctors SET running_late_minutes = 20, running_late_set_at = now() WHERE id = $1`,
      [appointment.doctorId],
    );
    expect((await viewByToken(ctx.deps, linkToken)).doctor.runningLateMinutes).toBe(0);

    await ctx.db.query(`UPDATE slots SET starts_at = now() + interval '1 minute', ends_at = now() + interval '16 minutes' WHERE id = $1`, [
      appointment.slotId,
    ]);
    expect((await viewByToken(ctx.deps, linkToken)).doctor.runningLateMinutes).toBe(20);
  });

  it('stores only a hash of the token', async () => {
    const { linkToken } = await bookWithReason();
    const { rows } = await ctx.db.query(`SELECT * FROM appointment_links`);
    expect(JSON.stringify(rows)).not.toContain(linkToken);
  });
});

describe('messages', () => {
  it('sends the confirmation with the same link, without the visit reason', async () => {
    const { linkToken } = await bookWithReason();
    const provider = new MockProvider();

    const sent = await processDueMessages(ctx.deps, provider);

    expect(sent).toBe(1); // the reminder is not due yet
    const [msg] = provider.sent;
    expect(msg?.channel).toBe('whatsapp');
    expect(msg?.body).toContain(`http://web.test/#/a/${linkToken}`);
    expect(msg?.body).not.toContain(REASON);

    const { rows } = await ctx.db.query(`SELECT status, cost_paise FROM messages WHERE kind = 'booking_confirmation'`);
    expect(rows[0]).toEqual({ status: 'sent', cost_paise: 16 });
  });

  it('falls back to SMS when WhatsApp fails', async () => {
    await bookWithReason();
    const failing = { send: async () => ({ ok: false, costPaise: 0, error: 'not on whatsapp' }) };

    await processDueMessages(ctx.deps, failing);
    const { rows } = await ctx.db.query(
      `SELECT status, channel, attempts FROM messages WHERE kind = 'booking_confirmation'`,
    );
    expect(rows[0]).toEqual({ status: 'pending', channel: 'sms', attempts: 1 });
  });

  it('tells the patient when the clinic cancels, without the visit reason', async () => {
    const { appointment } = await bookWithReason();
    const staff = await makeStaff(ctx.db, appointment.clinicId);
    await transition(ctx.deps, appointment.id, 'cancel', { actor: 'clinic', ...staff });
    const provider = new MockProvider();

    await processDueMessages(ctx.deps, provider);

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]?.body).toMatch(/has had to cancel/);
    expect(provider.sent[0]?.body).not.toContain(REASON);
  });

  it('does not send a reminder that was mid-send when the patient cancelled', async () => {
    const { appointment, linkToken } = await bookWithReason();
    // A worker claimed the message and then died; the lock is stale.
    await ctx.db.query(
      `UPDATE messages SET status = 'sending', locked_at = now() - interval '10 minutes'
        WHERE appointment_id = $1 AND kind = 'booking_confirmation'`,
      [appointment.id],
    );
    await cancelByToken(ctx.deps, linkToken);
    const provider = new MockProvider();

    expect(await processDueMessages(ctx.deps, provider)).toBe(0);
    const { rows } = await ctx.db.query(`SELECT DISTINCT status FROM messages WHERE appointment_id = $1`, [appointment.id]);
    expect(rows).toEqual([{ status: 'skipped' }]);
  });

  it('drops unsent messages once the patient has checked in', async () => {
    const { appointment } = await bookWithReason();
    const staff = await makeStaff(ctx.db, appointment.clinicId);
    await transition(ctx.deps, appointment.id, 'check_in', { actor: 'clinic', ...staff });

    expect(await processDueMessages(ctx.deps, new MockProvider())).toBe(0);
    const { rows } = await ctx.db.query(`SELECT DISTINCT status FROM messages WHERE appointment_id = $1`, [appointment.id]);
    expect(rows).toEqual([{ status: 'skipped' }]);
  });

  it('hands each due message to exactly one worker', async () => {
    for (let i = 0; i < 30; i++) {
      const { slotId } = await makeSlot(ctx.db);
      await bookSlot(ctx.deps, {
        slotId,
        patientName: `P${i}`,
        patientPhone: phone(i),
        source: 'online',
        idempotencyKey: randomUUID(),
      });
    }
    const providers = [new MockProvider(), new MockProvider(), new MockProvider()];
    await Promise.all(providers.map((p) => processDueMessages(ctx.deps, p)));

    expect(providers.reduce((n, p) => n + p.sent.length, 0)).toBe(30);
  });
});
