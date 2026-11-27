import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { dayRange } from '../../lib/time.js';
import { IdempotencyKey, IndianMobile, IsoDate, PatientName, Uuid } from '../../lib/validation.js';
import { listStaffAppointmentsForDay, RUNNING_LATE_TODAY } from '../appointments/appointment.repo.js';
import { transition } from '../appointments/appointment.service.js';
import { audit } from '../audit/audit.js';
import {
  activeSessions,
  authenticate,
  issueStreamTicket,
  sessionKeyOf,
  verifyStreamTicket,
  type StaffPrincipal,
} from '../auth/auth.service.js';
import { bearerToken } from '../auth/bearer.js';
import { manageUrl } from '../booking/booking.routes.js';
import { bookSlot } from '../booking/booking.service.js';
import { addLeave, getSchedule, replaceSchedule } from '../schedule/schedule.service.js';
import { offerFreedSeat } from '../waitlist/waitlist.service.js';
import { dayStats } from './stats.js';
import type { StreamHub } from './stream-hub.js';

declare module 'fastify' {
  interface FastifyRequest {
    staff?: StaffPrincipal;
  }
}

function staffOf(req: FastifyRequest): StaffPrincipal {
  if (!req.staff) throw new AppError('UNAUTHORIZED', 'Please sign in');
  return req.staff;
}

/**
 * The receptionist screen. Every route needs a staff session, and every query is scoped to the
 * staff member's own clinic: the clinic comes from the session, never from the request.
 */
