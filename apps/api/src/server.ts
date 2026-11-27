import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { Redis } from 'ioredis';
import { z, ZodError } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { Deps } from './deps.js';
import { Background } from './lib/background.js';
import { AppError } from './lib/errors.js';
import { IndianMobile } from './lib/validation.js';
import type { EventBus } from './lib/events.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { activeSessions } from './modules/auth/auth.service.js';
import { bookingRoutes } from './modules/booking/booking.routes.js';
import { catalogRoutes } from './modules/catalog/catalog.routes.js';
import { linksRoutes } from './modules/links/links.routes.js';
import { receptionRoutes } from './modules/reception/reception.routes.js';
import type { MockProvider } from './modules/messaging/provider.js';
import { StreamHub } from './modules/reception/stream-hub.js';
import { waitlistRoutes } from './modules/waitlist/waitlist.routes.js';

export interface AppOptions {
  config: Config;
  db: Db;
  bus: EventBus;
  /** Shared store for rate limits across instances. Without it, limits are per instance. */
  redis?: Redis;
  /** The mock provider, for the optional dev inbox. */
  inbox?: MockProvider;
  /** Tests pass their own so they can wait for post-response work between cases. */
  background?: Background;
  logger?: boolean;
}

/** Link tokens, offer tokens, stream tickets and phone numbers never reach the access log. */
export function redactUrl(url: string): string {
  return url
    .replace(/\/links\/[^/?]+/, '/links/:token')
    .replace(/\/waitlist\/offers\/[^/?]+/, '/waitlist/offers/:token')
    .replace(/([?&](?:ticket|phone)=)[^&]+/g, '$1redacted');
}

export async function buildApp(opts: AppOptions): Promise<{ app: FastifyInstance; deps: Deps; hub: StreamHub }> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: opts.config.LOG_LEVEL,
            // Patient link tokens and stream tickets are credentials; keep them out of access logs.
            serializers: {
              req: (req) => ({
                method: req.method,
                url: redactUrl(req.url),
              }),
            },
          },
    // Trust exactly the configured number of proxy hops, and no more (see TRUST_PROXY_HOPS).
    trustProxy: (_address: string, hop: number) => hop < opts.config.TRUST_PROXY_HOPS,
    bodyLimit: 16 * 1024,
  });

  const background = opts.background ?? new Background((err) => app.log.warn({ err }, 'background task failed'));
  const deps: Deps = { config: opts.config, db: opts.db, bus: opts.bus, log: app.log, background };
  const hub = new StreamHub(opts.bus);

  await app.register(cors, {
    origin: opts.config.CORS_ORIGINS.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key', 'Authorization'],
    maxAge: 600,
  });

  // Limits are declared per route (config.rateLimit). Nothing is limited by default.
  await app.register(rateLimit, {
    global: false,
    redis: opts.redis,
    nameSpace: 'clinic-rl:',
    skipOnError: true, // if Redis is down, serve rather than fail closed
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Invalid request',
          issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) {
      return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment and try again.' } });
    }
    if (status && status < 500) {
      return reply
        .code(status)
        .send({ error: { code: 'VALIDATION_FAILED', message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  app.get('/healthz', async () => {
    await opts.db.query('SELECT 1');
    return { ok: true, streams: hub.size };
  });

  // Each module is its own encapsulated plugin so hooks stay local to it.
  await app.register(async (r) => catalogRoutes(r, deps));
  await app.register(async (r) => bookingRoutes(r, deps));
  await app.register(async (r) => linksRoutes(r, deps));
  await app.register(async (r) => waitlistRoutes(r, deps));
  await app.register(async (r) => authRoutes(r, deps, hub));
  await app.register(async (r) => receptionRoutes(r, deps, hub));

  if (opts.config.DEV_INBOX && opts.inbox) {
    const inbox = opts.inbox;
    app.log.warn('DEV_INBOX is on: mocked messages are readable at /dev/inbox. Demo use only.');
    app.get('/dev/inbox', async (req, reply) => {
      const { phone } = z.object({ phone: IndianMobile }).parse(req.query);
      reply.header('Cache-Control', 'no-store');
      return inbox.inboxFor(phone);
    });
  }

  // Every minute, end streams whose staff session was signed out or has expired.
  const sessionSweep = setInterval(() => {
    const keys = hub.sessionKeys();
    if (keys.length === 0) return;
    activeSessions(deps, keys)
      .then((alive) => hub.closeSessions(keys.filter((k) => !alive.has(k))))
      .catch((err) => app.log.warn({ err }, 'session sweep failed'));
  }, 60_000);
  sessionSweep.unref();

  app.addHook('onClose', async () => {
    clearInterval(sessionSweep);
    hub.close();
    await background.drain();
  });
  return { app, deps, hub };
}
