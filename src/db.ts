import { readFile } from 'node:fs/promises';
import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

const RETRY_FOR_MS = 8000;
const QUERY_LIMIT_MS = 2500; // normal queries take a few milliseconds

/**
 * Nothing was executed: we could not connect, or Postgres cancelled the statement because it is stopping,
 * starting, out of connections, or over the time limit (57014). Host lookup and routing errors happen while a hosted database restarts.
 */
const NOT_EXECUTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', '57P01', '57P03', '53300', '57014'];
const notExecuted = (err: any) => NOT_EXECUTED.includes(err?.code);
/** The connection broke. Whether the last statement took effect is unknown. (57P02 and 08xxx: server crash, connection failure.) */
const connectionLost = (err: any) =>
  ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57P02'].includes(err?.code) ||
  /^08/.test(err?.code ?? '') ||
  /^Connection terminated|not queryable|^Query read timeout/.test(err?.message ?? '');
export const isDbUnavailable = (err: any) => notExecuted(err) || connectionLost(err) || /trying to connect/.test(err?.message ?? '');

/** Rides out a short database restart instead of failing the request. */
async function retrying<T>(attempt: () => Promise<T>, isSafe: (err: unknown) => boolean): Promise<T> {
  for (const end = Date.now() + RETRY_FOR_MS; ; await new Promise((r) => setTimeout(r, 300))) {
    try {
      return await attempt();
    } catch (err) {
      if (!isSafe(err) || Date.now() > end) throw err;
    }
  }
}

export function createDb(url: string, max: number): Db {
  const db = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 10_000,
    // When a hosted database goes to sleep, a connection can die without being closed. Without a limit, a
    // query on it would wait forever. Postgres stops slow statements itself; query_timeout covers silence.
    statement_timeout: QUERY_LIMIT_MS,
    query_timeout: QUERY_LIMIT_MS + 500,
    keepAlive: true,
  });
  // Without a listener, losing a connection that is in use would crash the whole process. The query that
  // was running rejects as well, so the error is still handled there.
  db.on('connect', (client) => client.on('error', () => {}));
  const query = db.query.bind(db) as (...args: unknown[]) => Promise<any>;
  db.query = ((...args: unknown[]) => {
    const readOnly = /^\s*SELECT\b/i.test(String(args[0])); // a read can always be repeated
    return retrying(() => query(...args), (err) => notExecuted(err) || (readOnly && connectionLost(err)));
  }) as typeof db.query;
  return db;
}

/**
 * Runs fn in one transaction: commit if it returns, roll back if it throws. If the connection is lost
 * before COMMIT was sent, Postgres has rolled back, so fn runs again. It must therefore only touch the
 * database. After COMMIT was sent the outcome is unknown, so that is never retried.
 */
export async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let commitSent = false;
  return retrying(
    async () => {
      const tx = await db.connect();
      let broken: Error | undefined;
      try {
        await tx.query('BEGIN');
        const result = await fn(tx);
        commitSent = true;
        await tx.query('COMMIT');
        return result;
      } catch (err) {
        // A lost connection is thrown away, not asked to roll back: Postgres does that when it ends.
        if (connectionLost(err)) broken = err as Error;
        else await tx.query('ROLLBACK').catch((e) => (broken = e));
        throw err;
      } finally {
        tx.release(broken);
      }
    },
    (err) => !commitSent && (notExecuted(err) || connectionLost(err)),
  );
}

export async function migrate(db: Db) {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await inTx(db, async (tx) => {
    // If two instances boot together, the second waits here.
    await tx.query('SELECT pg_advisory_xact_lock(727274)');
    await tx.query(sql);
  });
}
