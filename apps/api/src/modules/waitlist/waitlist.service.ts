import { randomUUID } from 'node:crypto';
import type { Deps } from '../../deps.js';
import { withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { localDate } from '../../lib/time.js';
import { deriveLinkToken, hashToken, isWellFormedToken } from '../../lib/tokens.js';
import { bookSlot, type BookingResult } from '../booking/booking.service.js';

/** How many waiters are offered each freed seat at once. First to tap wins. */
export const OFFERS_PER_SEAT = 3;
/** An offer is worth acting on quickly; after this it lapses and the seat is open to everyone. */
const OFFER_TTL_MINUTES = 20;
/** Not worth offering a seat that starts too soon for anyone to get there. */
const MIN_LEAD_MINUTES = 30;

export async function joinWaitlist(
  deps: Deps,
  input: { doctorId: string; day: string; patientName: string; patientPhone: string },
): Promise<{ position: number }> {
  return withTx(deps.db, async (tx) => {
    const doctor = await tx.query<{ clinic_id: string; timezone: string }>(
      `SELECT d.clinic_id, c.timezone FROM doctors d JOIN clinics c ON c.id = d.clinic_id WHERE d.id = $1`,
      [input.doctorId],
    );
    if (!doctor.rows[0]) throw new AppError('NOT_FOUND', 'Doctor not found');
    if (input.day < localDate(new Date(), doctor.rows[0].timezone)) {
      throw new AppError('VALIDATION_FAILED', 'That day has passed');
    }
    const { rows: p } = await tx.query<{ id: string }>(
      `INSERT INTO patients (phone, name) VALUES ($1, $2)
       ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone RETURNING id`,
      [input.patientPhone, input.patientName],
    );
    await tx.query(
      `INSERT INTO waitlist_entries (doctor_id, clinic_id, day, patient_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (doctor_id, day, patient_id) WHERE status = 'waiting' DO NOTHING`,
      [input.doctorId, doctor.rows[0].clinic_id, input.day, p[0]!.id],
    );
    const { rows } = await tx.query<{ position: number }>(
      `SELECT count(*)::int AS position FROM waitlist_entries
        WHERE doctor_id = $1 AND day = $2 AND status = 'waiting'
          AND created_at <= (SELECT created_at FROM waitlist_entries
                              WHERE doctor_id = $1 AND day = $2 AND patient_id = $3 AND status = 'waiting')`,
      [input.doctorId, input.day, p[0]!.id],
    );
    return { position: rows[0]!.position };
  });
}

/**
 * Called after a seat is freed (a cancellation). Offers it to the first few people waiting for that
 * doctor on that day, and queues a message to each. Best effort and idempotent: running it twice
 * for the same seat offers it to nobody new (unique entry + slot).
 */
export async function offerFreedSeat(deps: Deps, slotId: string): Promise<number> {
  return withTx(deps.db, async (tx) => {
    const { rows: slots } = await tx.query<{ doctor_id: string; starts_at: Date; timezone: string; free: number }>(
      `SELECT s.doctor_id, s.starts_at, c.timezone, s.capacity - s.booked_count AS free
         FROM slots s JOIN doctors d ON d.id = s.doctor_id JOIN clinics c ON c.id = d.clinic_id
        WHERE s.id = $1 AND s.closed_at IS NULL
          AND s.starts_at > now() + make_interval(mins => $2)`,
      [slotId, MIN_LEAD_MINUTES],
    );
    const slot = slots[0];
    if (!slot || slot.free <= 0) return 0;

    const { rows: entries } = await tx.query<{ id: string }>(
      `SELECT e.id FROM waitlist_entries e
        WHERE e.doctor_id = $1 AND e.day = $2 AND e.status = 'waiting'
          AND NOT EXISTS (SELECT 1 FROM waitlist_offers o WHERE o.entry_id = e.id AND o.slot_id = $3)
        ORDER BY e.created_at
        LIMIT $4
        FOR UPDATE SKIP LOCKED`,
      [slot.doctor_id, localDate(slot.starts_at, slot.timezone), slotId, OFFERS_PER_SEAT],
    );

    for (const e of entries) {
      const offerId = randomUUID();
      const token = offerToken(deps.config.LINK_SECRET, offerId);
      await tx.query(
        `INSERT INTO waitlist_offers (id, entry_id, slot_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, LEAST(now() + make_interval(mins => $5), $6))`,
        [offerId, e.id, slotId, hashToken(token), OFFER_TTL_MINUTES, slot.starts_at],
      );
      await tx.query(
        `INSERT INTO messages (waitlist_offer_id, kind, channel, send_at) VALUES ($1, 'waitlist_offer', 'whatsapp', now())`,
        [offerId],
      );
    }
    return entries.length;
  });
}

/** Offer links use the same scheme as appointment links, domain-separated by the prefix. */
export function offerToken(secret: string, offerId: string): string {
  return deriveLinkToken(secret, `offer:${offerId}`);
}

interface OfferRow {
  id: string;
  entry_id: string;
  slot_id: string;
  expires_at: Date;
  claimed_at: Date | null;
  entry_status: string;
  patient_name: string;
  patient_phone: string;
  starts_at: Date;
  ends_at: Date;
  free: number;
  closed: boolean;
  clinic_name: string;
  clinic_address: string;
  timezone: string;
  doctor_name: string;
  specialty: string;
}

async function loadOffer(deps: Deps, token: string): Promise<OfferRow> {
  if (!isWellFormedToken(token)) throw new AppError('LINK_INVALID', 'This link is not valid');
  const { rows } = await deps.db.query<OfferRow>(
    `SELECT o.id, o.entry_id, o.slot_id, o.expires_at, o.claimed_at, e.status AS entry_status,
            p.name AS patient_name, p.phone AS patient_phone,
            s.starts_at, s.ends_at, s.capacity - s.booked_count AS free, s.closed_at IS NOT NULL AS closed,
            c.name AS clinic_name, c.address AS clinic_address, c.timezone,
            d.name AS doctor_name, d.specialty
       FROM waitlist_offers o
       JOIN waitlist_entries e ON e.id = o.entry_id
       JOIN patients p ON p.id = e.patient_id
       JOIN slots s ON s.id = o.slot_id
       JOIN doctors d ON d.id = s.doctor_id
       JOIN clinics c ON c.id = d.clinic_id
      WHERE o.token_hash = $1`,
    [hashToken(token)],
  );
  if (!rows[0]) throw new AppError('LINK_INVALID', 'This link is not valid');
  return rows[0];
}

/** What the offer link shows. Same minimum as an appointment link: no name, no phone. */
export interface OfferView {
  state: 'open' | 'taken' | 'expired' | 'claimed';
  startsAt: string;
  endsAt: string;
  timezone: string;
  clinic: { name: string; address: string };
  doctor: { name: string; specialty: string };
}

export async function viewOffer(deps: Deps, token: string): Promise<OfferView> {
  const o = await loadOffer(deps, token);
  return toView(o);
}

function toView(o: OfferRow): OfferView {
  const state = o.claimed_at
    ? 'claimed'
    : o.expires_at <= new Date() || o.starts_at <= new Date()
      ? 'expired'
      : o.free <= 0 || o.closed
        ? 'taken'
        : 'open';
  return {
    state,
    startsAt: o.starts_at.toISOString(),
    endsAt: o.ends_at.toISOString(),
    timezone: o.timezone,
    clinic: { name: o.clinic_name, address: o.clinic_address },
    doctor: { name: o.doctor_name, specialty: o.specialty },
  };
}

/**
 * Takes the offered seat. Goes through the normal booking path, so if two waiters tap at once
 * exactly one gets it. The idempotency key makes a retried tap return the same booking.
 */
export async function claimOffer(deps: Deps, token: string): Promise<BookingResult> {
  const o = await loadOffer(deps, token);
  if (o.expires_at <= new Date() && !o.claimed_at) throw new AppError('LINK_EXPIRED', 'This offer has expired');

  const result = await bookSlot(deps, {
    slotId: o.slot_id,
    patientName: o.patient_name,
    patientPhone: o.patient_phone,
    source: 'online',
    idempotencyKey: `waitlist-offer:${o.id}`,
  });
  await deps.db.query(`UPDATE waitlist_offers SET claimed_at = coalesce(claimed_at, now()) WHERE id = $1`, [o.id]);
  await deps.db.query(`UPDATE waitlist_entries SET status = 'booked' WHERE id = $1`, [o.entry_id]);
  return result;
}
