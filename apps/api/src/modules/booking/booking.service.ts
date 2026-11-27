import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Deps } from '../../deps.js';
import { isUniqueViolation, withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { deriveLinkToken, hashToken } from '../../lib/tokens.js';
import { getSlot, getStaffAppointment, type StaffAppointment } from '../appointments/appointment.repo.js';
import { planMessages } from '../messaging/plan.js';
import { audit } from '../audit/audit.js';
import { publishAppointment, publishSlot } from '../appointments/appointment.events.js';

export interface BookingInput {
  slotId: string;
  patientName: string;
  patientPhone: string; // already normalised to E.164
  visitReason?: string | null;
  source: 'online' | 'phone';
  idempotencyKey?: string | null;
  /** Set for phone bookings: the receptionist making it, limited to their own clinic. */
  staff?: { staffId: string; clinicId: string };
}

export interface BookingResult {
  appointment: StaffAppointment;
  /** Raw link token. Only ever returned to whoever made the booking, never stored. */
  linkToken: string;
  /** true when this was a retry of a request that had already succeeded. */
  replayed: boolean;
}

/**
 * A patient booking online can hold at most this many upcoming appointments. Stops one person (or
 * a script) from hoarding a doctor's morning. Receptionists booking by phone are not limited.
 */
export const MAX_UPCOMING_ONLINE_BOOKINGS = 3;

/** Links stay valid until a day after the appointment, then stop working. */
const LINK_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Books one seat in a slot.
 *
 * The guarantee against double booking lives in one statement:
 *
 *   UPDATE slots SET booked_count = booked_count + 1
 *    WHERE id = $1 AND booked_count < capacity AND starts_at > now()
 *
 * Postgres takes a row lock for the update. Concurrent requests for the same slot queue on that
 * lock; each one re-checks the WHERE clause against the committed row once it gets the lock, so
 * once the seat is gone every later request updates zero rows and is rejected. The CHECK
 * constraint on slots (booked_count <= capacity) backs this up at the schema level.
 *
 * Work before the lock (patient upsert) is kept out of the critical section so the lock is held
 * only for a few small inserts.
 */
export async function bookSlot(deps: Deps, input: BookingInput): Promise<BookingResult> {
  if (input.idempotencyKey) {
    const replay = await findReplay(deps, input);
    if (replay) return replay;
  }

  try {
    const result = await withTx(deps.db, (tx) => bookInTx(deps, tx, input));
    // Fan-out is not on the response path: a slow Redis must not slow down bookings.
    deps.background.run(() => afterCommit(deps, result.appointment));
    return result;
  } catch (err) {
    // A concurrent request with the same idempotency key may have won the race. Either it
    // committed first (unique violation here) or it took the last seat (SLOT_FULL here).
    // In both cases the correct answer to the client is the original booking.
    const raced =
      isUniqueViolation(err, 'appointments_idempotency_key_key') ||
      (err instanceof AppError && (err.code === 'SLOT_FULL' || err.code === 'BOOKING_LIMIT'));
    if (input.idempotencyKey && raced) {
      const replay = await findReplay(deps, input);
      if (replay) return replay;
    }
    if (isUniqueViolation(err, 'appointments_one_live_per_patient_slot')) {
      throw new AppError('ALREADY_BOOKED', 'This patient already has this slot');
    }
    throw err;
  }
}

async function bookInTx(deps: Deps, tx: PoolClient, input: BookingInput): Promise<BookingResult> {
  const patientId = await upsertPatient(tx, input.patientName, input.patientPhone);
  if (input.source === 'online') await enforcePatientLimit(tx, patientId);

  const seat = await tx.query<{ doctor_id: string; clinic_id: string; starts_at: Date; ends_at: Date }>(
    `UPDATE slots s
        SET booked_count = s.booked_count + 1
       FROM doctors d
      WHERE s.id = $1
        AND d.id = s.doctor_id
        AND s.booked_count < s.capacity
        AND s.starts_at > now()
        AND s.closed_at IS NULL
        AND ($2::uuid IS NULL OR d.clinic_id = $2)
  RETURNING s.doctor_id, d.clinic_id, s.starts_at, s.ends_at`,
    [input.slotId, input.staff?.clinicId ?? null],
  );

  if (seat.rowCount === 0) throw await explainNoSeat(tx, input.slotId, input.staff?.clinicId);
  const slot = seat.rows[0]!;

  const appt = await tx.query<{ id: string }>(
    `INSERT INTO appointments
       (slot_id, doctor_id, clinic_id, patient_id, source, visit_reason, idempotency_key, request_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      input.slotId,
      slot.doctor_id,
      slot.clinic_id,
      patientId,
      input.source,
      input.visitReason ?? null,
      input.idempotencyKey ?? null,
      input.idempotencyKey ? requestHash(input) : null,
    ],
  );
  const appointmentId = appt.rows[0]!.id;

  // Booked with this doctor that day, by any route: no longer waiting for them.
  await tx.query(
    `UPDATE waitlist_entries e SET status = 'booked'
       FROM clinics c
      WHERE e.patient_id = $1 AND e.doctor_id = $2 AND e.status = 'waiting'
        AND c.id = e.clinic_id AND e.day = ($3::timestamptz AT TIME ZONE c.timezone)::date`,
    [patientId, slot.doctor_id, slot.starts_at],
  );
  const linkToken = await createLink(deps, tx, appointmentId, slot.ends_at);
  await audit(tx, {
    clinicId: slot.clinic_id,
    actor: input.staff ? { kind: 'staff', staffId: input.staff.staffId } : { kind: 'patient' },
    action: 'appointment.booked',
    appointmentId,
    detail: { source: input.source },
  });
  await scheduleMessages(tx, appointmentId, slot.starts_at);

  const appointment = (await getStaffAppointment(tx, appointmentId))!;
  return { appointment, linkToken, replayed: false };
}

async function upsertPatient(tx: PoolClient, name: string, phone: string): Promise<string> {
  // The phone number identifies the patient. An existing record keeps its name, so a booking
  // cannot rename someone else's record by typing their number.
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO patients (phone, name) VALUES ($1, $2)
     ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone
     RETURNING id`,
    [phone, name],
  );
  return rows[0]!.id;
}

/**
 * The upsert above holds the patient's row lock until commit, so two concurrent bookings by the
 * same phone are counted one after the other and cannot both slip under the limit.
 */
async function enforcePatientLimit(tx: PoolClient, patientId: string): Promise<void> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM appointments a JOIN slots s ON s.id = a.slot_id
      WHERE a.patient_id = $1 AND a.status IN ('booked', 'confirmed') AND s.starts_at > now()`,
    [patientId],
  );
  if (rows[0]!.n >= MAX_UPCOMING_ONLINE_BOOKINGS) {
    throw new AppError(
      'BOOKING_LIMIT',
      `You already have ${MAX_UPCOMING_ONLINE_BOOKINGS} upcoming appointments. Cancel one to book another.`,
    );
  }
}

async function explainNoSeat(tx: PoolClient, slotId: string, clinicScope?: string): Promise<AppError> {
  const slot = await getSlot(tx, slotId);
  if (!slot) return new AppError('NOT_FOUND', 'Slot not found');
  if (clinicScope) {
    const { rows } = await tx.query('SELECT clinic_id FROM doctors WHERE id = $1', [slot.doctorId]);
    if (rows[0]?.clinic_id !== clinicScope) return new AppError('NOT_FOUND', 'Slot not found');
  }
  if (new Date(slot.startsAt) <= new Date()) return new AppError('SLOT_IN_PAST', 'Slot has already started');
  if (slot.closed) return new AppError('SLOT_CLOSED', 'The doctor is not available at this time');
  return new AppError('SLOT_FULL', 'Slot is no longer available');
}

async function createLink(deps: Deps, tx: PoolClient, appointmentId: string, endsAt: Date): Promise<string> {
  const linkId = randomUUID();
  const token = deriveLinkToken(deps.config.LINK_SECRET, linkId);
  await tx.query(
    `INSERT INTO appointment_links (id, appointment_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [linkId, appointmentId, hashToken(token), new Date(endsAt.getTime() + LINK_GRACE_MS)],
  );
  return token;
}

