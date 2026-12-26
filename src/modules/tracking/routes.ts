import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { forbidden } from '../../errors.js';
import { requireRole } from '../auth/tokens.js';
import { assertOwner, loadOrder, publicOrder } from '../orders/service.js';
import { isFinal } from '../orders/stateMachine.js';
import { getPosition } from '../riders/locations.js';
import { computeEta } from './eta.js';
import type { TrackingEvent } from './bus.js';

const HEARTBEAT_MS = 15_000;

export function trackingRoutes(app: App, ctx: Ctx) {
  const auth = requireRole(ctx.cfg.JWT_SECRET);
  app.withTypeProvider<ZodTypeProvider>().get(
    '/api/orders/:id/track',
    {
      onRequest: async (req) => {
        // A browser's EventSource cannot set headers, so the token may also come in the query string.
        const token = (req.query as { token?: string }).token;
        if (!req.headers.authorization && token) req.headers.authorization = `Bearer ${token}`;
        await auth(req);
        if (req.actor.role !== 'customer' && req.actor.role !== 'admin') throw forbidden('Only the customer can track an order');
      },
      schema: {
        tags: ['tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'Events: snapshot (once, on connect), status, location, eta. A comment line is sent every 15 seconds as a heartbeat. ' +
          'The stream ends after DELIVERED or CANCELLED.',
        params: z.object({ id: z.string() }),
        querystring: z.object({ token: z.string().optional().describe('Alternative to the Authorization header') }),
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const read = async () => {
        const order = await loadOrder(ctx.db, id);
        const position = order.rider_id && !isFinal(order.status) ? await getPosition(ctx, order.rider_id) : null;
        const eta = await computeEta(ctx, order, position);
        const rider_location = position && { lat: position.lat, lng: position.lng, at: new Date(position.at).toISOString() };
        return { order, rider_location, eta };
      };
      assertOwner(await loadOrder(ctx.db, id), req.actor); // while a normal error response is still possible

      // Subscribe before reading the snapshot. The other way round, a change in between would be missed.
      const waiting: TrackingEvent[] = [];
      let deliver = (e: TrackingEvent): void => {
        waiting.push(e);
      };
      const unsubscribe = await ctx.bus.subscribe(id, (e) => deliver(e));
      let first;
      try {
        first = await read();
      } catch (err) {
        unsubscribe();
        throw err;
      }

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // tells proxies not to buffer the stream
      });

      let status = first.order.status;
      let timer: NodeJS.Timeout | undefined;
      const stop = () => {
        clearInterval(timer);
        unsubscribe();
        if (!res.writableEnded) res.end();
      };
      const send = (event: string, data: unknown) => {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const forward = (e: TrackingEvent) => {
        send(e.event, e.data);
        if (e.event === 'status') status = e.data.status as typeof status;
        // The eta event follows the final status, so close after it.
        if (e.event === 'eta' && isFinal(status)) stop();
      };

      res.on('close', stop);
      res.on('error', stop);
      send('snapshot', { ...publicOrder(first.order), order_id: id, rider_location: first.rider_location, eta: first.eta });
      if (isFinal(status)) return stop();
      deliver = forward;
      waiting.forEach(forward);

      timer = setInterval(async () => {
        res.write(': heartbeat\n\n');
        try {
          // Pub/sub does not retry, so re-read the order and repair anything that was missed.
          const now = await read();
          if (now.order.status !== status) {
            send('status', { order_id: id, status: now.order.status, rider_id: now.order.rider_id, at: new Date().toISOString() });
            status = now.order.status;
          }
          send('eta', { order_id: id, ...now.eta });
          if (isFinal(status)) stop();
        } catch (err) {
          req.log.error({ err: (err as Error).message }, 'tracking refresh failed');
        }
      }, HEARTBEAT_MS);
      if (res.destroyed) stop();
    },
  );
}
