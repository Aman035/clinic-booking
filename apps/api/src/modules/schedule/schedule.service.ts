import type { PoolClient } from 'pg';
import type { Deps } from '../../deps.js';
import type { Db, Queryable } from '../../db/pool.js';
import { withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { localDate, zonedTime } from '../../lib/time.js';
import type { StaffAppointment } from '../appointments/appointment.repo.js';
import { listStaffAppointmentsForDay } from '../appointments/appointment.repo.js';
import { audit } from '../audit/audit.js';
import { expandSchedule, addDays, type LeaveRange, type ScheduleRule } from './expand.js';

/** How far ahead patients can book. */
export const BOOKING_HORIZON_DAYS = 14;

interface DoctorContext {
  doctorId: string;
  clinicId: string;
  timezone: string;
}

async function loadRules(q: Queryable, doctorId: string): Promise<ScheduleRule[]> {
  const { rows } = await q.query(
    `SELECT weekday, to_char(start_time, 'HH24:MI') AS "startTime", to_char(end_time, 'HH24:MI') AS "endTime",
            slot_minutes AS "slotMinutes", capacity
       FROM doctor_schedules WHERE doctor_id = $1 ORDER BY weekday, start_time`,
    [doctorId],
  );
  return rows;
}

async function loadLeave(q: Queryable, doctorId: string, from: string): Promise<LeaveRange[]> {
  const { rows } = await q.query(
    `SELECT to_char(starts_on, 'YYYY-MM-DD') AS "startsOn", to_char(ends_on, 'YYYY-MM-DD') AS "endsOn"
       FROM doctor_leave WHERE doctor_id = $1 AND ends_on >= $2::date`,
    [doctorId, from],
  );
  return rows;
}

/**
 * Brings one doctor's future slots in line with their schedule and leave:
 * - creates missing slots inside the booking horizon
 * - closes empty future slots that the schedule no longer produces
 * - reopens slots that were closed by an earlier schedule but are in the schedule again
 * Slots that already have patients are never closed here; leave handles those explicitly.
 */
async function syncDoctor(tx: PoolClient, d: DoctorContext): Promise<void> {
  // Same lock replaceSchedule takes: a sync never works from rules that are being replaced.
  await tx.query('SELECT 1 FROM doctors WHERE id = $1 FOR UPDATE', [d.doctorId]);
  const today = localDate(new Date(), d.timezone);
  const planned = expandSchedule(
    await loadRules(tx, d.doctorId),
    await loadLeave(tx, d.doctorId, today),
    today,
    BOOKING_HORIZON_DAYS,
    d.timezone,
  ).filter((s) => s.startsAt.getTime() > Date.now());

  const starts = planned.map((s) => s.startsAt);
  await tx.query(
    `INSERT INTO slots (doctor_id, starts_at, ends_at, capacity)
     SELECT $1, * FROM unnest($2::timestamptz[], $3::timestamptz[], $4::smallint[])
     ON CONFLICT (doctor_id, starts_at) DO NOTHING`,
    [d.doctorId, starts, planned.map((s) => s.endsAt), planned.map((s) => s.capacity)],
  );
  // Existing slots follow the hours too: an empty slot takes the new length and seats; a slot with
  // patients only takes new seats, and never fewer than are booked. Hand-set seats are left alone.
  await tx.query(
    `UPDATE slots s SET ends_at = CASE WHEN s.booked_count = 0 THEN p.ends_at ELSE s.ends_at END,
                        capacity = p.capacity
       FROM unnest($2::timestamptz[], $3::timestamptz[], $4::smallint[]) AS p(starts_at, ends_at, capacity)
      WHERE s.doctor_id = $1 AND s.starts_at = p.starts_at AND s.starts_at > now()
        AND NOT s.capacity_overridden AND p.capacity >= s.booked_count
        AND (s.capacity <> p.capacity OR (s.booked_count = 0 AND s.ends_at <> p.ends_at))`,
    [d.doctorId, starts, planned.map((s) => s.endsAt), planned.map((s) => s.capacity)],
  );
  await tx.query(
    `UPDATE slots SET closed_at = NULL, closed_reason = NULL
      WHERE doctor_id = $1 AND closed_reason = 'schedule' AND starts_at = ANY($2::timestamptz[])`,
    [d.doctorId, starts],
  );
  await tx.query(
    `UPDATE slots SET closed_at = now(), closed_reason = 'schedule'
      WHERE doctor_id = $1 AND starts_at > now() AND closed_at IS NULL AND booked_count = 0
        AND NOT (starts_at = ANY($2::timestamptz[]))
        AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.slot_id = slots.id AND a.status <> 'cancelled')`,
    [d.doctorId, starts],
  );
}

/**
 * Tops up slots for every doctor. Runs on start and hourly. The advisory lock means only one API
 * instance does the work at a time; the others skip that round.
 */
export async function generateAllSlots(db: Db): Promise<boolean> {
  // Session-level advisory lock on one connection; each doctor then syncs in its own short
  // transaction, so one slow doctor never holds locks for the whole clinic network.
  const lockClient = await db.connect();
  try {
    const { rows: lock } = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(727002) AS ok');
    if (!lock[0]!.ok) return false;
    try {
      const { rows } = await db.query<{ doctor_id: string; clinic_id: string; timezone: string }>(
        `SELECT d.id AS doctor_id, d.clinic_id, c.timezone FROM doctors d JOIN clinics c ON c.id = d.clinic_id`,
      );
      for (const r of rows) {
        await withTx(db, (tx) => syncDoctor(tx, { doctorId: r.doctor_id, clinicId: r.clinic_id, timezone: r.timezone }));
      }
      return true;
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock(727002)');
    }
  } finally {
    lockClient.release();
  }
}

export function startSlotGenerator(deps: Deps, intervalMs = 60 * 60 * 1000): () => void {
  const run = () =>
    generateAllSlots(deps.db).catch((err) => deps.log.error({ err }, 'slot generation failed'));
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

async function doctorInClinic(q: Queryable, doctorId: string, clinicId: string): Promise<DoctorContext> {
  const { rows } = await q.query<{ timezone: string }>(
    `SELECT c.timezone FROM doctors d JOIN clinics c ON c.id = d.clinic_id WHERE d.id = $1 AND d.clinic_id = $2`,
    [doctorId, clinicId],
  );
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Doctor not found');
  return { doctorId, clinicId, timezone: rows[0].timezone };
}

export interface Staff {
  staffId: string;
  clinicId: string;
}

export async function getSchedule(deps: Deps, staff: Staff, doctorId: string) {
  const d = await doctorInClinic(deps.db, doctorId, staff.clinicId);
  const today = localDate(new Date(), d.timezone);
  return { rules: await loadRules(deps.db, doctorId), leave: await loadLeave(deps.db, doctorId, today) };
}

/** Two blocks on the same weekday that overlap would produce overlapping slots. */
export function findOverlap(rules: ScheduleRule[]): string | null {
  const sorted = [...rules].sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime));
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (prev.weekday === cur.weekday && cur.startTime < prev.endTime) {
      return `Hours overlap on day ${cur.weekday}: ${prev.startTime}-${prev.endTime} and ${cur.startTime}-${cur.endTime}`;
    }
  }
  return null;
}

