import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { localDate } from '../../src/lib/time.js';
import { transition } from '../../src/modules/appointments/appointment.service.js';
import { bookSlot } from '../../src/modules/booking/booking.service.js';
import { MockProvider } from '../../src/modules/messaging/provider.js';
import { processDueMessages } from '../../src/modules/messaging/worker.js';
import {
  claimOffer,
  joinWaitlist,
  offerFreedSeat,
  OFFERS_PER_SEAT,
  viewOffer,
} from '../../src/modules/waitlist/waitlist.service.js';
import { createTestContext, makeSlot, phone, resetDb, slotState } from '../helpers.js';

const ctx = createTestContext();
afterAll(() => ctx.close());
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
}

/** A full single-seat slot with `waiters` people waiting for that doctor and day. */
async function fullSlotWithWaitlist(waiters: number, startsInMinutes = 48 * 60) {
  const s = await makeSlot(ctx.db, { startsInMinutes });
  const holder = await bookSlot(ctx.deps, {
    slotId: s.slotId,
    patientName: 'Holder',
    patientPhone: phone(900),
    source: 'online',
    idempotencyKey: randomUUID(),
  });
  const day = localDate(new Date(Date.now() + startsInMinutes * 60_000), 'Asia/Kolkata');
  for (let i = 0; i < waiters; i++) {
    await joinWaitlist(ctx.deps, { doctorId: s.doctorId, day, patientName: `Waiter ${i}`, patientPhone: phone(i) });
  }
  return { ...s, day, holder };
}

