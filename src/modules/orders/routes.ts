import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../errors.js';
import { requireRole } from '../auth/tokens.js';
import { computeEta } from '../tracking/eta.js';
import { CreateOrder, normalizeOrderBody } from './input.js';
import { assertOwner, createOrder, loadOrder, moveOrder, publicOrder } from './service.js';
import { STATUSES } from './stateMachine.js';

const Id = z.object({ id: z.string() });

export function orderRoutes(app: App, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const role = requireRole.bind(null, ctx.cfg.JWT_SECRET);

  r.post(
    '/api/orders',
    {
      onRequest: role('customer'),
      preValidation: async (req) => {
        req.body = normalizeOrderBody(req.body) as typeof req.body; // Zod checks it right after this
      },
      schema: {
        tags: ['orders'],
        summary: 'Place an order (customer)',
        headers: z.object({ 'idempotency-key': z.string().max(200).optional().describe('Required') }),
        body: CreateOrder,
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key']?.trim();
      if (!key) throw badRequest('The Idempotency-Key header is required');
      const { order, replayed } = await createOrder(ctx, req.actor, key, req.body);
      if (replayed) reply.header('Idempotency-Replayed', 'true');
      return reply.code(201).send(order);
    },
  );

  r.get(
    '/api/orders/:id',
    { onRequest: role(), schema: { tags: ['orders'], summary: 'Read one of your orders', params: Id } },
    async (req) => {
      const order = await loadOrder(ctx.db, req.params.id);
      assertOwner(order, req.actor);
      return { ...publicOrder(order), eta: await computeEta(ctx, order) };
    },
  );

  r.post(
    '/api/orders/:id/status',
    {
      onRequest: role(),
      preValidation: async (req) => {
        const b = req.body as any;
        if (typeof b?.status === 'string') b.status = b.status.trim().toUpperCase();
      },
      schema: {
        tags: ['orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED → ACCEPTED (restaurant, once paid) → READY (restaurant) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). ' +
          'CANCELLED: customer until ACCEPTED, restaurant until READY, nobody after pickup.',
        params: Id,
        body: z.object({ status: z.enum(STATUSES) }).meta({ example: { status: 'ACCEPTED' } }),
      },
    },
    async (req) => publicOrder(await moveOrder(ctx, req.params.id, req.body.status, req.actor)),
  );
}
