import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, inTx } from '../src/db.js';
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

it('gives up on connections that went silent without closing, and works again on new ones', async () => {
  // A proxy that can freeze its open connections: nothing passes any more, but nobody is told.
  const open = new Set<Socket>();
  const target = new URL(s.ctx.cfg.DATABASE_URL);
  const proxy = createServer((client) => {
    const server = connect(Number(target.port), target.hostname);
    for (const [from, to] of [[client, server], [server, client]]) {
      open.add(from);
      from.on('data', (d) => open.has(from) && to.write(d));
      from.on('error', () => {});
    }
  }).listen(0, '127.0.0.1');
  await until('the proxy', async () => proxy.listening);
  const url = new URL(target);
  url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const db = createDb(url.href, 3);
  const both = () =>
    Promise.all([db.query('SELECT 1 AS n'), inTx(db, async (tx) => (await tx.query('SELECT 1 AS n')).rows[0].n)]);

  await both();
  open.clear(); // freeze
  const started = Date.now();
  const [read, inTransaction] = await both();
  expect([read.rows[0].n, inTransaction]).toEqual([1, 1]);
  expect(Date.now() - started).toBeLessThan(12_000);
  void db.end();
  proxy.close();
});

/** A database connection that breaks once, exactly at a COMMIT: before Postgres receives it, or before its answer comes back. */
async function breakAtCommit(where: 'before' | 'after') {
  let broken = 0;
  const target = new URL(s.ctx.cfg.DATABASE_URL);
  const proxy = createServer((client) => {
    const server = connect(Number(target.port), target.hostname);
    let dropReply = false;
    const cut = () => (client.destroy(), server.destroy());
    client.on('data', (d) => {
      if (!broken && d.includes('COMMIT')) {
        broken++;
        if (where === 'before') return cut();
        dropReply = true;
      }
      server.write(d);
    });
    server.on('data', (d) => (dropReply ? cut() : client.write(d)));
    for (const x of [client, server]) x.on('error', () => {}).on('close', cut);
  }).listen(0, '127.0.0.1');
  await until('the proxy', async () => proxy.listening);
  const url = new URL(target);
  url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const db = createDb(url.href, 3);
  return { db, broken: () => broken, close: () => (void db.end(), proxy.close()) };
}

it.each(['before', 'after'] as const)('saves a change exactly once when the connection breaks just %s COMMIT', async (where) => {
  await s.ctx.db.query('CREATE TABLE IF NOT EXISTS commit_test (place text)');
  const p = await breakAtCommit(where);
  let runs = 0;
  const result = await inTx(p.db, async (tx) => {
    runs++;
    await tx.query('INSERT INTO commit_test VALUES ($1)', [where]);
    return 'done';
  });
  expect(result).toBe('done');
  expect(p.broken()).toBe(1);
  expect(runs).toBe(where === 'before' ? 2 : 1); // run again only if Postgres did not save it
  const { rows } = await s.ctx.db.query('SELECT count(*)::int AS n FROM commit_test WHERE place = $1', [where]);
  expect(rows[0].n).toBe(1);
  p.close();
});

it('waits for a database that accepts connections but does not answer yet', async () => {
  const target = new URL(s.ctx.cfg.DATABASE_URL);
  let awake = false;
  const proxy = createServer((client) => {
    client.on('error', () => {});
    if (!awake) return; // connected, then silence
    const server = connect(Number(target.port), target.hostname);
    client.pipe(server).pipe(client);
    server.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await until('the proxy', async () => proxy.listening);
  const url = new URL(target);
  url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const db = createDb(url.href, 2);
  setTimeout(() => (awake = true), 6000);
  const res = await Promise.all([db.query('SELECT 1 AS n'), inTx(db, async (tx) => (await tx.query('SELECT 1 AS n')).rows[0].n), db.query('SELECT 1 AS n')]);
  expect(res.length).toBe(3);
  void db.end();
  proxy.close();
}, 30_000);
