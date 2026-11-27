import type { Queryable } from '../../db/pool.js';

/**
 * A doctor's delay counts only on the clinic-local day it was set.
 * Needs doctors aliased as d and clinics as c.
 */
export const RUNNING_LATE_TODAY = `CASE
  WHEN d.running_late_set_at IS NOT NULL
   AND (d.running_late_set_at AT TIME ZONE c.timezone)::date = (now() AT TIME ZONE c.timezone)::date
  THEN d.running_late_minutes ELSE 0 END`;

export type AppointmentStatus =
  | 'booked'
  | 'confirmed'
  | 'checked_in'
  | 'in_consultation'
  | 'completed'
  | 'no_show'
  | 'cancelled';

/** What clinic staff see. Includes contact details and the visit reason. */
export interface StaffAppointment {
  id: string;
  slotId: string;
  doctorId: string;
  clinicId: string;
  status: AppointmentStatus;
  source: 'online' | 'phone';
  patientName: string;
  patientPhone: string;
  visitReason: string | null;
  startsAt: string;
  endsAt: string;
  cancelledBy: 'patient' | 'clinic' | null;
  createdAt: string;
  confirmedAt: string | null;
  checkedInAt: string | null;
  calledInAt: string | null;
}

const STAFF_SELECT = `
  SELECT a.id, a.slot_id, a.doctor_id, a.clinic_id, a.status, a.source, a.visit_reason,
         a.cancelled_by, a.created_at, a.confirmed_at, a.checked_in_at, a.called_in_at,
         p.name AS patient_name, p.phone AS patient_phone,
         s.starts_at, s.ends_at
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id
    JOIN slots s ON s.id = a.slot_id`;

interface StaffRow {
  id: string;
  slot_id: string;
  doctor_id: string;
  clinic_id: string;
  status: AppointmentStatus;
  source: 'online' | 'phone';
  visit_reason: string | null;
  cancelled_by: 'patient' | 'clinic' | null;
  created_at: Date;
  confirmed_at: Date | null;
  checked_in_at: Date | null;
  called_in_at: Date | null;
  patient_name: string;
  patient_phone: string;
  starts_at: Date;
  ends_at: Date;
}

function toStaff(r: StaffRow): StaffAppointment {
  return {
    id: r.id,
    slotId: r.slot_id,
    doctorId: r.doctor_id,
    clinicId: r.clinic_id,
    status: r.status,
    source: r.source,
    patientName: r.patient_name,
    patientPhone: r.patient_phone,
    visitReason: r.visit_reason,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    cancelledBy: r.cancelled_by,
    createdAt: r.created_at.toISOString(),
    confirmedAt: r.confirmed_at?.toISOString() ?? null,
    checkedInAt: r.checked_in_at?.toISOString() ?? null,
    calledInAt: r.called_in_at?.toISOString() ?? null,
  };
}

export async function getStaffAppointment(q: Queryable, id: string): Promise<StaffAppointment | null> {
  const { rows } = await q.query<StaffRow>(`${STAFF_SELECT} WHERE a.id = $1`, [id]);
  return rows[0] ? toStaff(rows[0]) : null;
}

export async function listStaffAppointmentsForDay(
  q: Queryable,
  clinicId: string,
  from: Date,
  to: Date,
): Promise<StaffAppointment[]> {
  const { rows } = await q.query<StaffRow>(
    `${STAFF_SELECT}
      WHERE a.clinic_id = $1 AND s.starts_at >= $2 AND s.starts_at < $3
      ORDER BY s.starts_at, a.created_at`,
    [clinicId, from, to],
  );
  return rows.map(toStaff);
}

export interface SlotRow {
  id: string;
  doctorId: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
  bookedCount: number;
  closed: boolean;
}

export async function getSlot(q: Queryable, id: string): Promise<SlotRow | null> {
  const { rows } = await q.query(
    `SELECT id, doctor_id, starts_at, ends_at, capacity, booked_count, closed_at FROM slots WHERE id = $1`,
    [id],
  );
  const r = rows[0];
  return r
    ? {
        id: r.id,
        doctorId: r.doctor_id,
        startsAt: r.starts_at.toISOString(),
        endsAt: r.ends_at.toISOString(),
        capacity: r.capacity,
        bookedCount: r.booked_count,
        closed: r.closed_at !== null,
      }
    : null;
}
