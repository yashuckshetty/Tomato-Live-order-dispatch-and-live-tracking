import { afterAll, beforeAll, expect, it } from 'vitest';
import { north, startStack, until, type Person, type Stack } from './helpers.js';

const BACKLOG = 3000;
let s: Stack;
let restaurant: Person, customer: Person;

/** Thousands of old orders, far from any rider, all due for a retry. */
beforeAll(async () => {
  s = await startStack();
  const a = await s.actors(0, 1, 1);
  [restaurant] = a.restaurants;
  [customer] = a.customers;
  const far = (await s.call('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 0, near: { lat: -30, lng: 20 }, rider_capacity: 1 } })).body.restaurants[0];
  await s.ctx.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total, paid_at, accepted_at, ready_at, dispatch_note, next_dispatch_at)
     SELECT gen_random_uuid(), $1, $2, 'READY', 'paid', 100, t, t, t, 'NO_RIDER', now() FROM (SELECT now() - interval '1 hour' AS t) x, generate_series(1, ${BACKLOG})`,
    [customer.id, far.id],
  );
});
afterAll(() => s.stop());

it('a backlog of hopeless orders does not hold up a new one, nor its second offer', async () => {
  const [rider] = (await s.actors(1, 0, 0)).riders;
  await s.ping(rider);
  const order = await s.ready(customer, restaurant);
  const first = await s.waitOffer(rider, order.id, 15_000);
  await s.call('POST', `/api/riders/${rider.id}/offers/${first.offer_id}/decline`, { token: rider.token });
  await s.waitOffer(rider, order.id, 9000); // a new round starts after 5s
  await s.checkInvariants();
}, 40_000);

it('a rider who comes online near an order that has waited for an hour gets it at once', async () => {
  const prefix = s.ctx.cfg.REDIS_PREFIX;
  await s.ctx.redis.del(`${prefix}:riders:geo`, `${prefix}:riders:seen`); // the rider of the test above goes offline
  const order = await s.ready(customer, restaurant);
  await until('no rider', async () => (await s.ctx.db.query(`SELECT 1 FROM orders WHERE id = $1 AND dispatch_note = 'NO_RIDER'`, [order.id])).rowCount, 15_000);
  await s.ctx.db.query(`UPDATE orders SET ready_at = now() - interval '1 hour', next_dispatch_at = now() + interval '30 seconds' WHERE id = $1`, [order.id]);
  const [rider] = (await s.actors(1, 0, 0)).riders;
  await s.ping(rider, north(200));
  await s.waitOffer(rider, order.id, 2000);
});
