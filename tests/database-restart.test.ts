import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sleep, startStack, until, type Stack } from './helpers.js';

let s: Stack;
beforeAll(async () => void (s = await startStack()));
afterAll(() => s.stop());

it('keeps working, without errors or half-done work, while database connections are being killed', async () => {
  const { riders, restaurants, customers } = await s.actors(10, 1, 1, 5);
  await Promise.all(riders.map((r) => s.ping(r)));

  // What a database restart does to its clients: every connection ends with error 57P01.
  const killer = new pg.Client(s.ctx.cfg.DATABASE_URL);
  await killer.connect();
  let killed = 0;
  let stop = false;
  const killing = (async () => {
    while (!stop) {
      await sleep(150);
      const res = await killer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
      killed += res.rowCount!;
    }
  })();

  const statuses = new Map<number, number>();
  const count = (r: { status: number }) => void statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
  /** What a sensible client does: try again on 503. Every one of these steps is safe to repeat. */
  const persist = async (send: () => Promise<{ status: number; body: any }>) => {
    for (;;) {
      const res = await send();
      count(res);
      if (res.status !== 503) return res;
    }
  };
  const orders = await Promise.all(
    Array.from({ length: 30 }, async (_, i) => {
      await sleep(i * 60);
      const headers = { 'idempotency-key': `restart-${i}` };
      const order = (await persist(() => s.call('POST', '/api/orders', { token: customers[0].token, headers, body: { restaurant_id: restaurants[0].id, total: 100 } }))).body;
      expect((await persist(() => s.webhook(s.paid(order, `evt-${i}`)))).status).toBe(200);
      for (const status of ['ACCEPTED', 'READY']) await persist(() => s.move(order, status, restaurants[0]));
      return order;
    }),
  );
  stop = true;
  await killing;
  await killer.end();

  expect(killed).toBeGreaterThan(10);
  expect(statuses.get(500)).toBeUndefined();
  await until('every order to get an offer', async () => {
    const { rows } = await s.ctx.db.query(`SELECT count(*)::int AS n FROM offers WHERE status = 'pending'`);
    return rows[0].n === orders.length;
  });
  const { rows } = await s.ctx.db.query('SELECT count(*)::int AS n FROM orders');
  expect(rows[0].n).toBe(30); // retries created no duplicates
  await s.checkInvariants();
});
