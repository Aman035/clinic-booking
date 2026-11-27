import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { IdempotencyKey, IndianMobile, PatientName, Uuid } from '../../lib/validation.js';
import { bookSlot } from './booking.service.js';
import { limits } from '../../lib/rate-limits.js';

const Body = z.object({
  slotId: Uuid,
  name: PatientName,
  phone: IndianMobile,
  reason: z.string().trim().max(500).optional(),
});

export function manageUrl(deps: Deps, token: string): string {
  // Hash routing so the static web host can serve deep links without server rewrites.
  return `${deps.config.PUBLIC_WEB_URL.replace(/\/$/, '')}/#/a/${token}`;
}

/** Patient self-booking. Clients send an Idempotency-Key so a retry on bad network is safe. */
export function bookingRoutes(app: FastifyInstance, deps: Deps): void {
  app.post('/bookings', { config: { rateLimit: limits(deps.config).booking } }, async (req, reply) => {
    const body = Body.parse(req.body);
    const idempotencyKey = IdempotencyKey.optional().parse(req.headers['idempotency-key']);

    const result = await bookSlot(deps, {
      slotId: body.slotId,
      patientName: body.name,
      patientPhone: body.phone,
      visitReason: body.reason ?? null,
      source: 'online',
      idempotencyKey,
    });

    reply.code(result.replayed ? 200 : 201);
    return {
      status: result.appointment.status,
      startsAt: result.appointment.startsAt,
      linkToken: result.linkToken,
      manageUrl: manageUrl(deps, result.linkToken),
      replayed: result.replayed,
    };
  });
}
