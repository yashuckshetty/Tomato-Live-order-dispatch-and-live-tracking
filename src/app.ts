import { monitorEventLoopDelay } from 'node:perf_hooks';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import { closeContext, createContext, type Ctx } from './context.js';
import { faults, registerErrorHandling } from './errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { startDispatch } from './modules/dispatch/worker.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { registerRateLimits } from './rateLimit.js';

export type App = FastifyInstance;

export async function buildApp(cfg: Config): Promise<{ app: App; ctx: Ctx }> {
  const app: App = Fastify({
    logger: {
      level: cfg.LOG_LEVEL,
      // Log the path without its query string: EventSource clients may send ?token=
      serializers: { req: (req) => ({ method: req.method, url: req.url?.split('?')[0] }) },
    },
    trustProxy: true, // behind the host's load balancer
    bodyLimit: 256 * 1024,
    forceCloseConnections: true, // open SSE streams must not block a shutdown
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  // Time spent inside this server, so a client can tell a slow server from a slow network.
  app.addHook('onSend', async (_req, reply) => void reply.header('server-timing', `app;dur=${reply.elapsedTime.toFixed(1)}`));

  // Action endpoints such as accept need no body, and clients say "no body" in several ways: a JSON content
  // type with nothing after it, or (HTTP/2 through a proxy) an empty chunked body with no content type.
  const parseJson = (_req: unknown, body: string | Buffer, done: (err: Error | null, value?: unknown) => void) => {
    if (body === '') return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400 }));
    }
  };
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(['application/json', '*'], { parseAs: 'string' }, parseJson);

  const ctx = createContext(cfg, app.log as FastifyBaseLogger);
  let stopDispatch = async () => {};
  app.addHook('onReady', async () => {
    stopDispatch = startDispatch(ctx);
  });
  app.addHook('onClose', async () => {
    await stopDispatch();
    await closeContext(ctx);
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description: 'Order dispatch and live tracking. Every error has the shape {"error": {"code", "message", "details?"}}.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearerAuth: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  app.addHook('onClose', async () => void loopDelay.disable());
  app.get('/health', { schema: { tags: ['system'], security: [] } }, async (req, reply) => {
    // Read before our own query joins the queue. db_waiting above 0 means requests are queueing for Postgres.
    const load: Record<string, number> = {
      db_connections: ctx.db.totalCount,
      db_idle: ctx.db.idleCount,
      db_waiting: ctx.db.waitingCount,
      event_loop_p99_ms: Math.round(loopDelay.percentile(99) / 1e6),
      memory_mb: Math.round(process.memoryUsage.rss() / 1e6),
      uptime_s: Math.round(process.uptime()),
      last_sweep_s: Math.round((Date.now() - ctx.lastSweepAt) / 1000), // normally 0 to 2
    };
    loopDelay.reset();
    const started = performance.now();
    /** Runs one check. The databases also report their own uptime, which shows a restart or a sleep. */
    const check = async (name: string, uptime: () => Promise<number>) => {
      try {
        load[`${name}_uptime_s`] = await uptime();
        load[`${name}_ms`] = Math.round(performance.now() - started);
        return 'up';
      } catch (err) {
        req.log.error({ err: (err as Error).message, check: name }, 'health check failed');
        return 'down';
      }
    };
    const [postgres, redis] = await Promise.all([
      check('postgres', async () => {
        const { rows } = await ctx.db.query('SELECT extract(epoch FROM now() - pg_postmaster_start_time())::int AS s');
        return rows[0].s;
      }),
      check('redis', async () => Number(/uptime_in_seconds:(\d+)/.exec(await ctx.redis.info('server'))?.[1])),
    ]);
    const ok = postgres === 'up' && redis === 'up';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres, redis, features: { rate_limit: cfg.RATE_LIMIT_ENABLED, batching: cfg.BATCHING_ENABLED, surge: cfg.SURGE_ENABLED }, load, faults });
  });

  registerRateLimits(app, ctx);
  authRoutes(app, ctx);
  orderRoutes(app, ctx);
  paymentRoutes(app, ctx);
  riderRoutes(app, ctx);
  trackingRoutes(app, ctx);
  supportRoutes(app, ctx);
  if (cfg.EVAL_HOOKS_ENABLED) evalRoutes(app, ctx);
  return { app, ctx };
}
