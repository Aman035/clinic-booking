import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import type { StreamHub } from '../reception/stream-hub.js';
import { authenticate, login, logout, sessionKeyOf } from './auth.service.js';
import { bearerToken as bearer } from './bearer.js';
import { limits } from '../../lib/rate-limits.js';


/** Staff sign-in. Patients never sign in: their link is their credential. */
export function authRoutes(app: FastifyInstance, deps: Deps, hub: StreamHub): void {
  app.post('/auth/login', { config: { rateLimit: limits(deps.config).login } }, async (req) => {
    const { email, password } = z
      .object({ email: z.string().trim().max(200), password: z.string().max(200) })
      .parse(req.body);
    return login(deps, email, password);
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = bearer(req.headers.authorization);
    await logout(deps, token);
    // Live streams of this session end now on this instance; others notice within a minute.
    hub.closeSessions([sessionKeyOf(token)]);
    reply.code(204);
  });

  app.get('/auth/me', async (req) => authenticate(deps, bearer(req.headers.authorization)));
}
