import type { FastifyBaseLogger } from 'fastify';
import { Redis } from 'ioredis';
import type { Config } from './config.js';
import { createDb, type Db } from './db.js';
import { DispatchQueue } from './modules/dispatch/queue.js';
import { TrackingBus } from './modules/tracking/bus.js';

/** Everything a module needs. Passed explicitly so tests can run several instances side by side. */
export interface Ctx {
  /** When the dispatch sweep last finished, for /health. */
  lastSweepAt: number;
  cfg: Config;
  log: FastifyBaseLogger;
  db: Db;
  redis: Redis;
  queue: DispatchQueue;
  bus: TrackingBus;
}

/** family: 0 lets the client use IPv4 or IPv6; Railway's private network may offer only one. */
export const connectRedis = (url: string, log: FastifyBaseLogger, extra: object = {}) => {
  const redis = new Redis(url, { family: 0, ...extra });
  redis.on('error', (err) => log.error({ err: err.message }, 'redis error'));
  return redis;
};

export function createContext(cfg: Config, log: FastifyBaseLogger): Ctx {
  const db = createDb(cfg.DATABASE_URL, cfg.DB_POOL_SIZE);
  db.on('error', (err) => log.error({ err: err.message }, 'postgres connection error'));
  const redis = connectRedis(cfg.REDIS_URL, log, { maxRetriesPerRequest: 2, commandTimeout: 5000 });
  return { lastSweepAt: Date.now(), cfg, log, db, redis, queue: new DispatchQueue(cfg, log), bus: new TrackingBus(cfg, log, redis) };
}

export async function closeContext(ctx: Ctx) {
  await ctx.queue.close();
  await ctx.bus.close();
  await ctx.redis.quit().catch(() => {});
  await ctx.db.end();
}
