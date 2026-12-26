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

describe('timeouts', () => {
  it('moves to the next rider after a timeout, and refuses the late accept', async () => {
    const { riders: [near, next], restaurants: [r], customers: [c] } = await s.actors(2);
    await s.ping(near, north(100));
    await s.ping(next, north(900));
    const order = await s.ready(c, r);
    const old = await s.waitOffer(near, order.id);
    const fresh = await s.waitOffer(next, order.id, 4000);
    const late = await s.accept(near, old.offer_id);
    expect([late.status, late.body.error.code]).toEqual([409, 'OFFER_EXPIRED']);
    expect(await loadOf(near.id)).toBe(0);
    const ok = await s.accept(next, fresh.offer_id);
    expect(ok.body.order.rider_id).toBe(next.id);
    expect((await s.accept(next, fresh.offer_id)).status).toBe(200); // a retry is harmless
    expect(await loadOf(next.id)).toBe(1);
  });

  it('refuses an accept that arrived in time but got the lock after the deadline', async () => {
    const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1);
    await s.ping(rider);
    const order = await s.ready(c, r);
    const offer = await s.waitOffer(rider, order.id);
    const blocker = await s.ctx.db.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
    const accepting = s.accept(rider, offer.offer_id);
    await sleep(1700);
    await blocker.query('COMMIT');
    blocker.release();
    expect((await accepting).body.error?.code).toBe('OFFER_EXPIRED');
  });

  it('starts a new round when every rider has let the offer lapse', async () => {
    const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1);
    await s.ping(rider);
    const order = await s.ready(c, r);
    const first = await s.waitOffer(rider, order.id);
    const again = await until('a second-round offer', async () => {
      await s.ping(rider);
      return (await s.offers(rider)).find((o) => o.offer_id !== first.offer_id);
    });
    expect(again.order_id).toBe(order.id);
  });

  it('moves on at once when a rider declines', async () => {
    const { riders: [near, next], restaurants: [r], customers: [c] } = await s.actors(2);
    await s.ping(near, north(100));
    await s.ping(next, north(900));
    const order = await s.ready(c, r);
    const offer = await s.waitOffer(near, order.id);
    expect((await s.call('POST', `/api/riders/${near.id}/offers/${offer.offer_id}/decline`, { token: near.token })).status).toBe(200);
    await s.waitOffer(next, order.id, 1000);
  });
});
