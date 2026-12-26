import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { north, startStack, type Person, type Stack } from './helpers.js';

let s: Stack;
let customer: Person, other: Person, restaurant: Person, rider: Person, admin: Person;

beforeAll(async () => {
  s = await startStack({ ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD: 'dummy-password-1' });
  const a = await s.actors(1, 1, 2);
  [customer, other] = a.customers;
  restaurant = a.restaurants[0];
  rider = a.riders[0];
  admin = await s.admin();
});
afterAll(() => s.stop());

const post = (body: unknown, key: string | undefined = randomUUID(), who = customer) =>
  s.call('POST', '/api/orders', { token: who.token, body, headers: key ? { 'idempotency-key': key } : {} });
const countOrders = async () => Number((await s.ctx.db.query('SELECT count(*) FROM orders')).rows[0].count);

describe('auth', () => {
  it('registers and logs in, but never as admin', async () => {
    const user = { role: 'customer', name: 'A', email: 'A@Example.com', password: 'dummy-password-2' };
    expect((await s.call('POST', '/api/auth/register', { body: user })).status).toBe(201);
    expect((await s.call('POST', '/api/auth/register', { body: user })).status).toBe(409);
    expect((await s.call('POST', '/api/auth/register', { body: { ...user, email: 'b@example.com', role: 'admin' } })).status).toBe(400);
    const login = await s.call('POST', '/api/auth/login', { body: { email: 'a@example.com', password: user.password } });
    expect(login.body.role).toBe('customer');
    expect((await s.call('POST', '/api/auth/login', { body: { email: 'a@example.com', password: 'nope' } })).status).toBe(401);
    const boss = await s.call('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: 'dummy-password-1' } });
    expect(boss.body.role).toBe('admin');
  });

  it('uses one error shape for every kind of failure', async () => {
    const order = await s.place(customer, restaurant);
    const failures = await Promise.all([
      s.call('GET', `/api/orders/${order.id}`),
      s.call('GET', `/api/orders/${order.id}`, { token: 'junk' }),
      s.call('GET', `/api/orders/${order.id}`, { token: other.token }),
      s.call('GET', `/api/orders/${randomUUID()}`, { token: customer.token }),
      s.call('GET', '/api/orders/not-a-uuid', { token: customer.token }),
      post({ restaurant_id: 5 }),
      s.call('POST', '/api/orders', { token: customer.token, body: '{bad', headers: { 'content-type': 'application/json' } }),
      post({ restaurant_id: restaurant.id, total: 5 }, randomUUID(), restaurant),
      s.call('GET', '/nope'),
    ]);
    expect(failures.map((f) => f.status)).toEqual([401, 401, 403, 404, 404, 400, 400, 403, 404]);
    for (const f of failures) expect(f.body).toEqual({ error: expect.objectContaining({ code: expect.any(String), message: expect.any(String) }) });
  });

  it('stops riders acting as another rider', async () => {
    const [second] = (await s.actors(1)).riders;
    const res = await s.call('POST', `/api/riders/${rider.id}/location`, { token: second.token, body: { lat: 1, lng: 1 } });
    expect(res.status).toBe(403);
  });
});

describe('creating orders', () => {
  it('computes the total on the server, without rounding errors', async () => {
    const res = await post({ restaurant_id: restaurant.id, items: [{ name: 'A', quantity: 3, price: 0.1 }, { name: 'B', quantity: 1, price: 99.99 }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'PLACED', payment_status: 'pending', total: 100.29 });
  });

  it('accepts a client total when prices are missing, and common field-name variants', async () => {
    expect((await post({ restaurant_id: restaurant.id, total: 250 })).body.total).toBe(250);
    expect((await post({ restaurantId: restaurant.id, items: [{ title: 'A', qty: 2, unit_price: 50 }], totalAmount: 100 })).body.total).toBe(100);
    const viaAlias = await post({ restaurant_id: restaurant.id, total: 9, delivery_location: { latitude: 12.9, longitude: 77.6 } });
    expect(viaAlias.body.dropoff).toEqual({ lat: 12.9, lng: 77.6 });
  });

  it('rejects bad money and bad coordinates, and creates nothing', async () => {
    const before = await countOrders();
    const r = { restaurant_id: restaurant.id };
    const bad = [
      r,
      { ...r, items: [{ name: 'A', quantity: 1 }] },
      { ...r, items: [{ name: 'A', quantity: 1, price: 10 }], total: 11 },
      { ...r, items: [{ name: 'A', quantity: 1, price: 10 }, { name: 'B' }], total: 5 },
      { ...r, items: [{ name: 'A', quantity: -1, price: 10 }] },
      { ...r, items: [{ name: 'A', quantity: 1, price: 0 }] },
      { ...r, total: 1.005 },
      { ...r, total: 10, dropoff: { lat: 999, lng: 1 } },
      { ...r, total: 10, dropoff: { lat: 12 } },
      { ...r, total: 10, dropoff: {} },
      { ...r, items: [{ name: 'A\u0000', quantity: 1, price: 10 }] },
      { ...r, total: 10, address: 'B\u0000' },
    ];
    for (const body of bad) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    expect((await post({ restaurant_id: randomUUID(), total: 10 })).status).toBe(404);
    expect(await countOrders()).toBe(before);
  });

  it('uses the saved location when dropoff is missing, and never invents one', async () => {
    expect((await post({ restaurant_id: restaurant.id, total: 10 })).body.dropoff).not.toBeNull();
    const reg = await s.call('POST', '/api/auth/register', { body: { role: 'customer', name: 'N', email: 'n@example.com', password: 'dummy-password-3' } });
    const order = (await post({ restaurant_id: restaurant.id, total: 10 }, randomUUID(), reg.body)).body;
    expect(order.dropoff).toBeNull();
    const { eta } = (await s.call('GET', `/api/orders/${order.id}`, { token: reg.body.token })).body;
    expect(eta.eta_minutes).toBeNull();
    expect(eta.notes.join()).toContain('drop-off location is unknown');
    expect((await post({ restaurant_id: restaurant.id, total: 10, address: '1 Main Road' })).body).toMatchObject({ dropoff: null, dropoff_address: '1 Main Road' });
  });
});

describe('idempotency', () => {
  const body = () => ({ restaurant_id: restaurant.id, items: [{ name: 'A', quantity: 1, price: 10 }], dropoff: north(500) });

  it('needs a key', async () => {
    expect((await s.call('POST', '/api/orders', { token: customer.token, body: body() })).status).toBe(400);
  });

  it('creates one order from 30 parallel identical requests', async () => {
    const before = await countOrders();
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 30 }, () => post(body(), key)));
    expect(all.every((r) => r.status === 201)).toBe(true);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => r.headers['idempotency-replayed']).length).toBe(29);
    expect(await countOrders()).toBe(before + 1);
  });

  it('returns the original response, refuses another body, and scopes keys per customer', async () => {
    const key = randomUUID();
    const first = await post(body(), key);
    expect((await post(body(), key)).body).toEqual(first.body);
    const changed = await post({ ...body(), total: 10, items: [] }, key);
    expect(changed.status).toBe(422);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const theirs = await post(body(), key, other);
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(first.body.id);
  });
});

