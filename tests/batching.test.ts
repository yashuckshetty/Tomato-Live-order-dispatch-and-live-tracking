import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOME, north, sleep, startStack, type Person, type Stack } from './helpers.js';

const east = (m: number, n = 0) => ({ lat: north(n).lat, lng: HOME.lng + m / (111_195 * Math.cos((HOME.lat * Math.PI) / 180)) });
let s: Stack;
const get = async (id: string, who: Person) => (await s.call('GET', `/api/orders/${id}`, { token: who.token })).body;
const clearMap = () => s.ctx.redis.del(`${s.ctx.cfg.REDIS_PREFIX}:riders:geo`, `${s.ctx.cfg.REDIS_PREFIX}:riders:seen`);

/** The carrier has accepted one order going 2 km north. It then stands `carrierAt`, the idle rider `idleAt`. */
async function setup(carrierAt: object, idleAt: object, capacity = 2, dropoff: object = north(2000)) {
  await clearMap();
  const { riders: [carrier, idle], restaurants: [restaurant], customers: [customer] } = await s.actors(2, 1, 1, capacity);
  await s.ping(carrier);
  const first = await s.ready(customer, restaurant, { dropoff });
  expect((await s.accept(carrier, (await s.waitOffer(carrier, first.id)).offer_id)).status).toBe(200);
  await s.ping(carrier, carrierAt as any);
  await s.ping(idle, idleAt as any);
  return { carrier, idle, restaurant, customer, first };
}

describe('batching', () => {
  beforeAll(async () => {
    s = await startStack({}, 2);
  });
  afterAll(async () => {
    await s.checkInvariants();
    await s.stop();
  });

  it('gives a second order on the same route to the rider who already has the first', async () => {
    const { carrier, idle, restaurant, customer, first } = await setup(north(400), north(200));
    const second = await s.ready(customer, restaurant, { dropoff: east(300, 2000) });
    const offer = await s.waitOffer(carrier, second.id); // the idle rider is nearer, but only by 200 m
    expect(await s.offers(idle)).toEqual([]);
    expect((await s.accept(carrier, offer.offer_id)).status).toBe(200);

    const [a, b] = [await get(first.id, customer), await get(second.id, customer)];
    expect(a.batch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.batch_id).toBe(a.batch_id);

    const { stops } = (await s.call('GET', `/api/riders/${carrier.id}/route`, { token: carrier.token })).body;
    expect(stops.map((x: any) => x.type)).toEqual(['pickup', 'pickup', 'dropoff', 'dropoff']);
    expect(stops.slice(2).map((x: any) => x.order_id)).toEqual([first.id, second.id]);
    // The second customer's ETA includes the first delivery: travel plus the 2 minute handover.
    const [ta, tb] = [a, b].map((o) => o.eta.to_restaurant_seconds + o.eta.to_dropoff_seconds);
    expect(ta).toBe(stops[2].arrive_in_seconds);
    expect(tb).toBe(stops[3].arrive_in_seconds);
    expect(tb - ta).toBeGreaterThan(120);

    for (const o of [first, second]) expect((await s.move(o, 'PICKED_UP', carrier)).status).toBe(200);
    expect((await s.move(first, 'DELIVERED', carrier)).status).toBe(200);
    const left = await get(second.id, customer);
    expect(left.eta.notes).toEqual([]); // back to a direct trip
    expect((await s.move(second, 'DELIVERED', carrier)).status).toBe(200);
  });

  it.each([
    ['the drop-off is far from the first one', north(400), north(200), 2, north(-2000)],
    ['the other rider is much nearer', north(900), north(200), 2, north(2100)],
    ['the rider has no free slot', north(100), north(300), 1, north(2100)],
  ])('uses the nearest free rider when %s', async (_why, carrierAt, idleAt, capacity, dropoff) => {
    const { carrier, idle, restaurant, customer } = await setup(carrierAt, idleAt, capacity);
    const second = await s.ready(customer, restaurant, { dropoff });
    const offer = await s.waitOffer(idle, second.id);
    expect(await s.offers(carrier)).toEqual([]);
    await s.accept(idle, offer.offer_id);
    expect((await get(second.id, customer)).batch_id).toBeNull();
  });

  it('does not batch once the first order has been collected', async () => {
    const { carrier, idle, restaurant, customer, first } = await setup(north(400), north(200));
    await s.move(first, 'PICKED_UP', carrier);
    const second = await s.ready(customer, restaurant);
    await s.waitOffer(idle, second.id);
  });

  it('never puts more than two orders in a batch, even when one rider accepts several at the same moment', async () => {
    for (let round = 0; round < 8; round++) {
      await clearMap();
      const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1, 1, 1, 5);
      await s.ping(rider);
      const orders = await Promise.all(Array.from({ length: 5 }, () => s.ready(c, r)));
      const offers = await Promise.all(orders.map((o) => s.waitOffer(rider, o.id)));
      const res = await Promise.all(offers.map((o) => s.accept(rider, o.offer_id)));
      expect(res.map((x) => x.status)).toEqual([200, 200, 200, 200, 200]);
      const { rows } = await s.ctx.db.query('SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND batch_id IS NOT NULL GROUP BY batch_id', [orders.map((o) => o.id)]);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((x) => x.n === 2)).toBe(true);
    }
  });

  it('delivering or cancelling one order while the rider accepts its partner causes no deadlock', async () => {
    for (let round = 0; round < 8; round++) {
      const { carrier, restaurant, customer, first } = await setup(HOME, north(4000));
      const second = await s.ready(customer, restaurant);
      const offer = await s.waitOffer(carrier, second.id);
      const [accepted, cancelled] = await Promise.all([s.accept(carrier, offer.offer_id), s.move(first, 'CANCELLED', restaurant)]);
      expect([accepted.status, cancelled.status]).toEqual([200, 200]);
    }
  });
});

it('can be switched off', async () => {
  s = await startStack({ BATCHING_ENABLED: 'false' });
  try {
    const { idle, restaurant, customer } = await setup(north(400), north(200));
    const second = await s.ready(customer, restaurant);
    await s.waitOffer(idle, second.id);
    await sleep(50);
  } finally {
    await s.stop();
  }
});
