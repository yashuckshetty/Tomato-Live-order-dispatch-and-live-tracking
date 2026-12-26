/**
 * Dispatch simulator. Uses only the public API, so it runs against a local or a live server.
 *   npm run simulate -- --orders 200 --riders 100 --seconds 45
 *   BASE_URL=https://... PAYMENT_WEBHOOK_SECRET=... npm run simulate -- --orders 300 --seconds 120
 * With --db it also audits the server's database (DATABASE_URL). Exits 1 if any rule is broken.
 */
import { parseArgs } from 'node:util';
import pg from 'pg';
import {
  accept, actors, BASE, call, latencies, move, north, offersOf, percentile, ping, randomPlace, readyOrder, serverTimes, sleep, track, type Person, type Point,
} from './client.js';

const { values: args } = parseArgs({
  options: {
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '45' }, // orders are spread over this time
    db: { type: 'boolean', default: false },
  },
});
const ORDERS = Number(args.orders);
const RIDERS = Number(args.riders);
const SPREAD_MS = Number(args.seconds) * 1000;
const CAPACITY = 2;
const DEADLINE = Date.now() + SPREAD_MS + 90_000;

const city = randomPlace();
const near = (p: Point, m: number): Point => north({ lat: p.lat, lng: p.lng + ((Math.random() - 0.5) * 2 * m) / 111_195 }, (Math.random() - 0.5) * 2 * m);

const problems: string[] = [];
const problem = (text: string) => problems.push(text) <= 20 && console.log(`  PROBLEM: ${text}`);
const count = { ignored: 0, declined: 0, lateRefused: 0, theftRefused: 0, doubleTaps: 0, accepted: 0, delivered: 0 };
const owner = new Map<string, string>(); // order -> rider who accepted it
const readyAt = new Map<string, number>();
const toOffer: number[] = [];
const firstOffer = new Map<string, number>();
const dispatchTime: number[] = []; // by the server's clock only, so without any network time
const orders: { id: string; customer: Person }[] = [];
const sideWork: Promise<unknown>[] = [];
let finished = false;

console.log(`${ORDERS} orders over ${args.seconds}s, ${RIDERS} riders, capacity ${CAPACITY}, against ${BASE}`);
// Several restaurants, each about 1 km from the centre at most.
const groups = await Promise.all(Array.from({ length: 10 }, () => near(city, 1000)).map(async (at) => ({ at, ...(await actors(at, 0, 1, 2)) })));
const { riders } = await actors(city, RIDERS, 0, 0, CAPACITY);
if (riders?.length !== RIDERS) throw new Error('could not create riders: is EVAL_HOOKS_ENABLED on?');

