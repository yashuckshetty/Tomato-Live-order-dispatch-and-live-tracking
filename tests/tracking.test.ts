import { afterAll, beforeAll, expect, it } from 'vitest';
import { HOME, north, startStack, until, type Person, type Stack } from './helpers.js';

let s: Stack;
let base: string;
beforeAll(async () => {
  s = await startStack({}, 2);
  base = await s.nodes[0].app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(() => s.stop());

async function track(orderId: string, token: string) {
  const res = await fetch(`${base}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` } });
  const events: { event: string; data: any }[] = [];
  const state = { closed: false };
  void (async () => {
    let buffer = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream()) as any) {
      buffer += chunk;
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const p of parts) {
        const m = /^event: (.+)\ndata: (.+)$/.exec(p);
        if (m) events.push({ event: m[1], data: JSON.parse(m[2]) });
      }
    }
    state.closed = true;
  })();
  const has = (event: string, test: (d: any) => boolean = () => true) => until(event, async () => events.find((e) => e.event === event && test(e.data)));
  return { res, events, state, has };
}

it('streams snapshot, status, location and a shrinking ETA, then ends', async () => {
  const { riders: [rider], restaurants: [r], customers: [c] } = await s.actors(1);
  await s.ping(rider, north(-1000));
  const order = await s.ready(c, r);
  const t = await track(order.id, c.token);
  expect(t.res.headers.get('content-type')).toContain('text/event-stream');
  expect((await t.has('snapshot')).data).toMatchObject({ id: order.id, status: 'READY', total: order.total });

  await s.accept(rider, (await s.waitOffer(rider, order.id)).offer_id);
  await t.has('status', (d) => d.rider_id === rider.id);
  await s.move(order, 'PICKED_UP', rider);
  await t.has('status', (d) => d.status === 'PICKED_UP');

  const etas: number[] = [];
  for (const at of [HOME, north(1000), north(1900)]) {
    const seen = t.events.length;
    await s.ping(rider, at); // may be handled by the other server: the event still arrives through Redis
    await until('location and eta', async () => {
      const fresh = t.events.slice(seen);
      // Take the ETA that follows this ping's location, not one left over from the status change.
      const loc = fresh.findIndex((e) => e.event === 'location' && Math.abs(e.data.lat - at.lat) < 1e-9);
      const eta = loc >= 0 && fresh.slice(loc).find((e) => e.event === 'eta');
      return eta && etas.push(eta.data.to_dropoff_seconds);
    });
  }
  expect(etas[0]).toBeGreaterThan(etas[1]);
  expect(etas[1]).toBeGreaterThan(etas[2]);
  // 2 km x 1.3 road factor at 20 km/h is 468 seconds
  expect(etas[0]).toBeGreaterThan(460);
  expect(etas[0]).toBeLessThan(476);

  await s.move(order, 'DELIVERED', rider);
  await t.has('status', (d) => d.status === 'DELIVERED');
  await until('stream end', async () => t.state.closed);
});

it('allows only the customer who owns the order, or an admin', async () => {
  const { riders: [rider], restaurants: [r], customers: [c, other] } = await s.actors(1, 1, 2);
  const order = await s.place(c, r);
  const status = async (who: Person) => (await s.call('GET', `/api/orders/${order.id}/track`, { token: who.token })).status;
  expect(await status(other)).toBe(403);
  expect(await status(r)).toBe(403);
  expect(await status(rider)).toBe(403);
  expect((await s.call('GET', `/api/orders/${order.id}/track`)).status).toBe(401);
  const admin = await track(order.id, (await s.admin()).token);
  await admin.has('snapshot');
  await s.move(order, 'CANCELLED', c);
  await until('stream end', async () => admin.state.closed);
  const viaQuery = await fetch(`${base}/api/orders/${order.id}/track?token=${c.token}`);
  expect(await viaQuery.text()).toContain('"status":"CANCELLED"');
});
