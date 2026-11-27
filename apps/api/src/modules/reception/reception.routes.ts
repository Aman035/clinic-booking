import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { RUNNING_LATE_TODAY } from '../appointments/appointment.repo.js';
import { AppError } from '../../lib/errors.js';
import { dayRange } from '../../lib/time.js';
import { IdempotencyKey, IndianMobile, IsoDate, PatientName, Uuid } from '../../lib/validation.js';
import { listStaffAppointmentsForDay } from '../appointments/appointment.repo.js';
import { transition } from '../appointments/appointment.service.js';
import { bookSlot } from '../booking/booking.service.js';
import { manageUrl } from '../booking/booking.routes.js';
import type { StreamHub } from './stream-hub.js';

/**
 * The receptionist screen. Staff authentication is out of scope for this build (see README);
 * in production these routes sit behind clinic staff login and are scoped to the staff member's
 * clinic.
 */
export function receptionRoutes(app: FastifyInstance, deps: Deps, hub: StreamHub): void {
  /** Everything the screen needs for one day, in one request. */
  app.get('/reception/clinics/:clinicId/board', async (req) => {
    const { clinicId } = z.object({ clinicId: Uuid }).parse(req.params);
    const { date } = z.object({ date: IsoDate }).parse(req.query);

    const clinic = await deps.db.query(
      `SELECT id, slug, name, address, timezone FROM clinics WHERE id = $1`,
      [clinicId],
    );
    if (!clinic.rows[0]) throw new AppError('NOT_FOUND', 'Clinic not found');
    const { from, to } = dayRange(date, clinic.rows[0].timezone);

    const [doctors, slots, appointments] = await Promise.all([
      deps.db.query(
        `SELECT d.id, d.name, d.specialty, ${RUNNING_LATE_TODAY} AS "runningLateMinutes"
           FROM doctors d JOIN clinics c ON c.id = d.clinic_id
          WHERE d.clinic_id = $1 ORDER BY d.name`,
        [clinicId],
      ),
      deps.db.query(
        `SELECT s.id, s.doctor_id AS "doctorId", s.starts_at AS "startsAt", s.ends_at AS "endsAt",
                s.capacity, s.booked_count AS "bookedCount"
           FROM slots s JOIN doctors d ON d.id = s.doctor_id
          WHERE d.clinic_id = $1 AND s.starts_at >= $2 AND s.starts_at < $3
          ORDER BY s.starts_at`,
        [clinicId, from, to],
      ),
      listStaffAppointmentsForDay(deps.db, clinicId, from, to),
    ]);

    return {
      clinic: clinic.rows[0],
      date,
      doctors: doctors.rows,
      slots: slots.rows,
      appointments,
    };
  });

  /** Live updates. The screen loads the board, then applies these events on top. */
  app.get('/reception/clinics/:clinicId/stream', (req, reply) => {
    const { clinicId } = z.object({ clinicId: Uuid }).parse(req.params);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(req.headers.origin, deps.config.CORS_ORIGINS),
    });
    res.write('retry: 3000\n\n');
    const remove = hub.add(clinicId, res);
    req.raw.on('close', remove);
  });

  /** Phone booking: the receptionist books on the patient's behalf; the patient gets the same link. */
  app.post('/reception/bookings', async (req, reply) => {
    const body = z
      .object({
        slotId: Uuid,
        name: PatientName,
        phone: IndianMobile,
        reason: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    const idempotencyKey = IdempotencyKey.optional().parse(req.headers['idempotency-key']);

    const result = await bookSlot(deps, {
      slotId: body.slotId,
      patientName: body.name,
      patientPhone: body.phone,
      visitReason: body.reason ?? null,
      source: 'phone',
      idempotencyKey,
    });
    reply.code(result.replayed ? 200 : 201);
    return {
      appointment: result.appointment,
      // Returned so the demo can show the link that the (mocked) WhatsApp/SMS would carry.
      manageUrl: manageUrl(deps, result.linkToken),
    };
  });

  app.post('/reception/appointments/:id/:action', async (req) => {
    const { id, action } = z
      .object({ id: Uuid, action: z.enum(['confirm', 'cancel', 'check_in', 'complete', 'no_show']) })
      .parse(req.params);
    const { appointment } = await transition(deps, id, action, 'clinic');
    return appointment;
  });

  /** The doctor's choice to overbook a slot. Cannot go below the seats already taken. */
  app.put('/reception/slots/:id/capacity', async (req) => {
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { capacity } = z.object({ capacity: z.number().int().min(1).max(10) }).parse(req.body);
    const { rows } = await deps.db.query(
      `UPDATE slots s SET capacity = $2
         FROM doctors d
        WHERE s.id = $1 AND d.id = s.doctor_id AND s.booked_count <= $2
    RETURNING s.id, s.doctor_id AS "doctorId", s.starts_at AS "startsAt", s.ends_at AS "endsAt",
              s.capacity, s.booked_count AS "bookedCount", d.clinic_id AS "clinicId"`,
      [id, capacity],
    );
    const slot = rows[0];
    if (!slot) {
      const exists = await deps.db.query('SELECT 1 FROM slots WHERE id = $1', [id]);
      if (!exists.rowCount) throw new AppError('NOT_FOUND', 'Slot not found');
      throw new AppError('INVALID_TRANSITION', 'Capacity cannot be lower than seats already booked');
    }
    await deps.bus
      .publish({ type: 'slot.updated', clinicId: slot.clinicId, slot })
      .catch((err) => deps.log.warn({ err }, 'failed to publish slot update'));
    return slot;
  });

  app.put('/reception/doctors/:id/running-late', async (req) => {
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { minutes } = z.object({ minutes: z.number().int().min(0).max(240) }).parse(req.body);
    const { rows } = await deps.db.query(
      `UPDATE doctors SET running_late_minutes = $2, running_late_set_at = now() WHERE id = $1
       RETURNING id, clinic_id AS "clinicId", name, specialty, running_late_minutes AS "runningLateMinutes"`,
      [id, minutes],
    );
    const doctor = rows[0];
    if (!doctor) throw new AppError('NOT_FOUND', 'Doctor not found');
    await deps.bus
      .publish({ type: 'doctor.updated', clinicId: doctor.clinicId, doctor })
      .catch((err) => deps.log.warn({ err }, 'failed to publish doctor update'));
    return doctor;
  });
}

/** reply.hijack() bypasses Fastify's CORS plugin, so the stream sets the headers itself. */
function corsHeaders(origin: string | undefined, allowed: string): Record<string, string> {
  const list = allowed.split(',').map((s) => s.trim());
  if (origin && (list.includes('*') || list.includes(origin))) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return {};
}