async function runRider(rider: Person, index: number) {
  const at = { p: near(city, 1500) };
  const carrying = new Set<string>();
  const seen = new Set<string>();
  await sleep((index / RIDERS) * 5000); // spread the pings out, as real phones would
  let nextPing = 0;

  const deliver = async (orderId: string) => {
    await sleep(1000 + Math.random() * 2000);
    const up = await move(orderId, 'PICKED_UP', rider);
    if (up.status !== 200) problem(`pickup of ${orderId} failed: ${up.status}`);
    await sleep(2000 + Math.random() * 3000);
    carrying.delete(orderId); // before the request: the server may reuse the slot before we see its reply
    const down = await move(orderId, 'DELIVERED', rider);
    if (down.status !== 200) problem(`delivery of ${orderId} failed: ${down.status}`);
    else count.delivered++;
  };

  while (!finished) {
    if (Date.now() >= nextPing) {
      nextPing = Date.now() + 5000;
      at.p = near(at.p, 40); // about 30 km/h
      const res = await ping(rider, at.p);
      if (res.status !== 200) problem(`ping failed: ${res.status}`);
    }
    for (const offer of await offersOf(rider)) {
      if (seen.has(offer.offer_id)) continue;
      seen.add(offer.offer_id);
      const since = readyAt.get(offer.order_id);
      if (since) {
        firstOffer.set(offer.order_id, new Date((offer as any).expires_at).getTime() - 30_000); // the server's time of offering
        toOffer.push(Date.now() - since);
        readyAt.delete(offer.order_id); // only the first offer counts
      }
      const luck = Math.random();
      if (luck < 0.04) {
        count.ignored++;
        sideWork.push(
          sleep(31_500).then(async () => {
            const res = await accept(rider, offer.offer_id);
            if (res.status === 409) count.lateRefused++;
            else problem(`late accept returned ${res.status}`);
          }),
        );
        continue;
      }
      if (luck < 0.1) {
        count.declined++;
        await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/decline`, { token: rider.token });
        continue;
      }
      // Two taps at once, while another rider tries to steal the offer.
      const thief = riders[(index + 1) % RIDERS];
      const [a, b, stolen] = await Promise.all([accept(rider, offer.offer_id), accept(rider, offer.offer_id), accept(thief, offer.offer_id)]);
      if (stolen.status === 404) count.theftRefused++;
      else problem(`a stolen offer returned ${stolen.status}`);
      if (a.status !== 200 || b.status !== 200) {
        problem(`accept returned ${a.status} and ${b.status}`);
        continue;
      }
      count.doubleTaps++;
      count.accepted++;
      if (owner.has(offer.order_id)) problem(`order ${offer.order_id} was assigned twice`);
      owner.set(offer.order_id, rider.id);
      carrying.add(offer.order_id);
      if (carrying.size > CAPACITY) problem(`rider ${rider.id} carries ${carrying.size} orders`);
      sideWork.push(deliver(offer.order_id).catch((err) => problem(`delivery crashed: ${err}`)));
    }
    await sleep(1000);
  }
}

async function runOrder(i: number) {
  await sleep((i / ORDERS) * SPREAD_MS);
  const g = groups[i % groups.length];
  const customer = g.customers[i % g.customers.length];
  const order = await readyOrder(customer, g.restaurants[0], near(g.at, 3000));
  readyAt.set(order.id, Date.now());
  orders.push({ id: order.id, customer });
  if (i % 20 === 0) {
    const t = await track(order.id, customer.token);
    streams.push(t.done.then(() => t.events.map((e) => e.event)));
  }
}
const streams: Promise<string[]>[] = [];

const riderLoops = riders.map((r, i) => runRider(r, i).catch((err) => problem(`rider loop crashed: ${err}`)));
// The server's own view of its load, sampled every 3 seconds.
const worst: Record<string, number> = {};
const gauges = setInterval(async () => {
  const { load } = (await call('GET', '/health').catch(() => ({ body: {} }))).body;
  for (const k of ['db_waiting', 'postgres_ms', 'redis_ms', 'event_loop_p99_ms', 'memory_mb']) worst[k] = Math.max(worst[k] ?? 0, load?.[k] ?? 0);
}, 3000);
const progress = setInterval(() => console.log(`  placed ${orders.length}  accepted ${count.accepted}  delivered ${count.delivered}`), 15_000);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => runOrder(i).catch((err) => problem(`order ${i} failed: ${err.message}`))));
while (count.delivered < ORDERS && Date.now() < DEADLINE) await sleep(250);
finished = true;
clearInterval(progress);
clearInterval(gauges);
await Promise.all(riderLoops);
await Promise.all(sideWork);

// Compare what riders did with what the server says.
let stuck = 0;
for (let i = 0; i < orders.length; i += 25) {
  await Promise.all(
    orders.slice(i, i + 25).map(async ({ id, customer }) => {
      const { body } = await call('GET', `/api/orders/${id}`, { token: customer.token });
      if (body.status !== 'DELIVERED') stuck++;
      if (body.ready_at && firstOffer.has(id)) dispatchTime.push(firstOffer.get(id)! - new Date(body.ready_at).getTime());
      if (body.rider_id !== owner.get(id)) problem(`order ${id}: server says rider ${body.rider_id}, simulator says ${owner.get(id)}`);
    }),
  );
}
if (stuck) problem(`${stuck} orders were not delivered`);
const streamed = await Promise.race([Promise.all(streams), sleep(5000).then(() => null)]);
if (!streamed) problem('some tracking streams did not end');
else if (streamed.some((e) => e[0] !== 'snapshot' || !e.includes('status') || !e.includes('eta'))) problem('a tracking stream missed events');

if (args.db) {
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  const { rows } = await db.query(
    `SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'accepted' GROUP BY order_id HAVING count(*) > 1) d)::int AS orders_with_two_riders,
      (SELECT count(*) FROM riders WHERE load > capacity)::int AS riders_over_capacity,
      (SELECT count(*) FROM riders WHERE id = ANY($1) AND load <> 0)::int AS leaked_slots,
      (SELECT count(*) FROM orders WHERE id = ANY($2) AND status <> 'DELIVERED')::int AS stuck_orders`,
    [riders.map((r) => r.id), orders.map((o) => o.id)],
  );
  await db.end();
  console.log('database audit:', rows[0]);
  if (Object.values(rows[0]).some((n) => n !== 0)) problem('database audit failed');
}

console.log(`\n${JSON.stringify(count)}`);
console.log(`READY to first offer, server clock (n=${dispatchTime.length}): p50 ${percentile(dispatchTime, 0.5)} ms, p95 ${percentile(dispatchTime, 0.95)} ms, max ${percentile(dispatchTime, 1)} ms`);
console.log(`READY to first offer seen by the rider (polls every 1s, includes network): p50 ${percentile(toOffer, 0.5)} ms, p95 ${percentile(toOffer, 0.95)} ms, max ${percentile(toOffer, 1)} ms`);
console.log(`${latencies.length} requests: p50 ${percentile(latencies, 0.5)} ms, p95 ${percentile(latencies, 0.95)} ms, p99 ${percentile(latencies, 0.99)} ms`);
if (serverTimes.length) console.log(`  of which inside the server: p50 ${percentile(serverTimes, 0.5)} ms, p95 ${percentile(serverTimes, 0.95)} ms, p99 ${percentile(serverTimes, 0.99)} ms`);
console.log(`worst server gauges: ${JSON.stringify(worst)}`);
console.log(`tracking streams checked: ${streamed?.length ?? 0}`);
console.log(problems.length ? `\nFAILED: ${problems.length} problem(s)` : `\nPASSED: ${count.delivered}/${ORDERS} delivered, no double assignment, no rider over capacity, nothing stuck`);
process.exit(problems.length ? 1 : 0);
