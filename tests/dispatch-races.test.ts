import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HOME, north, sleep, startStack, until, type Stack } from './helpers.js';

/** Offers last 1.5s and riders go offline after 3s here, so timeouts can be tested without long waits. */
let s: Stack;
beforeAll(async () => {
  s = await startStack({ OFFER_TTL_SECONDS: '1.5', RIDER_OFFLINE_SECONDS: '3' }, 2);
});
afterEach(async () => {
  await s.checkInvariants();
  await s.ctx.db.query(`UPDATE orders SET status = 'CANCELLED', next_dispatch_at = 'infinity' WHERE status = 'READY' AND rider_id IS NULL`);
  await s.ctx.redis.del(`${s.ctx.cfg.REDIS_PREFIX}:riders:geo`, `${s.ctx.cfg.REDIS_PREFIX}:riders:seen`);
  await s.ctx.db.query(`UPDATE offers SET status = 'cancelled' WHERE status = 'pending'`);
  await s.ctx.db.query(`UPDATE riders r SET load = (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP'))`);
});
afterAll(() => s.stop());

const loadOf = async (id: string) => (await s.ctx.db.query('SELECT load FROM riders WHERE id = $1', [id])).rows[0].load;

describe('races', () => {
  it('keeps one rider per order and never exceeds capacity: 80 orders, 15 riders, 2 servers', async () => {
    const { riders, restaurants, customers } = await s.actors(15, 4, 4);
    await Promise.all(riders.map((r, i) => s.ping(r, north(i * 50))));
    const orders = await Promise.all(Array.from({ length: 80 }, (_, i) => s.ready(customers[i % 4], restaurants[i % 4])));
    const delivered = new Set<string>();
    await until(
      'all 80 deliveries',
      async () => {
        await Promise.all(
          riders.map(async (rider) => {
            await s.ping(rider);
            for (const offer of await s.offers(rider)) {
              // Five simultaneous taps on "accept".
              const taps = await Promise.all(Array.from({ length: 5 }, () => s.accept(rider, offer.offer_id)));
              if (taps[0].status !== 200) continue;
              expect((await s.move({ id: offer.order_id }, 'PICKED_UP', rider)).status).toBe(200);
              expect((await s.move({ id: offer.order_id }, 'DELIVERED', rider)).status).toBe(200);
              expect(delivered.has(offer.order_id)).toBe(false);
              delivered.add(offer.order_id);
            }
          }),
        );
        await s.checkInvariants();
        return delivered.size === orders.length;
      },
      25_000,
    );
  });

  it('gives one last slot to one order when many workers want it', async () => {
    const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1, 1, 1, 1);
    await Promise.all(Array.from({ length: 12 }, () => s.ready(c, r)));
    await s.ping(rider);
    await s.waitOffer(rider);
    await sleep(300);
    expect((await s.offers(rider)).length).toBe(1);
    expect(await loadOf(rider.id)).toBe(1);
  });

  it('has exactly one winner when accept and cancel collide, 20 times', async () => {
    const { riders, restaurants: [r], customers: [c] } = await s.actors(20, 1, 1, 1);
    await Promise.all(riders.map((x) => s.ping(x)));
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const order = await s.ready(c, r);
        const { rows } = await until('offer row', async () => {
          const q = await s.ctx.db.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [order.id]);
          return q.rowCount ? q : null;
        });
        const rider = riders.find((x) => x.id === rows[0].rider_id)!;
        const [acc, can] = await Promise.all([s.accept(rider, rows[0].id), s.move(order, 'CANCELLED', r)]);
        expect(can.status).toBe(200); // cancelling a READY order is legal before and after the accept
        expect([200, 409]).toContain(acc.status);
        expect(await loadOf(rider.id)).toBeLessThanOrEqual(1);
      }),
    );
    await s.checkInvariants();
  });

  it('refuses an offer that belongs to another rider', async () => {
    const { riders: [a, b], restaurants: [r], customers: [c] } = await s.actors(2);
    await s.ping(a, HOME);
    const order = await s.ready(c, r);
    const offer = await s.waitOffer(a, order.id);
    expect((await s.accept(b, offer.offer_id)).status).toBe(404);
    expect((await s.accept(b, 'not-a-uuid')).status).toBe(404);
  });
});
