import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { limits } from '../../lib/rate-limits.js';
import { IndianMobile, IsoDate, PatientName, Uuid } from '../../lib/validation.js';
import { manageUrl } from '../booking/booking.routes.js';
import { claimOffer, joinWaitlist, viewOffer } from './waitlist.service.js';

export function waitlistRoutes(app: FastifyInstance, deps: Deps): void {
  const config = { rateLimit: limits(deps.config).links };

  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/waitlist/offers/')) reply.header('Cache-Control', 'no-store');
  });

  app.post('/waitlist', { config: { rateLimit: limits(deps.config).booking } }, async (req, reply) => {
    const body = z
      .object({ doctorId: Uuid, date: IsoDate, name: PatientName, phone: IndianMobile })
      .parse(req.body);
    const result = await joinWaitlist(deps, {
      doctorId: body.doctorId,
      day: body.date,
      patientName: body.name,
      patientPhone: body.phone,
    });
    reply.code(201);
    return result;
  });

  app.get('/waitlist/offers/:token', { config }, async (req) => {
    const { token } = z.object({ token: z.string().max(64) }).parse(req.params);
    return viewOffer(deps, token);
  });

  app.post('/waitlist/offers/:token/claim', { config }, async (req) => {
    const { token } = z.object({ token: z.string().max(64) }).parse(req.params);
    const result = await claimOffer(deps, token);
    return {
      status: result.appointment.status,
      startsAt: result.appointment.startsAt,
      linkToken: result.linkToken,
      manageUrl: manageUrl(deps, result.linkToken),
    };
  });
}
