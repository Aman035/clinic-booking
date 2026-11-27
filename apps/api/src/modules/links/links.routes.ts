import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { actByToken, viewByToken } from './links.service.js';
import { limits } from '../../lib/rate-limits.js';

const Params = z.object({ token: z.string().max(64) });

export function linksRoutes(app: FastifyInstance, deps: Deps): void {
  // Links are bearer credentials. Never cache them anywhere along the way.
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/links/')) reply.header('Cache-Control', 'no-store');
  });

  const config = { rateLimit: limits(deps.config).links };

  app.get('/links/:token', { config }, async (req) => {
    const { token } = Params.parse(req.params);
    return viewByToken(deps, token);
  });

  app.post('/links/:token/confirm', { config }, async (req) => {
    const { token } = Params.parse(req.params);
    return actByToken(deps, token, 'confirm');
  });

  app.post('/links/:token/cancel', { config }, async (req) => {
    const { token } = Params.parse(req.params);
    return actByToken(deps, token, 'cancel');
  });
}
