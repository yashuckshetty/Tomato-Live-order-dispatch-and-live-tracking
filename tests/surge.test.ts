import { afterAll, beforeEach, expect, it } from 'vitest';
import { north, sleep, startStack, until, type Person, type Stack } from './helpers.js';

let s: Stack;
const start = async (env = {}) => (s = await startStack(env, 2));
beforeEach(async () => {
  if (!s) await start();
  const p = s.ctx.cfg.REDIS_PREFIX;
  await s.ctx.db.query(`UPDATE orders SET status = 'CANCELLED', next_dispatch_at = 'infinity' WHERE status = 'READY' AND rider_id IS NULL`);
  await s.ctx.redis.del(`${p}:riders:geo`, `${p}:riders:seen`);
});
afterAll(() => s.stop());

const many = (n: number, c: Person, r: Person) => Promise.all(Array.from({ length: n }, () => s.ready(c, r)));

it('keeps to the normal radius for fewer than 5 waiting orders, and widens it from 5 on', async () => {
  const { riders: [distant, tooFar], restaurants: [r], customers: [c] } = await s.actors(2);
  await s.ping(distant, north(6500));
  await s.ping(tooFar, north(9000));
  await many(4, c, r);
  await sleep(5000); // at least two retries each
  expect(await s.offers(distant)).toEqual([]);

  await many(1, c, r);
  const offer: any = await s.waitOffer(distant);
  expect(offer.surge).toBe(true);
  expect(offer.distance_m).toBeGreaterThan(6000);
  await sleep(4000);
  expect(await s.offers(distant)).toHaveLength(1); // 4 are left, which is no longer a surge

  await many(5, c, r);
  await until('a full rider', async () => (await s.offers(distant)).length === 2);
  await sleep(3000);
  expect(await s.offers(distant)).toHaveLength(2); // its capacity
  expect(await s.offers(tooFar)).toEqual([]);
  await s.checkInvariants();
}, 30_000);

it('fills nearby riders first, even while many orders wait', async () => {
  const { riders: [near, distant], restaurants: [r], customers: [c] } = await s.actors(2);
  await s.ping(near, north(4000));
  await s.ping(distant, north(6500));
  const first = await s.ready(c, r);
  const offer: any = await s.waitOffer(near, first.id);
  expect(offer.surge).toBe(false);
  await many(8, c, r);
  await until('both riders full', async () => (await s.offers(near)).length === 2 && (await s.offers(distant)).length === 2);
  await s.checkInvariants();
}, 30_000);

it('old abandoned orders do not count as a surge', async () => {
  const { riders: [distant], restaurants: [r], customers: [c] } = await s.actors(1);
  const old = await many(6, c, r);
  await s.ctx.db.query(`UPDATE orders SET ready_at = now() - interval '1 hour', next_dispatch_at = now() WHERE id = ANY($1)`, [old.map((o) => o.id)]);
  await s.ping(distant, north(6500));
  await s.ready(c, r);
  await sleep(4000);
  expect(await s.offers(distant)).toEqual([]);
}, 30_000);

it('can be switched off', async () => {
  await s.stop();
  await start({ SURGE_ENABLED: 'false' });
  const { riders: [distant], restaurants: [r], customers: [c] } = await s.actors(1);
  await s.ping(distant, north(6500));
  await many(6, c, r);
  await sleep(4000);
  expect(await s.offers(distant)).toEqual([]);
}, 30_000);
