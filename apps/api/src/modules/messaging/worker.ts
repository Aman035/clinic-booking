import type { Deps } from '../../deps.js';
import { deriveLinkToken } from '../../lib/tokens.js';
import { manageUrl } from '../booking/booking.routes.js';
import type { MessageProvider } from './provider.js';
import { bookingConfirmation, cancellation, reminder } from './templates.js';

const BATCH_SIZE = 100;
const MAX_ATTEMPTS = 3;
/** A row stuck in 'sending' this long belongs to a worker that died; reclaim it. */
const STALE_LOCK = '5 minutes';

interface DueMessage {
  id: string;
  kind: 'booking_confirmation' | 'reminder' | 'cancellation';
  channel: 'whatsapp' | 'sms';
  attempts: number;
  phone: string;
  clinic_name: string;
  doctor_name: string;
  timezone: string;
  starts_at: Date;
  link_id: string;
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
  const { rows } = await deps.db.query<DueMessage>(
    `WITH due AS (
       SELECT m.id FROM messages m
        WHERE (m.status = 'pending' AND m.send_at <= now())
           OR (m.status = 'sending' AND m.locked_at < now() - interval '${STALE_LOCK}')
        ORDER BY m.send_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE messages m
        SET status = 'sending', locked_at = now(), attempts = m.attempts + 1
       FROM due, appointments a, patients p, doctors d, clinics c, slots s, appointment_links l
      WHERE m.id = due.id AND a.id = m.appointment_id AND p.id = a.patient_id
        -- never send "please confirm" for an appointment that is no longer live
        AND (m.kind = 'cancellation' OR a.status IN ('booked', 'confirmed'))
        AND d.id = a.doctor_id AND c.id = a.clinic_id AND s.id = a.slot_id
        AND l.appointment_id = a.id
  RETURNING m.id, m.kind, m.channel, m.attempts, p.phone, c.name AS clinic_name,
            d.name AS doctor_name, c.timezone, s.starts_at, l.id AS link_id`,
    [BATCH_SIZE],
  );

  await Promise.all(rows.map((m) => sendOne(deps, provider, m)));
  return rows.length;
}

async function sendOne(deps: Deps, provider: MessageProvider, m: DueMessage): Promise<void> {
  const data = {
    clinicName: m.clinic_name,
    doctorName: m.doctor_name,
    startsAt: m.starts_at,
    timezone: m.timezone,
    link: manageUrl(deps, deriveLinkToken(deps.config.LINK_SECRET, m.link_id)),
  };
  const body =
    m.kind === 'reminder' ? reminder(data) : m.kind === 'cancellation' ? cancellation(data) : bookingConfirmation(data);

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
