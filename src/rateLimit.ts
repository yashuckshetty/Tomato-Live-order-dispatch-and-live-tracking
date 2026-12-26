import type { FastifyReply, FastifyRequest } from 'fastify';
import type { App } from './app.js';
import type { Ctx } from './context.js';
import { AppError } from './errors.js';

/**
 * burst: how many requests may arrive at once. perSecond: how fast that allowance refills.
 * Limits are per user, not per IP, because many honest clients can share one address. They sit far above
 * normal use: a rider pings once every 5 seconds, and one customer may place 300 orders in one go.
 */
export const RULES = {
  location: { burst: 100, perSecond: 10 },
  order_create: { burst: 600, perSecond: 10 },
  support: { burst: 100, perSecond: 1 }, // when the LLM quota runs out, the template answers
  api: { burst: 3000, perSecond: 300 }, // everything else that needs a token
  auth: { burst: 300, perSecond: 5 }, // register and login together, per IP
  login: { burst: 10, perSecond: 0.2 }, // per IP and email, against password guessing
} as const;
export type Rule = keyof typeof RULES;

/**
 * GCRA, a token bucket that stores one number: the time at which the allowance will be full again.
 * A script, so parallel requests cannot both use the last slot. Redis's clock is used, so all instances agree.
 * Returns {allowed, remaining, ms to wait}.
 */
const TAKE = `
  local t = redis.call('TIME')
  local now = t[1] * 1000 + t[2] / 1000
  local step = tonumber(ARGV[1])
  local window = step * tonumber(ARGV[2])
  local full = math.max(tonumber(redis.call('GET', KEYS[1]) or 0), now) + step
  if full - now > window then
    return {0, 0, math.ceil(full - now - window)}
  end
  redis.call('SET', KEYS[1], string.format('%.3f', full), 'PX', math.ceil(full - now))
  return {1, math.floor((window - (full - now)) / step), 0}`;

/** A limiter must not add an outage of its own, so it gives up quickly and lets the request through. */
const GIVE_UP_MS = 300;

export async function limit(ctx: Ctx, reply: FastifyReply, rule: Rule, who: string): Promise<void> {
  if (!ctx.cfg.RATE_LIMIT_ENABLED) return;
  const { burst, perSecond } = RULES[rule];
  let timer: NodeJS.Timeout | undefined;
  const giveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no answer from Redis')), GIVE_UP_MS);
  });
  let result: [number, number, number];
  try {
    const take = ctx.redis.eval(TAKE, 1, `${ctx.cfg.REDIS_PREFIX}:limit:${rule}:${who}`, 1000 / perSecond, burst);
    result = (await Promise.race([take, giveUp])) as typeof result;
  } catch (err) {
    ctx.log.warn({ err: (err as Error).message }, 'rate limiter unavailable, request allowed');
    return;
  } finally {
    clearTimeout(timer);
  }
  const [allowed, remaining, waitMs] = result;
  reply.header('X-RateLimit-Limit', burst).header('X-RateLimit-Remaining', remaining);
  if (allowed) return;
  const seconds = Math.ceil(waitMs / 1000);
  reply.header('Retry-After', seconds);
  throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${seconds}s`, { limit: burst, retry_after_seconds: seconds });
}

/** The host's proxy sets X-Real-IP itself. X-Forwarded-For is not used, because a client can write its own. */
export const clientIp = (req: FastifyRequest) => String(req.headers['x-real-ip'] ?? req.socket.remoteAddress);

const BY_ROUTE: Record<string, Rule> = {
  'POST /api/riders/:id/location': 'location',
  'POST /api/orders': 'order_create',
  'POST /api/support/ask': 'support',
};

export function registerRateLimits(app: App, ctx: Ctx) {
  // preParsing runs after the route's token check (onRequest) and before the body is read.
  // The webhook has no limit: it is protected by its signature, and refusing a payment would harm a customer.
  app.addHook('preParsing', async (req, reply) => {
    const route = req.routeOptions.url ?? '';
    if (req.actor) await limit(ctx, reply, BY_ROUTE[`${req.method} ${route}`] ?? 'api', req.actor.id);
    else if (route.startsWith('/api/auth/')) await limit(ctx, reply, 'auth', clientIp(req));
  });
}