export function receptionRoutes(app: FastifyInstance, deps: Deps, hub: StreamHub): void {
  app.addHook('preHandler', async (req) => {
    if (req.routeOptions.config && (req.routeOptions.config as { public?: boolean }).public) return;
    req.staff = await authenticate(deps, bearerToken(req.headers.authorization));
  });

  /** Everything the screen needs for one day, in one request. */
  app.get('/reception/board', async (req) => {
    const { clinicId } = staffOf(req);
    const { date } = z.object({ date: IsoDate }).parse(req.query);

    const clinic = await deps.db.query(
      `SELECT id, slug, name, address, timezone FROM clinics WHERE id = $1`,
      [clinicId],
    );
    const { from, to } = dayRange(date, clinic.rows[0].timezone);

    const [doctors, slots, appointments] = await Promise.all([
      deps.db.query(
        `SELECT d.id, d.name, d.specialty, ${RUNNING_LATE_TODAY} AS "runningLateMinutes",
                (SELECT count(*)::int FROM waitlist_entries w
                  WHERE w.doctor_id = d.id AND w.day = $2::date AND w.status = 'waiting') AS waiting
           FROM doctors d JOIN clinics c ON c.id = d.clinic_id
          WHERE d.clinic_id = $1 ORDER BY d.name`,
        [clinicId, date],
      ),
      deps.db.query(
        `SELECT s.id, s.doctor_id AS "doctorId", s.starts_at AS "startsAt", s.ends_at AS "endsAt",
                s.capacity, s.booked_count AS "bookedCount", s.closed_at IS NOT NULL AS closed
           FROM slots s JOIN doctors d ON d.id = s.doctor_id
          WHERE d.clinic_id = $1 AND s.starts_at >= $2 AND s.starts_at < $3
          ORDER BY s.starts_at`,
        [clinicId, from, to],
      ),
      listStaffAppointmentsForDay(deps.db, clinicId, from, to),
    ]);

    const stats = await dayStats(deps.db, clinicId, from, to);
    return { clinic: clinic.rows[0], date, doctors: doctors.rows, slots: slots.rows, appointments, stats };
  });

  /** Swaps the session for a short-lived ticket the browser can put in the SSE URL. */
  app.post('/reception/stream-ticket', async (req) => {
    const { clinicId } = staffOf(req);
    const key = sessionKeyOf(bearerToken(req.headers.authorization));
    return { ticket: issueStreamTicket(deps.config.LINK_SECRET, clinicId, key), clinicId };
  });

  /** Live updates. The screen loads the board, then applies these events on top. */
  app.get('/reception/stream', { config: { public: true } }, async (req, reply) => {
    const { clinic, ticket } = z.object({ clinic: Uuid, ticket: z.string().max(300) }).parse(req.query);
    const sessionKey = verifyStreamTicket(deps.config.LINK_SECRET, ticket, clinic);
    if (!sessionKey || !(await activeSessions(deps, [sessionKey])).has(sessionKey)) {
      throw new AppError('UNAUTHORIZED', 'Stream ticket is invalid or expired');
    }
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
    const remove = hub.add(clinic, res, sessionKey);
    req.raw.on('close', remove);
  });

  /** Phone booking: the receptionist books on the patient's behalf; the patient gets the same link. */
  app.post('/reception/bookings', async (req, reply) => {
    const staff = staffOf(req);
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
      staff,
    });
    reply.code(result.replayed ? 200 : 201);
    return {
      appointment: result.appointment,
      // Returned so the demo can show the link that the (mocked) WhatsApp/SMS would carry.
      manageUrl: manageUrl(deps, result.linkToken),
    };
  });

  app.post('/reception/appointments/:id/:action', async (req) => {
    const staff = staffOf(req);
    const { id, action } = z
      .object({ id: Uuid, action: z.enum(['confirm', 'cancel', 'check_in', 'call_in', 'complete', 'no_show']) })
      .parse(req.params);
    const { appointment } = await transition(deps, id, action, { actor: 'clinic', ...staff });
    return appointment;
  });

  /** The doctor's choice to overbook a slot. Cannot go below the seats already taken. */
  app.put('/reception/slots/:id/capacity', async (req) => {
    const staff = staffOf(req);
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { capacity } = z.object({ capacity: z.number().int().min(1).max(10) }).parse(req.body);

    const slot = await withTx(deps.db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE slots s SET capacity = $2, capacity_overridden = true
           FROM doctors d
          WHERE s.id = $1 AND d.id = s.doctor_id AND d.clinic_id = $3 AND s.booked_count <= $2
      RETURNING s.id, s.doctor_id AS "doctorId", s.starts_at AS "startsAt", s.ends_at AS "endsAt",
                s.capacity, s.booked_count AS "bookedCount"`,
        [id, capacity, staff.clinicId],
      );
      if (!rows[0]) {
        const exists = await tx.query(
          `SELECT 1 FROM slots s JOIN doctors d ON d.id = s.doctor_id WHERE s.id = $1 AND d.clinic_id = $2`,
          [id, staff.clinicId],
        );
        if (!exists.rowCount) throw new AppError('NOT_FOUND', 'Slot not found');
        throw new AppError('INVALID_TRANSITION', 'Capacity cannot be lower than seats already booked');
      }
      await audit(tx, {
        clinicId: staff.clinicId,
        actor: { kind: 'staff', staffId: staff.staffId },
        action: 'slot.capacity',
        detail: { slotId: id, capacity },
      });
      return rows[0];
    });

    await deps.bus
      .publish({ type: 'slot.updated', clinicId: staff.clinicId, slot })
      .catch((err) => deps.log.warn({ err }, 'failed to publish slot update'));
    // Extra seats go to the waitlist first.
    deps.background.run(() => offerFreedSeat(deps, id));
    return slot;
  });

  app.put('/reception/doctors/:id/running-late', async (req) => {
    const staff = staffOf(req);
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { minutes } = z.object({ minutes: z.number().int().min(0).max(240) }).parse(req.body);

    const doctor = await withTx(deps.db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE doctors SET running_late_minutes = $2, running_late_set_at = now()
          WHERE id = $1 AND clinic_id = $3
      RETURNING id, name, specialty, running_late_minutes AS "runningLateMinutes"`,
        [id, minutes, staff.clinicId],
      );
      if (!rows[0]) throw new AppError('NOT_FOUND', 'Doctor not found');
      await audit(tx, {
        clinicId: staff.clinicId,
        actor: { kind: 'staff', staffId: staff.staffId },
        action: 'doctor.running_late',
        detail: { doctorId: id, minutes },
      });
      return rows[0];
    });

    await deps.bus
      .publish({ type: 'doctor.updated', clinicId: staff.clinicId, doctor })
      .catch((err) => deps.log.warn({ err }, 'failed to publish doctor update'));
    return doctor;
  });

  const Rule = z
    .object({
      weekday: z.number().int().min(1).max(7),
      startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      slotMinutes: z.number().int().min(5).max(120),
      capacity: z.number().int().min(1).max(10),
    })
    .refine((r) => r.endTime > r.startTime, 'endTime must be after startTime');

  app.get('/reception/doctors/:id/schedule', async (req) => {
    const { id } = z.object({ id: Uuid }).parse(req.params);
    return getSchedule(deps, staffOf(req), id);
  });

  /** Replace the doctor's weekly hours. Future empty slots follow; booked ones are left alone. */
  app.put('/reception/doctors/:id/schedule', async (req) => {
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { rules } = z.object({ rules: z.array(Rule).max(50) }).parse(req.body);
    const result = await replaceSchedule(deps, staffOf(req), id, rules);
    await deps.bus
      .publish({ type: 'board.changed', clinicId: staffOf(req).clinicId })
      .catch((err) => deps.log.warn({ err }, 'failed to publish board change'));
    return result;
  });

  /** Mark leave: closes the doctor's slots in the range and lists patients who need a call. */
  app.post('/reception/doctors/:id/leave', async (req) => {
    const { id } = z.object({ id: Uuid }).parse(req.params);
    const { startsOn, endsOn } = z.object({ startsOn: IsoDate, endsOn: IsoDate }).parse(req.body);
    const result = await addLeave(deps, staffOf(req), id, startsOn, endsOn);
    await deps.bus
      .publish({ type: 'board.changed', clinicId: staffOf(req).clinicId })
      .catch((err) => deps.log.warn({ err }, 'failed to publish board change'));
    return result;
  });

  /** Recent changes at this clinic, newest first: who did what to which appointment. */
  app.get('/reception/audit', async (req) => {
    const { clinicId } = staffOf(req);
    const { appointmentId } = z.object({ appointmentId: Uuid.optional() }).parse(req.query);
    const { rows } = await deps.db.query(
      `SELECT l.id, l.created_at AS "at", l.actor, st.name AS "staffName", l.action,
              l.appointment_id AS "appointmentId", l.detail
         FROM audit_log l LEFT JOIN staff st ON st.id = l.staff_id
        WHERE l.clinic_id = $1 AND ($2::uuid IS NULL OR l.appointment_id = $2)
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT 100`,
      [clinicId, appointmentId ?? null],
    );
    return rows;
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
