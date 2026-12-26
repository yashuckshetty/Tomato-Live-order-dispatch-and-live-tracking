import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startStack, type Person, type Stack } from './helpers.js';

let s: Stack;
let customer: Person, restaurant: Person;
beforeAll(async () => {
  s = await startStack();
  const a = await s.actors(0);
  customer = a.customers[0];
  restaurant = a.restaurants[0];
});
afterAll(() => s.stop());

const payment = async (id: string) =>
  (await s.ctx.db.query('SELECT payment_status, (SELECT count(*)::int FROM payment_events WHERE order_id = o.id) AS events FROM orders o WHERE id = $1', [id])).rows[0];

it('rejects forged, tampered, stale and malformed signatures and changes nothing', async () => {
  const order = await s.place(customer, restaurant);
  const event = s.paid(order);
  const now = Math.floor(Date.now() / 1000);
  const bad = await Promise.all([
    s.webhook(event, { secret: 'some-other-value' }),
    s.webhook(event, { raw: JSON.stringify(event).replace('succeeded', 'succeeded ') }),
    s.webhook(event, { t: now - 301 }),
    s.webhook(event, { t: now + 400 }),
    s.webhook(event, { header: '' }),
    s.webhook(event, { header: `t=${now}` }),
    s.webhook(event, { header: `t=${now},v1=zz` }),
    s.webhook(event, { header: `t=${now},v1=${'0'.repeat(64)}` }),
    s.call('POST', '/api/payments/webhook', { body: event }),
  ]);
  expect(bad.map((r) => r.status)).toEqual(Array(9).fill(401));
  expect(await payment(order.id)).toEqual({ payment_status: 'pending', events: 0 });
});

it('processes 20 parallel copies of one event once', async () => {
  const order = await s.place(customer, restaurant);
  const event = s.paid(order);
  const all = await Promise.all(Array.from({ length: 20 }, () => s.webhook(event)));
  expect(all.every((r) => r.status === 200)).toBe(true);
  expect(all.filter((r) => r.body.duplicate === false).length).toBe(1);
  expect(await payment(order.id)).toEqual({ payment_status: 'paid', events: 1 });
});

it('does not let one event id pay for two orders', async () => {
  const [a, b] = [await s.place(customer, restaurant), await s.place(customer, restaurant)];
  const id = randomUUID();
  const results = await Promise.all([s.webhook(s.paid(a, id)), s.webhook(s.paid(b, id))]);
  expect(results.filter((r) => r.body.duplicate === false).length).toBe(1);
  expect([(await payment(a.id)).payment_status, (await payment(b.id)).payment_status].sort()).toEqual(['paid', 'pending']);
});

it('checks the amount, the order and the event type', async () => {
  const order = await s.place(customer, restaurant);
  expect((await s.webhook(s.paid({ ...order, total: order.total - 1 }))).status).toBe(422);
  expect((await s.webhook(s.paid({ id: randomUUID(), total: 5 }))).status).toBe(404);
  expect((await s.webhook({ ...s.paid(order), type: 'payment.failed' })).body.ignored).toBe(true);
  expect((await s.webhook({ id: 'x', type: 'payment.succeeded' })).status).toBe(400);
  expect((await payment(order.id)).payment_status).toBe('pending');
});

it('marks a payment for a cancelled order for refund and never revives the order', async () => {
  const order = await s.place(customer, restaurant);
  await s.move(order, 'CANCELLED', customer);
  expect((await s.webhook(s.paid(order))).body.payment_status).toBe('refund_due');
  expect((await s.move(order, 'ACCEPTED', restaurant)).status).toBe(409);
});