/** Replaces a doctor's weekly rules and re-syncs their future slots. */
export async function replaceSchedule(deps: Deps, staff: Staff, doctorId: string, rules: ScheduleRule[]) {
  const overlap = findOverlap(rules);
  if (overlap) throw new AppError('VALIDATION_FAILED', overlap);
  await withTx(deps.db, async (tx) => {
    const d = await doctorInClinic(tx, doctorId, staff.clinicId);
    // Serialise schedule edits (and the generator) for one doctor.
    await tx.query('SELECT 1 FROM doctors WHERE id = $1 FOR UPDATE', [doctorId]);
    await tx.query('DELETE FROM doctor_schedules WHERE doctor_id = $1', [doctorId]);
    for (const r of rules) {
      await tx.query(
        `INSERT INTO doctor_schedules (doctor_id, weekday, start_time, end_time, slot_minutes, capacity)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [doctorId, r.weekday, r.startTime, r.endTime, r.slotMinutes, r.capacity],
      );
    }
    await syncDoctor(tx, d);
    await audit(tx, {
      clinicId: staff.clinicId,
      actor: { kind: 'staff', staffId: staff.staffId },
      action: 'doctor.schedule',
      detail: { doctorId, rules: rules.length },
    });
  });
  return getSchedule(deps, staff, doctorId);
}

/**
 * Records leave and closes every slot in it, so nobody new can book. Appointments already in
 * those slots are returned so the receptionist can call or cancel them; nothing is cancelled
 * automatically, because the clinic may find cover.
 */
export async function addLeave(
  deps: Deps,
  staff: Staff,
  doctorId: string,
  startsOn: string,
  endsOn: string,
): Promise<{ affected: StaffAppointment[] }> {
  if (endsOn < startsOn) throw new AppError('VALIDATION_FAILED', 'Leave ends before it starts');
  const affected = await withTx(deps.db, async (tx) => {
    const d = await doctorInClinic(tx, doctorId, staff.clinicId);
    await tx.query(
      `INSERT INTO doctor_leave (doctor_id, starts_on, ends_on, created_by) VALUES ($1, $2, $3, $4)`,
      [doctorId, startsOn, endsOn, staff.staffId],
    );
    const range = {
      from: zonedTime(startsOn, '00:00', d.timezone),
      to: zonedTime(addDays(endsOn, 1), '00:00', d.timezone),
    };
    await tx.query(
      `UPDATE slots SET closed_at = now(), closed_reason = 'leave'
        WHERE doctor_id = $1 AND starts_at >= $2 AND starts_at < $3 AND starts_at > now()`,
      [doctorId, range.from, range.to],
    );
    await audit(tx, {
      clinicId: staff.clinicId,
      actor: { kind: 'staff', staffId: staff.staffId },
      action: 'doctor.leave',
      detail: { doctorId, startsOn, endsOn },
    });
    const all = await listStaffAppointmentsForDay(tx, staff.clinicId, range.from, range.to);
    return all.filter((a) => a.doctorId === doctorId && (a.status === 'booked' || a.status === 'confirmed'));
  });
  return { affected };
}
