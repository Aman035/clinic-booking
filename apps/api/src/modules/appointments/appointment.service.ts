import type { PoolClient } from 'pg';
import type { Deps } from '../../deps.js';
import { withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { getStaffAppointment, type AppointmentStatus, type StaffAppointment } from './appointment.repo.js';
import { publishAppointment, publishSlot } from './appointment.events.js';
import { audit } from '../audit/audit.js';

export type Actor = 'patient' | 'clinic';
export type Action = 'cancel' | 'check_in' | 'call_in' | 'complete' | 'no_show';

/**
 * Allowed transitions. Anything not listed is rejected. Repeating an action that has already
 * happened (cancel twice, check in twice) is treated as success so retries on a flaky network are
 * safe.
 */
const TRANSITIONS: Record<Action, { from: AppointmentStatus[]; to: AppointmentStatus; actors: Actor[] }> = {
  cancel: { from: ['booked'], to: 'cancelled', actors: ['patient', 'clinic'] },
  check_in: { from: ['booked'], to: 'checked_in', actors: ['clinic'] },
  call_in: { from: ['checked_in'], to: 'in_consultation', actors: ['clinic'] },
  complete: { from: ['checked_in', 'in_consultation'], to: 'completed', actors: ['clinic'] },
  no_show: { from: ['booked'], to: 'no_show', actors: ['clinic'] },
};

export function canTransition(status: AppointmentStatus, action: Action, actor: Actor): boolean {
  const t = TRANSITIONS[action];
  return t.actors.includes(actor) && t.from.includes(status);
}

/** Who is acting. Clinic staff are always scoped to their own clinic. */
export type ActingAs = { actor: 'patient' } | { actor: 'clinic'; staffId: string; clinicId: string };

export interface TransitionResult {
  appointment: StaffAppointment;
  changed: boolean;
}

export async function transition(
  deps: Deps,
  appointmentId: string,
  action: Action,
  by: ActingAs,
): Promise<TransitionResult> {
  const actor = by.actor;
  const clinicScope = by.actor === 'clinic' ? by.clinicId : null;
  const t = TRANSITIONS[action];
  if (!t.actors.includes(actor)) throw new AppError('INVALID_TRANSITION', `${actor} cannot ${action}`);

  const result = await withTx(deps.db, async (tx) => {
    const updated = await tx.query<{ slot_id: string; clinic_id: string; starts_at: Date }>(
      `UPDATE appointments a
          SET status = $2::appointment_status,
              updated_at = now(),
              checked_in_at = CASE WHEN $2 = 'checked_in' THEN now() ELSE a.checked_in_at END,
              called_in_at  = CASE WHEN $2 = 'in_consultation' THEN now() ELSE a.called_in_at END,
              completed_at  = CASE WHEN $2 = 'completed'  THEN now() ELSE a.completed_at END,
              cancelled_at  = CASE WHEN $2 = 'cancelled'  THEN now() ELSE a.cancelled_at END,
              cancelled_by  = CASE WHEN $2 = 'cancelled'  THEN $4 ELSE a.cancelled_by END
         FROM slots s
        WHERE a.id = $1 AND s.id = a.slot_id AND a.status = ANY($3::appointment_status[])
          AND ($4 <> 'patient' OR s.starts_at > now())
          -- nobody can be a no-show before their appointment has started
          AND ($2::appointment_status <> 'no_show' OR s.starts_at <= now())
          AND ($5::uuid IS NULL OR a.clinic_id = $5)
    RETURNING a.slot_id, a.clinic_id, s.starts_at`,
      [appointmentId, t.to, t.from, actor, clinicScope],
    );

    if (updated.rowCount === 0) {
      const current = await getStaffAppointment(tx, appointmentId);
      // Another clinic's appointment looks exactly like a missing one.
      if (!current || (clinicScope && current.clinicId !== clinicScope)) {
        throw new AppError('NOT_FOUND', 'Appointment not found');
      }
      if (current.status === t.to) return { appointment: current, changed: false };
      if (actor === 'patient' && new Date(current.startsAt) <= new Date()) {
        throw new AppError('TOO_LATE', 'This appointment has already started');
      }
      if (action === 'no_show' && new Date(current.startsAt) > new Date()) {
        throw new AppError('TOO_EARLY', 'A patient can only be marked as a no-show once their time has started');
      }
      throw new AppError('INVALID_TRANSITION', `Cannot ${action} an appointment that is ${current.status}`);
    }

    await audit(tx, {
      clinicId: updated.rows[0]!.clinic_id,
      actor: by.actor === 'clinic' ? { kind: 'staff', staffId: by.staffId } : { kind: 'patient' },
      action: `appointment.${action}`,
      appointmentId,
    });

    // Once the patient is at the desk (or definitely not coming), unsent confirmations and
    // reminders have nothing left to say.
    if (t.to === 'checked_in' || t.to === 'no_show') {
      await tx.query(
        `UPDATE messages SET status = 'skipped'
          WHERE appointment_id = $1 AND status IN ('pending', 'sending') AND kind <> 'cancellation'`,
        [appointmentId],
      );
    }

    if (t.to === 'cancelled') {
      await releaseSeat(tx, appointmentId, updated.rows[0]!.slot_id);
      // The patient cancelled themselves and saw it on screen. If the clinic cancelled, tell them.
      if (actor === 'clinic') await scheduleCancellationNotice(tx, appointmentId);
    }
    return { appointment: (await getStaffAppointment(tx, appointmentId))!, changed: true };
  });

  if (result.changed) deps.background.run(() => publishChange(deps, result.appointment, action));
  return result;
}

async function publishChange(deps: Deps, appointment: StaffAppointment, action: Action): Promise<void> {
  await publishAppointment(deps, appointment);
  if (action === 'cancel') await publishSlot(deps, appointment.slotId, appointment.clinicId);
}

/**
 * Gives the seat back and stops any messages that have not gone out yet, including one a worker
 * is sending right now (its retry path will not resurrect a skipped row).
 */
async function releaseSeat(tx: PoolClient, appointmentId: string, slotId: string): Promise<void> {
  await tx.query(`UPDATE slots SET booked_count = booked_count - 1 WHERE id = $1`, [slotId]);
  await tx.query(
    `UPDATE messages SET status = 'skipped'
      WHERE appointment_id = $1 AND status IN ('pending', 'sending')`,
    [appointmentId],
  );
}

async function scheduleCancellationNotice(tx: PoolClient, appointmentId: string): Promise<void> {
  await tx.query(
    `INSERT INTO messages (appointment_id, kind, channel, send_at)
     VALUES ($1, 'cancellation', 'whatsapp', now())
     ON CONFLICT (appointment_id, kind) DO NOTHING`,
    [appointmentId],
  );
}
