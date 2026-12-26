import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { north, sleep, startStack, until, type Stack } from './helpers.js';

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

describe('choosing a rider', () => {
  it('offers to the nearest online rider only, and ignores riders outside the radius', async () => {
    const { riders: [far, near, outside], restaurants: [r], customers: [c] } = await s.actors(3);
    await s.ping(far, north(1500));
    await s.ping(near, north(300));
    await s.ping(outside, north(6000));
    const order = await s.ready(c, r);
    await s.waitOffer(near, order.id);
    expect(await s.offers(far)).toEqual([]);
    expect(await s.offers(outside)).toEqual([]);
  });

  it('never offers to a rider who has gone silent, and offers again once they return', async () => {
    const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1);
    await s.ping(rider);
    await sleep(3100);
    const order = await s.ready(c, r);
    await sleep(1200);
    expect(await s.offers(rider)).toEqual([]);
    await s.ping(rider);
    await s.waitOffer(rider, order.id, 1500);
  });

  it('skips a rider with no free slot, and serves the oldest waiting order when one frees up', async () => {
    const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1, 1, 1, 1);
    await s.ping(rider);
    const first = await s.ready(c, r);
    await s.accept(rider, (await s.waitOffer(rider, first.id)).offer_id);
    const second = await s.ready(c, r);
    const third = await s.ready(c, r);
    await sleep(500);
    expect(await s.offers(rider)).toEqual([]);
    expect((await s.move(first, 'PICKED_UP', rider)).status).toBe(200);
    await s.ping(rider);
    expect((await s.move(first, 'DELIVERED', rider)).status).toBe(200);
    expect((await s.waitOffer(rider)).order_id).toBe(second.id);
    expect((await s.offers(rider)).map((o) => o.order_id)).not.toContain(third.id);
  });
});

it('recovers an order whose queue job was lost', async () => {
  const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1);
  await s.ping(rider);
  const real = s.nodes.map((n) => n.ctx.queue.add);
  s.nodes.forEach((n) => (n.ctx.queue.add = async () => {})); // as if the process died before enqueueing
  try {
    const order = await s.ready(c, r);
    await s.waitOffer(rider, order.id, 3000);
  } finally {
    s.nodes.forEach((n, i) => (n.ctx.queue.add = real[i]));
  }
});
