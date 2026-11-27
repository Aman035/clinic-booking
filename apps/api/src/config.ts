import { z } from 'zod';

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  // Optional: without it the event bus is in-process, which is fine for a single instance.
  REDIS_URL: z.string().optional(),
  // Comma separated list of allowed browser origins.
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  // Base URL of the web app. Patient links are built from it, e.g. https://x.github.io/clinic-booking
  PUBLIC_WEB_URL: z.string().default('http://localhost:5173'),
  // Secret used to derive patient link tokens. Must be long and random in production.
  LINK_SECRET: z.string().min(16).default('dev-only-link-secret-change-me'),
  MESSAGE_WORKER: bool(true),
  SEED_ON_START: bool(false),
  // Per-IP request limits on public endpoints. Off only for local experiments.
  RATE_LIMIT: bool(true),
  // Bookings per minute per IP. Generous on purpose (carrier-grade NAT); see lib/rate-limits.ts.
  RATE_LIMIT_BOOKINGS_PER_MIN: z.coerce.number().int().positive().default(300),
  LOG_LEVEL: z.string().default('info'),
  // How many proxies sit in front of the API. 0 means clients connect directly and
  // X-Forwarded-For is ignored. Behind one load balancer (Render, Fly, an ALB) use 1. Trusting
  // more hops than really exist lets clients fake their IP and dodge rate limits.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // Demo only: exposes GET /dev/inbox, which shows mocked messages (and their links) by phone.
  DEV_INBOX: bool(false),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === 'production' && config.LINK_SECRET.startsWith('dev-only')) {
    throw new Error('LINK_SECRET must be set in production');
  }
  return config;
}
