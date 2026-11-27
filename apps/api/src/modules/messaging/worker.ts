import type { Deps } from '../../deps.js';
import { deriveLinkToken } from '../../lib/tokens.js';
import { manageUrl } from '../booking/booking.routes.js';
import type { MessageProvider } from './provider.js';
import { offerToken } from '../waitlist/waitlist.service.js';
import { bookingConfirmation, cancellation, reminder, waitlistOffer } from './templates.js';

const BATCH_SIZE = 100;
const MAX_ATTEMPTS = 3;
/** A row stuck in 'sending' this long belongs to a worker that died; reclaim it. */
const STALE_LOCK = '5 minutes';

interface DueMessage {
  id: string;
  kind: 'booking_confirmation' | 'reminder' | 'cancellation' | 'waitlist_offer';
  channel: 'whatsapp' | 'sms';
  attempts: number;
  phone: string;
  clinic_name: string;
  doctor_name: string;
  timezone: string;
  starts_at: Date;
  /** Appointment messages: the link id. Offer messages: the offer id. */
  subject_id: string;
  /** Offer messages only: false once the offer is claimed, expired or the seat is gone. */
  still_relevant: boolean;
}

/**
 * Claims a batch of due messages and sends them. Safe to run on every API instance at once:
 * FOR UPDATE SKIP LOCKED hands each row to exactly one worker.
 *
 * Delivery is at least once. A crash between the provider call and marking the row sent can
 * repeat a message. We pass our message id as the provider's client reference so a real provider
 * integration can dedupe; a repeated reminder is harmless anyway.
 */
export async function processDueMessages(deps: Deps, provider: MessageProvider): Promise<number> {
  const [appointments, offers] = [await claimAppointmentMessages(deps), await claimOfferMessages(deps)];
  const rows = [...appointments, ...offers];
  await Promise.all(rows.map((m) => sendOne(deps, provider, m)));
  return rows.length;
}

const DUE = (subject: 'appointment_id' | 'waitlist_offer_id') => `
  WITH due AS (
    SELECT m.id FROM messages m
     WHERE m.${subject} IS NOT NULL
       AND ((m.status = 'pending' AND m.send_at <= now())
         OR (m.status = 'sending' AND m.locked_at < now() - interval '${STALE_LOCK}'))
     ORDER BY m.send_at
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )`;

async function claimAppointmentMessages(deps: Deps): Promise<DueMessage[]> {
  const { rows } = await deps.db.query<DueMessage>(
    `${DUE('appointment_id')}
     UPDATE messages m
        SET status = 'sending', locked_at = now(), attempts = m.attempts + 1
       FROM due, appointments a, patients p, doctors d, clinics c, slots s, appointment_links l
      WHERE m.id = due.id AND a.id = m.appointment_id AND p.id = a.patient_id
        -- never send "please confirm" for an appointment that is no longer live
        AND (m.kind = 'cancellation' OR a.status IN ('booked', 'confirmed'))
        AND d.id = a.doctor_id AND c.id = a.clinic_id AND s.id = a.slot_id
        AND l.appointment_id = a.id
  RETURNING m.id, m.kind, m.channel, m.attempts, p.phone, c.name AS clinic_name,
            d.name AS doctor_name, c.timezone, s.starts_at, l.id AS subject_id, true AS still_relevant`,
    [BATCH_SIZE],
  );
  return rows;
}

async function claimOfferMessages(deps: Deps): Promise<DueMessage[]> {
  const { rows } = await deps.db.query<DueMessage>(
    `${DUE('waitlist_offer_id')}
     UPDATE messages m
        SET status = 'sending', locked_at = now(), attempts = m.attempts + 1
       FROM due, waitlist_offers o, waitlist_entries e, patients p, slots s, doctors d, clinics c
      WHERE m.id = due.id AND o.id = m.waitlist_offer_id AND e.id = o.entry_id AND p.id = e.patient_id
        AND s.id = o.slot_id AND d.id = s.doctor_id AND c.id = d.clinic_id
  RETURNING m.id, m.kind, m.channel, m.attempts, p.phone, c.name AS clinic_name,
            d.name AS doctor_name, c.timezone, s.starts_at, o.id AS subject_id,
            (o.claimed_at IS NULL AND o.expires_at > now() AND e.status = 'waiting'
              AND s.booked_count < s.capacity AND s.closed_at IS NULL) AS still_relevant`,
    [BATCH_SIZE],
  );
  return rows;
}

async function sendOne(deps: Deps, provider: MessageProvider, m: DueMessage): Promise<void> {
  if (!m.still_relevant) {
    // e.g. a waitlist offer whose seat was taken before we got to it. Nothing to say.
    await deps.db.query(`UPDATE messages SET status = 'skipped', locked_at = NULL WHERE id = $1`, [m.id]);
    return;
  }
  const isOffer = m.kind === 'waitlist_offer';
  const base = deps.config.PUBLIC_WEB_URL.replace(/\/$/, '');
  const data = {
    clinicName: m.clinic_name,
    doctorName: m.doctor_name,
    startsAt: m.starts_at,
    timezone: m.timezone,
    link: isOffer
      ? `${base}/#/w/${offerToken(deps.config.LINK_SECRET, m.subject_id)}`
      : manageUrl(deps, deriveLinkToken(deps.config.LINK_SECRET, m.subject_id)),
  };
  const body = {
    booking_confirmation: bookingConfirmation,
    reminder,
    cancellation,
    waitlist_offer: waitlistOffer,
  }[m.kind](data);

  const result = await provider
    .send({ id: m.id, to: m.phone, channel: m.channel, body })
    .catch((err: Error) => ({ ok: false, costPaise: 0, error: err.message }));

  if (result.ok) {
    await deps.db.query(
      `UPDATE messages SET status = 'sent', sent_at = now(), cost_paise = $2, last_error = NULL
        WHERE id = $1`,
      [m.id, result.costPaise],
    );
    return;
  }

  // WhatsApp failed (not on WhatsApp, template rejected, provider down): fall back to SMS,
  // then retry with backoff, then give up and leave it visible as failed.
  const giveUp = m.attempts >= MAX_ATTEMPTS;
  await deps.db.query(
    `UPDATE messages
        SET status = $2, channel = 'sms', last_error = $3, locked_at = NULL,
            send_at = now() + make_interval(secs => 30 * power(2, attempts))
      WHERE id = $1 AND status = 'sending'`, // a cancellation may have skipped it meanwhile
    [m.id, giveUp ? 'failed' : 'pending', result.error ?? 'unknown error'],
  );
  deps.log.warn({ messageId: m.id, attempts: m.attempts, giveUp }, 'message send failed');
}

/** Polls for due messages. Returns a stop function. */
export function startMessageWorker(deps: Deps, provider: MessageProvider, intervalMs = 2_000): () => Promise<void> {
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();

  const tick = async () => {
    if (stopped) return;
    running = processDueMessages(deps, provider).catch((err) =>
      deps.log.error({ err }, 'message worker tick failed'),
    );
    await running;
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  let timer = setTimeout(tick, intervalMs);

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
