import type { FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { forbidden } from '../../errors.js';
import { LatLng, normalizeLatLng } from '../../geo.js';
import { requireRole } from '../auth/tokens.js';
import { acceptOffer, declineOffer, pendingOffers } from '../dispatch/service.js';
import { publicOrder } from '../orders/service.js';
import { computeEta } from '../tracking/eta.js';
import { planRoute } from '../tracking/route.js';
import { activeOrders } from './activeOrders.js';
import { getPosition, savePing } from './locations.js';

const Id = z.object({ id: z.string() });
const OfferParams = z.object({ id: z.string(), offerId: z.string() });

export function riderRoutes(app: App, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireRole(ctx.cfg.JWT_SECRET, 'rider');
  /** Riders may only act as themselves. */
  const self = async (req: FastifyRequest) => {
    await auth(req);
    if ((req.params as { id: string }).id !== req.actor.id) throw forbidden('This is not your rider account');
  };

  r.post(
    '/api/riders/:id/location',
    {
      onRequest: self,
      preValidation: async (req) => {
        req.body = normalizeLatLng(req.body);
      },
      schema: {
        tags: ['riders'],
        summary: 'Send your position (every 5 seconds). Silent for 60 seconds means offline.',
        params: Id,
        body: LatLng.meta({ example: { lat: 12.9716, lng: 77.5946 } }),
      },
    },
    async (req) => {
      const { id } = req.params;
      const { lat, lng } = req.body;
      const cameOnline = await savePing(ctx, id, { lat, lng });
      if (cameOnline) await ctx.queue.add({ type: 'wake', riderId: id });

      const position = { lat, lng, at: Date.now(), online: true };
      for (const order of await activeOrders(ctx, id)) {
        await ctx.bus.publish(
          order.id,
          { event: 'location', data: { order_id: order.id, rider_id: id, lat, lng, at: new Date(position.at).toISOString() } },
          { event: 'eta', data: { order_id: order.id, ...(await computeEta(ctx, order, position)) } },
        );
      }
      return { ok: true, online: true };
    },
  );

  r.get(
    '/api/riders/:id/offers',
    { onRequest: self, schema: { tags: ['riders'], summary: 'Your open offers', params: Id } },
    async (req) => ({ offers: await pendingOffers(ctx, req.params.id) }),
  );

  r.get(
    '/api/riders/:id/route',
    {
      onRequest: self,
      schema: {
        tags: ['riders'],
        summary: 'Your next stops, in order',
        description: 'Covers every order you carry. Orders with the same batch_id are delivered on one route.',
        params: Id,
      },
    },
    async (req) => {
      const [orders, at] = await Promise.all([activeOrders(ctx, req.params.id), getPosition(ctx, req.params.id)]);
      return {
        orders: orders.map((o) => ({ order_id: o.id, status: o.status, batch_id: o.batch_id })),
        stops: at ? planRoute(at, orders) : [],
      };
    },
  );

  r.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: self,
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer within 30 seconds',
        description: 'Too late: 409 OFFER_EXPIRED. Accepting the same offer twice returns the same success.',
        params: OfferParams,
      },
    },
    async (req) => {
      const order = await acceptOffer(ctx, req.params.id, req.params.offerId);
      return { offer_id: req.params.offerId, order_id: order.id, status: 'accepted', order: publicOrder(order) };
    },
  );

  r.post(
    '/api/riders/:id/offers/:offerId/decline',
    { onRequest: self, schema: { tags: ['riders'], summary: 'Decline an offer, so it moves on at once', params: OfferParams } },
    async (req) => {
      await declineOffer(ctx, req.params.id, req.params.offerId);
      return { offer_id: req.params.offerId, status: 'declined' };
    },
  );
}