describe('state machine', () => {
  const ALL = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
  const LEGAL: Record<string, string[]> = {
    PLACED: ['ACCEPTED', 'CANCELLED'],
    ACCEPTED: ['READY', 'CANCELLED'],
    READY: ['PICKED_UP', 'CANCELLED'],
    PICKED_UP: ['DELIVERED'],
    DELIVERED: [],
    CANCELLED: [],
  };

  it('rejects every one of the illegal transitions, even for an admin', async () => {
    const order = await s.place(customer, restaurant);
    let tried = 0;
    for (const from of ALL) {
      await s.ctx.db.query(`UPDATE orders SET status = $2, rider_id = $3, payment_status = 'paid' WHERE id = $1`, [order.id, from, rider.id]);
      for (const to of ALL.filter((x) => !LEGAL[from].includes(x))) {
        const res = await s.move(order, to, admin);
        expect([res.status, res.body.error?.code], `${from} -> ${to}`).toEqual([409, 'ILLEGAL_TRANSITION']);
        tried++;
      }
      expect((await s.ctx.db.query('SELECT status FROM orders WHERE id = $1', [order.id])).rows[0].status).toBe(from);
    }
    expect(tried).toBe(29);
  });

  it('checks the role, and that the order is paid before it is accepted', async () => {
    const order = await s.place(customer, restaurant);
    expect((await s.move(order, 'ACCEPTED', restaurant)).body.error.code).toBe('PAYMENT_REQUIRED');
    await s.webhook(s.paid(order));
    expect((await s.move(order, 'ACCEPTED', customer)).status).toBe(403);
    expect((await s.move(order, 'ACCEPTED', rider)).status).toBe(403);
    expect((await s.move(order, 'ACCEPTED', (await s.actors(0)).restaurants[0])).status).toBe(403);
    expect((await s.move(order, 'accepted', restaurant)).body.status).toBe('ACCEPTED');
    expect((await s.move(order, 'NONSENSE', restaurant)).status).toBe(400);
  });

  it('lets only one of 10 parallel identical moves win', async () => {
    const order = await s.place(customer, restaurant);
    await s.webhook(s.paid(order));
    const all = await Promise.all(Array.from({ length: 10 }, () => s.move(order, 'ACCEPTED', restaurant)));
    expect(all.map((r) => r.status).sort()).toEqual([200, ...Array(9).fill(409)]);
  });

  it('applies the cancellation rules', async () => {
    const early = await s.place(customer, restaurant);
    expect((await s.move(early, 'CANCELLED', customer)).body.status).toBe('CANCELLED');
    const cooked = await s.ready(customer, restaurant);
    expect((await s.move(cooked, 'CANCELLED', customer)).status).toBe(403);
    expect((await s.move(cooked, 'CANCELLED', restaurant)).body).toMatchObject({ status: 'CANCELLED', payment_status: 'refund_due' });
  });
});

it('documents the whole contract in OpenAPI', async () => {
  const { paths } = (await s.call('GET', '/docs/json')).body;
  for (const p of ['/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
    '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/eval/actors']) {
    expect(Object.keys(paths)).toContain(p);
  }
  expect(JSON.stringify(paths['/api/orders'])).toContain('Paneer Tikka');
});

it('accepts an action request with an empty chunked body and no content type, as an HTTP/2 proxy sends it', async () => {
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = s.app.server.address() as AddressInfo;
  const send = (payload: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        { port, method: 'POST', path: `/api/riders/${rider.id}/offers/none/accept`, headers: { authorization: `Bearer ${rider.token}`, 'transfer-encoding': 'chunked' } },
        (res) => (res.resume(), resolve(res.statusCode!)),
      );
      req.on('error', reject);
      req.end(payload);
    });
  expect(await send('')).toBe(404); // reached the handler: no such offer
  expect(await send('{broken')).toBe(400);
});

it('health reports both databases, their uptime and the queue for connections', async () => {
  const { status, body } = await s.call('GET', '/health');
  expect(status).toBe(200);
  expect(body).toMatchObject({ status: 'ok', postgres: 'up', redis: 'up', load: { db_waiting: 0 } });
  expect(body.load.postgres_uptime_s).toBeGreaterThan(0);
  expect(body.load.redis_uptime_s).toBeGreaterThan(0);
});
