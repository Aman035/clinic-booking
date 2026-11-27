import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { Background } from './lib/background.js';
import type { EventBus } from './lib/events.js';

/** Everything a service needs, passed explicitly. Keeps services testable without the HTTP layer. */
export interface Deps {
  config: Config;
  db: Db;
  bus: EventBus;
  log: FastifyBaseLogger;
  background: Background;
}
