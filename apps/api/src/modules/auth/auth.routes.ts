import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { authenticate, login, logout } from './auth.service.js';
import { limits } from '../../lib/rate-limits.js';

function bearer(header: string | undefined): string {
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new AppError('UNAUTHORIZED', 'Please sign in');
  return token;
}

/** Staff sign-in. Patients never sign in: their link is their credential. */
export function authRoutes(app: FastifyInstance, deps: Deps): void {
  app.post('/auth/login', { config: { rateLimit: limits(deps.config).login } }, async (req) => {
    const { email, password } = z
      .object({ email: z.string().trim().max(200), password: z.string().max(200) })
      .parse(req.body);
    return login(deps, email, password);
  });

  app.post('/auth/logout', async (req, reply) => {
    await logout(deps, bearer(req.headers.authorization));
    reply.code(204);
  });

  app.get('/auth/me', async (req) => authenticate(deps, bearer(req.headers.authorization)));
}
