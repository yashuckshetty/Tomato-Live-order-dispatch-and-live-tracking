import { randomUUID } from 'node:crypto';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { inTx } from '../../db.js';
import { LatLng, normalizeLatLng } from '../../geo.js';
import { signToken, type Role } from '../auth/tokens.js';

const count = z.number().int().min(0).max(1000).default(0);
const ActorsBody = z
  .object({
    riders: count,
    restaurants: count,
    customers: count,
    near: LatLng,
    rider_capacity: z.number().int().min(1).max(10).default(2),
  })
  .meta({ example: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 } });

/**
 * Test hook, only registered when EVAL_HOOKS_ENABLED is on. It hands out tokens to anyone, so it must
 * stay off in a real deployment. Restaurants are placed exactly at `near` and customers get `near` as
 * their saved location. Riders have no position until they send their first ping.
 */
export function evalRoutes(app: App, ctx: Ctx) {
  app.withTypeProvider<ZodTypeProvider>().post(
    '/api/eval/actors',
    {
      schema: { tags: ['eval'], security: [], body: ActorsBody },
      preValidation: async (req) => {
        const b = req.body as any;
        if (b?.near) b.near = normalizeLatLng(b.near);
      },
    },
    async (req) => {
      const { riders, restaurants, customers, near, rider_capacity: capacity } = req.body;
      const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
      const made = { rider: ids(riders), restaurant: ids(restaurants), customer: ids(customers) };

      await inTx(ctx.db, async (tx) => {
        for (const role of ['rider', 'restaurant', 'customer'] as const) {
          const home = role === 'customer' ? near : undefined;
          await tx.query(
            `INSERT INTO users (id, role, name, lat, lng) SELECT id, $2, 'Eval ' || $2, $3, $4 FROM unnest($1::uuid[]) id`,
            [made[role], role, home?.lat, home?.lng],
          );
        }
        await tx.query('INSERT INTO riders (id, capacity) SELECT id, $2 FROM unnest($1::uuid[]) id', [made.rider, capacity]);
        await tx.query('INSERT INTO restaurants (id, lat, lng) SELECT id, $2, $3 FROM unnest($1::uuid[]) id', [
          made.restaurant,
          near.lat,
          near.lng,
        ]);
      });

      const withTokens = (role: Role, list: string[]) =>
        Promise.all(list.map(async (id) => ({ id, token: await signToken(ctx.cfg.JWT_SECRET, { id, role }) })));
      return {
        riders: (await withTokens('rider', made.rider)).map((x) => ({ ...x, capacity })),
        restaurants: await withTokens('restaurant', made.restaurant),
        customers: await withTokens('customer', made.customer),
      };
    },
  );
}
