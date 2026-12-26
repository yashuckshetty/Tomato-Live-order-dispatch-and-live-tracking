import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import { closeContext, createContext, type Ctx } from './context.js';
import { registerErrorHandling } from './errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { startDispatch } from './modules/dispatch/worker.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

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

  // Many clients send "Content-Type: application/json" with no body on action endpoints such as accept.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400 }));
    }
  });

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
  app.get('/health', { schema: { tags: ['system'], security: [] } }, async (req, reply) => {
    const up = (p: Promise<unknown>) =>
      p.then(
        () => 'up',
        (err) => {
          req.log.error({ err: err.message }, 'health check failed');
          return 'down';
        },
      );
    const [postgres, redis] = await Promise.all([up(ctx.db.query('SELECT 1')), up(ctx.redis.ping())]);
    const ok = postgres === 'up' && redis === 'up';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres, redis });
  });

  authRoutes(app, ctx);
  orderRoutes(app, ctx);
  paymentRoutes(app, ctx);
  riderRoutes(app, ctx);
  trackingRoutes(app, ctx);
  supportRoutes(app, ctx);
  if (cfg.EVAL_HOOKS_ENABLED) evalRoutes(app, ctx);
  return { app, ctx };
}
