import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { RUNNING_LATE_TODAY } from '../appointments/appointment.repo.js';
import { AppError } from '../../lib/errors.js';
import { dayRange } from '../../lib/time.js';
import { IsoDate, Uuid } from '../../lib/validation.js';

/** Read-only endpoints behind the patient booking screen. */
export function catalogRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/clinics', async (_req, reply) => {
    const { rows } = await deps.db.query(
      `SELECT id, slug, name, address, timezone FROM clinics ORDER BY name`,
    );
    reply.header('Cache-Control', 'public, max-age=300');
    return rows;
  });

  app.get('/clinics/:clinicId/doctors', async (req, reply) => {
    const { clinicId } = z.object({ clinicId: Uuid }).parse(req.params);
    const { rows } = await deps.db.query(
      `SELECT d.id, d.name, d.specialty, ${RUNNING_LATE_TODAY} AS "runningLateMinutes"
         FROM doctors d JOIN clinics c ON c.id = d.clinic_id
        WHERE d.clinic_id = $1 ORDER BY d.name`,
      [clinicId],
    );
    reply.header('Cache-Control', 'public, max-age=60');
    return rows;
  });

  /**
   * Free slots for one doctor on one day. This is the hottest read at the morning peak. It is
   * fine for it to be a few seconds stale: the booking itself re-checks capacity atomically.
   */
  app.get('/doctors/:doctorId/slots', async (req, reply) => {
    const { doctorId } = z.object({ doctorId: Uuid }).parse(req.params);
    const { date } = z.object({ date: IsoDate }).parse(req.query);

    const doctor = await deps.db.query<{ timezone: string }>(
      `SELECT c.timezone FROM doctors d JOIN clinics c ON c.id = d.clinic_id WHERE d.id = $1`,
      [doctorId],
    );
    if (!doctor.rows[0]) throw new AppError('NOT_FOUND', 'Doctor not found');
    const { from, to } = dayRange(date, doctor.rows[0].timezone);

    const { rows } = await deps.db.query(
      `SELECT id, starts_at AS "startsAt", ends_at AS "endsAt",
              capacity - booked_count AS "seatsLeft"
         FROM slots
        WHERE doctor_id = $1 AND starts_at >= $2 AND starts_at < $3 AND starts_at > now()
          AND booked_count < capacity AND closed_at IS NULL
        ORDER BY starts_at`,
      [doctorId, from, to],
    );
    reply.header('Cache-Control', 'public, max-age=5');
    return rows;
  });
}