/** Sends due messages and returns the offer links, in queue order. */
async function sendOffers(): Promise<string[]> {
  const provider = new MockProvider();
  await processDueMessages(ctx.deps, provider);
  return provider.sent
    .filter((m) => m.body.includes('/#/w/'))
    .map((m) => m.body.match(/#\/w\/([A-Za-z0-9_-]{22})/)![1]!);
}

describe('waitlist', () => {
  it('queues people in order and ignores a repeat join', async () => {
    const s = await makeSlot(ctx.db);
    const day = localDate(new Date(Date.now() + 86_400_000), 'Asia/Kolkata');
    const a = await joinWaitlist(ctx.deps, { doctorId: s.doctorId, day, patientName: 'A', patientPhone: phone(1) });
    const b = await joinWaitlist(ctx.deps, { doctorId: s.doctorId, day, patientName: 'B', patientPhone: phone(2) });
    const again = await joinWaitlist(ctx.deps, { doctorId: s.doctorId, day, patientName: 'A', patientPhone: phone(1) });
    expect([a.position, b.position, again.position]).toEqual([1, 2, 1]);
  });

  it('offers a cancelled seat to the first few waiters by message', async () => {
    const { holder } = await fullSlotWithWaitlist(OFFERS_PER_SEAT + 1);
    await transition(ctx.deps, holder.appointment.id, 'cancel', { actor: 'patient' });
    // The offer runs after the response; wait for it.
    await expect.poll(async () => (await ctx.db.query('SELECT count(*)::int AS n FROM waitlist_offers')).rows[0].n).toBe(
      OFFERS_PER_SEAT,
    );

    const links = await sendOffers();
    expect(links).toHaveLength(OFFERS_PER_SEAT);
  });

  it('gives the seat to exactly one waiter when several tap at once', async () => {
    const { slotId, holder } = await fullSlotWithWaitlist(OFFERS_PER_SEAT);
    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [slotId]);
    await offerFreedSeat(ctx.deps, slotId);
    const links = await sendOffers();

    const outcomes = await Promise.all(links.map((t) => codeOf(claimOffer(ctx.deps, t))));

    expect(outcomes.filter((o) => o === 'OK')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'SLOT_FULL')).toHaveLength(OFFERS_PER_SEAT - 1);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
    const views = await Promise.all(links.map((t) => viewOffer(ctx.deps, t)));
    expect(views.map((v) => v.state).sort()).toEqual(['claimed', 'taken', 'taken']);
  });

  it('returns the same booking when a claim is retried', async () => {
    const { slotId, holder } = await fullSlotWithWaitlist(1);
    await transition(ctx.deps, holder.appointment.id, 'cancel', { actor: 'patient' });
    await expect.poll(async () => (await ctx.db.query('SELECT count(*)::int AS n FROM waitlist_offers')).rows[0].n).toBe(1);
    const [link] = await sendOffers();

    const first = await claimOffer(ctx.deps, link!);
    const second = await claimOffer(ctx.deps, link!);
    expect(second.appointment.id).toBe(first.appointment.id);
    expect(await slotState(ctx.db, slotId)).toEqual({ booked: 1, live: 1 });
  });

  it('does not message an offer whose seat is gone before it is sent', async () => {
    const { slotId, holder } = await fullSlotWithWaitlist(1);
    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [slotId]);
    await offerFreedSeat(ctx.deps, slotId);
    await bookSlot(ctx.deps, {
      slotId,
      patientName: 'Walk-in',
      patientPhone: phone(500),
      source: 'phone',
      idempotencyKey: randomUUID(),
    });

    expect(await sendOffers()).toHaveLength(0);
    const { rows } = await ctx.db.query(`SELECT status FROM messages WHERE kind = 'waitlist_offer'`);
    expect(rows).toEqual([{ status: 'skipped' }]);
  });

  it('lets one waitlist entry turn into at most one booking', async () => {
    // Two seats free up for the same doctor and day; the one waiter gets an offer for each.
    const a = await fullSlotWithWaitlist(1);
    const { rows } = await ctx.db.query(
      `INSERT INTO slots (doctor_id, starts_at, ends_at)
       SELECT doctor_id, starts_at + interval '15 minutes', ends_at + interval '15 minutes' FROM slots WHERE id = $1
       RETURNING id`,
      [a.slotId],
    );
    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [a.holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [a.slotId]);
    await offerFreedSeat(ctx.deps, a.slotId);
    await offerFreedSeat(ctx.deps, rows[0].id);
    const links = await sendOffers();
    expect(links).toHaveLength(2);

    const outcomes = [await codeOf(claimOffer(ctx.deps, links[0]!)), await codeOf(claimOffer(ctx.deps, links[1]!))];
    expect(outcomes).toEqual(['OK', 'ALREADY_BOOKED']);
  });

  it('stops offering to someone who booked that doctor and day another way', async () => {
    const { slotId, doctorId, holder } = await fullSlotWithWaitlist(1);
    const { rows } = await ctx.db.query(
      `INSERT INTO slots (doctor_id, starts_at, ends_at)
       SELECT doctor_id, starts_at + interval '15 minutes', ends_at + interval '15 minutes' FROM slots WHERE id = $1
       RETURNING id`,
      [slotId],
    );
    // Waiter 0 books the other slot directly.
    await bookSlot(ctx.deps, {
      slotId: rows[0].id,
      patientName: 'Waiter 0',
      patientPhone: phone(0),
      source: 'online',
      idempotencyKey: randomUUID(),
    });
    const { rows: entry } = await ctx.db.query(`SELECT status FROM waitlist_entries WHERE doctor_id = $1`, [doctorId]);
    expect(entry[0].status).toBe('booked');

    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [slotId]);
    expect(await offerFreedSeat(ctx.deps, slotId)).toBe(0);
  });

  it('does not offer seats that start too soon to reach', async () => {
    const { slotId, holder } = await fullSlotWithWaitlist(1, 20);
    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [slotId]);
    expect(await offerFreedSeat(ctx.deps, slotId)).toBe(0);
  });

  it('rejects an expired offer', async () => {
    const { slotId, holder } = await fullSlotWithWaitlist(1);
    await ctx.db.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [holder.appointment.id]);
    await ctx.db.query(`UPDATE slots SET booked_count = 0 WHERE id = $1`, [slotId]);
    await offerFreedSeat(ctx.deps, slotId);
    const [link] = await sendOffers();
    await ctx.db.query(`UPDATE waitlist_offers SET expires_at = now() - interval '1 second'`);

    expect(await codeOf(claimOffer(ctx.deps, link!))).toBe('LINK_EXPIRED');
    expect((await viewOffer(ctx.deps, link!)).state).toBe('expired');
  });
});
