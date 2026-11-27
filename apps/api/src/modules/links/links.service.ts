import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { hashToken, isWellFormedToken } from '../../lib/tokens.js';
import { RUNNING_LATE_TODAY, type AppointmentStatus } from '../appointments/appointment.repo.js';
import { canTransition, transition } from '../appointments/appointment.service.js';

/**
 * What a patient sees through their link. This is deliberately the minimum: clinic, doctor,
 * time, status and what they can do. No name, no phone number, no visit reason. The clinic and
 * doctor ids are there so "book another time" can open the same doctor; they identify no one.
 */
export interface PatientView {
  status: AppointmentStatus;
  startsAt: string;
  endsAt: string;
  timezone: string;
  clinic: { id: string; name: string; address: string };
  doctor: { id: string; name: string; specialty: string; runningLateMinutes: number };
  canCancel: boolean;
}

async function resolve(deps: Deps, token: string): Promise<string> {
  if (!isWellFormedToken(token)) throw new AppError('LINK_INVALID', 'This link is not valid');
  const { rows } = await deps.db.query<{ appointment_id: string; expires_at: Date; revoked_at: Date | null }>(
    `SELECT appointment_id, expires_at, revoked_at FROM appointment_links WHERE token_hash = $1`,
    [hashToken(token)],
  );
  const link = rows[0];
  if (!link || link.revoked_at) throw new AppError('LINK_INVALID', 'This link is not valid');
  if (link.expires_at <= new Date()) throw new AppError('LINK_EXPIRED', 'This link has expired');
  return link.appointment_id;
}

export async function viewByToken(deps: Deps, token: string): Promise<PatientView> {
  const appointmentId = await resolve(deps, token);
  return loadPatientView(deps, appointmentId);
}

/** The booking itself is the confirmation, so the only thing a patient does from the link is cancel. */
export async function cancelByToken(deps: Deps, token: string): Promise<PatientView> {
  const appointmentId = await resolve(deps, token);
  await transition(deps, appointmentId, 'cancel', { actor: 'patient' });
  return loadPatientView(deps, appointmentId);
}

async function loadPatientView(deps: Deps, appointmentId: string): Promise<PatientView> {
  const { rows } = await deps.db.query(
    `SELECT a.status, s.starts_at, s.ends_at, a.clinic_id, a.doctor_id,
            c.name AS clinic_name, c.address AS clinic_address, c.timezone,
            d.name AS doctor_name, d.specialty, ${RUNNING_LATE_TODAY} AS running_late_minutes,
            (s.starts_at AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date AS is_today
       FROM appointments a
       JOIN slots s   ON s.id = a.slot_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN clinics c ON c.id = a.clinic_id
      WHERE a.id = $1`,
    [appointmentId],
  );
  const r = rows[0];
  if (!r) throw new AppError('LINK_INVALID', 'This link is not valid');
  const upcoming = r.starts_at > new Date();
  return {
    status: r.status,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    timezone: r.timezone,
    clinic: { id: r.clinic_id, name: r.clinic_name, address: r.clinic_address },
    doctor: { id: r.doctor_id, name: r.doctor_name, specialty: r.specialty, runningLateMinutes: r.is_today ? r.running_late_minutes : 0 },
    canCancel: upcoming && canTransition(r.status, 'cancel', 'patient'),
  };
}