async function scheduleMessages(tx: PoolClient, appointmentId: string, startsAt: Date): Promise<void> {
  // Use the database clock, not Node's: the worker compares send_at with Postgres now().
  const { rows } = await tx.query<{ now: Date }>('SELECT now() AS now');
  for (const m of planMessages(startsAt, rows[0]!.now)) {
    await tx.query(
      `INSERT INTO messages (appointment_id, kind, channel, send_at) VALUES ($1, $2, 'whatsapp', $3)`,
      [appointmentId, m.kind, m.sendAt],
    );
  }
}

async function findReplay(deps: Deps, input: BookingInput): Promise<BookingResult | null> {
  const { rows } = await deps.db.query<{ id: string; slot_id: string; link_id: string; request_hash: Buffer | null }>(
    `SELECT a.id, a.slot_id, a.request_hash, l.id AS link_id
       FROM appointments a JOIN appointment_links l ON l.appointment_id = a.id
      WHERE a.idempotency_key = $1`,
    [input.idempotencyKey],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.slot_id !== input.slotId || (row.request_hash && !row.request_hash.equals(requestHash(input)))) {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used for a different booking');
  }
  const appointment = (await getStaffAppointment(deps.db, row.id))!;
  return { appointment, linkToken: deriveLinkToken(deps.config.LINK_SECRET, row.link_id), replayed: true };
}

/** What makes two requests "the same booking": slot and patient phone. */
function requestHash(input: BookingInput): Buffer {
  return createHash('sha256').update(`${input.slotId}|${input.patientPhone}`).digest();
}

async function afterCommit(deps: Deps, appointment: StaffAppointment): Promise<void> {
  await publishAppointment(deps, appointment);
  await publishSlot(deps, appointment.slotId, appointment.clinicId);
}
