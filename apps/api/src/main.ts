import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { seed } from './db/seed.js';
import { Redis } from 'ioredis';
import { MemoryEventBus, RedisEventBus, type EventBus } from './lib/events.js';
import { MockProvider } from './modules/messaging/provider.js';
import { startMessageWorker } from './modules/messaging/worker.js';
import { startSlotGenerator } from './modules/schedule/schedule.service.js';
import { buildApp } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL, config.DB_POOL_MAX);
  const bus: EventBus = config.REDIS_URL
    ? new RedisEventBus(config.REDIS_URL, (err) => console.error('redis error', err.message))
    : new MemoryEventBus();

  await migrate(db);
  if (config.SEED_ON_START) await seed(db);

  const rateLimitRedis = config.REDIS_URL ? new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 }) : undefined;
  rateLimitRedis?.on('error', (err) => console.error('redis (rate limit) error', err.message));
  let logInfo: (m: string) => void = () => undefined;
  const provider = new MockProvider((m) => logInfo(m));
  const { app, deps } = await buildApp({ config, db, bus, redis: rateLimitRedis, inbox: provider });
  logInfo = (m) => app.log.info(m);
  if (!config.REDIS_URL) app.log.warn('REDIS_URL not set: live updates only reach screens on this instance');

  const stopWorker = config.MESSAGE_WORKER
    ? startMessageWorker(deps, provider)
    : async () => undefined;

  const stopGenerator = startSlotGenerator(deps);

  await app.listen({ host: config.HOST, port: config.PORT });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    stopGenerator();
    await stopWorker();
    await app.close();
    await bus.close();
    rateLimitRedis?.disconnect();
    await db.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
