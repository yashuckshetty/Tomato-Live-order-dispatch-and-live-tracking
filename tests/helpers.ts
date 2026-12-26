import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Ctx } from '../src/context.js';
import { migrate } from '../src/db.js';
import { seedAdmin } from '../src/modules/auth/routes.js';
import { signToken } from '../src/modules/auth/tokens.js';
import { signPayload } from '../src/modules/payments/signature.js';

const PG = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:55432/tomato';
const REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:56379';
export const JWT_SECRET = 'dummy-jwt-value-for-tests-only-0123456789';
export const WEBHOOK_SECRET = 'dummy-webhook-value';
export const HOME = { lat: 12.9716, lng: 77.5946 };
/** A point this many metres north of HOME. */
export const north = (m: number) => ({ lat: HOME.lat + m / 111_195, lng: HOME.lng });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(what: string, fn: () => Promise<T | false | undefined | null>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(25);
  }
}

export interface Person {
  id: string;
  token: string;
}

/** Real server(s) on a fresh database. instances: 2 means two API servers and two dispatch workers. */
export async function startStack(env: Record<string, string> = {}, instances = 1) {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const root = new pg.Client(PG);
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG);
  url.pathname = `/${name}`;
  const cfg = loadConfig({
    DATABASE_URL: url.href,
    REDIS_URL: REDIS,
    REDIS_PREFIX: name,
    JWT_SECRET,
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    EVAL_HOOKS_ENABLED: 'true',
    LOG_LEVEL: 'error',
    DB_POOL_SIZE: '10',
    ...env,
  });
  const nodes: { app: App; ctx: Ctx }[] = [];
  for (let i = 0; i < instances; i++) nodes.push(await buildApp(cfg));
  const { app, ctx } = nodes[0];
  await migrate(ctx.db);
  await seedAdmin(ctx);
  for (const n of nodes) await n.app.ready();
  let turn = 0;

  async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const res = await nodes[turn++ % nodes.length].app.inject({
      method: method as any,
      url: path,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      payload: opts.body as any,
    });
    let body: any = res.body;
    try {
      body = res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.statusCode, body, headers: res.headers };
  }

  const actors = async (riders: number, restaurants = 1, customers = 1, rider_capacity = 2) =>
    (await call('POST', '/api/eval/actors', { body: { riders, restaurants, customers, near: HOME, rider_capacity } })).body as {
      riders: (Person & { capacity: number })[];
      restaurants: Person[];
      customers: Person[];
    };

  const place = async (customer: Person, restaurant: Person, extra: object = {}) =>
    (
      await call('POST', '/api/orders', {
        token: customer.token,
        headers: { 'idempotency-key': randomUUID() },
        body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 60.25 }], dropoff: north(2000), ...extra },
      })
    ).body;

  const webhook = (event: any, o: { secret?: string; t?: number; raw?: string; header?: string } = {}) => {
    const raw = JSON.stringify(event);
    const t = o.t ?? Math.floor(Date.now() / 1000);
    return call('POST', '/api/payments/webhook', {
      body: o.raw ?? raw,
      headers: { 'content-type': 'application/json', 'x-signature': o.header ?? `t=${t},v1=${signPayload(o.secret ?? WEBHOOK_SECRET, t, raw)}` },
    });
  };
  const paid = (order: { id: string; total: number }, id: string = randomUUID()) => ({
    id,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });

  const move = (order: { id: string }, status: string, who: Person) =>
    call('POST', `/api/orders/${order.id}/status`, { token: who.token, body: { status } });
  const ping = (rider: Person, at = HOME) => call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: at });
  const offers = async (rider: Person): Promise<{ offer_id: string; order_id: string }[]> =>
    (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers;
  const accept = (rider: Person, offerId: string) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });
  const waitOffer = (rider: Person, orderId?: string, ms?: number) =>
    until('an offer', async () => (await offers(rider)).find((o) => !orderId || o.order_id === orderId), ms);

  /** Places, pays, accepts and cooks an order. */
  const ready = async (customer: Person, restaurant: Person, extra: object = {}) => {
    const order = await place(customer, restaurant, extra);
    expect((await webhook(paid(order))).status).toBe(200);
    expect((await move(order, 'ACCEPTED', restaurant)).status).toBe(200);
    expect((await move(order, 'READY', restaurant)).status).toBe(200);
    return order;
  };

  const admin = async (): Promise<Person> => {
    const id = randomUUID();
    return { id, token: await signToken(JWT_SECRET, { id, role: 'admin' }) };
  };

  /** Must hold at any moment. Read in one statement, so the numbers come from a single snapshot. */
  const checkInvariants = async () => {
    const { rows } = await ctx.db.query(`
      SELECT
        (SELECT count(*) FROM riders WHERE load > capacity)::int AS over_capacity,
        (SELECT count(*) FROM riders r WHERE load <>
           (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'pending') +
           (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')))::int AS wrong_load,
        (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'accepted' GROUP BY order_id HAVING count(*) > 1) d)::int AS double_assigned,
        (SELECT count(*) FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'accepted' WHERE o.rider_id IS DISTINCT FROM f.rider_id)::int AS wrong_rider`);
    expect(rows[0]).toEqual({ over_capacity: 0, wrong_load: 0, double_assigned: 0, wrong_rider: 0 });
  };

  const stop = async () => {
    await Promise.all(nodes.map((n) => n.app.close()));
    await root.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await root.end();
  };

  return { app, ctx, nodes, call, actors, place, webhook, paid, move, ping, offers, accept, waitOffer, ready, admin, checkInvariants, stop };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
