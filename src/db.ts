import { readFile } from 'node:fs/promises';
import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

const RETRY_FOR_MS = 12_000;
const QUERY_LIMIT_MS = 2500; // normal queries take a few milliseconds

/**
 * Nothing was executed: we could not connect, or Postgres cancelled the statement because it is stopping,
 * starting, out of connections, or over the time limit (57014). Host lookup and routing errors happen while a hosted database restarts.
 */
const NOT_EXECUTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', '57P01', '57P03', '53300', '57014'];
const notExecuted = (err: any) => NOT_EXECUTED.includes(err?.code) || /exceeded when trying to connect/.test(err?.message ?? '');
/** The connection broke. Whether the last statement took effect is unknown. (57P02 and 08xxx: server crash, connection failure.) */
const connectionLost = (err: any) =>
  ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57P02'].includes(err?.code) ||
  /^08/.test(err?.code ?? '') ||
  /^Connection terminated|not queryable|^Query read timeout/.test(err?.message ?? '');
export const isDbUnavailable = (err: any) => err instanceof OutcomeUnknown || notExecuted(err) || connectionLost(err);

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
    connectionTimeoutMillis: 4000, // then the request tries again, see retrying()
    // When a hosted database goes to sleep, a connection can die without being closed. Without a limit, a
    // query on it would wait forever. Postgres stops slow statements itself; query_timeout covers silence.
    statement_timeout: QUERY_LIMIT_MS,
    query_timeout: QUERY_LIMIT_MS + 500,
    // The other side of the same problem: Postgres must not keep the locks of a client that vanished.
    idle_in_transaction_session_timeout: 5000,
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
 * database. If it is lost during COMMIT, we ask Postgres afterwards whether the transaction was saved.
 */
export async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return retrying(
    async () => {
      const tx = await db.connect();
      let broken: Error | undefined;
      try {
        await tx.query('BEGIN');
        const result = await fn(tx);
        const { rows } = await tx.query('SELECT pg_current_xact_id_if_assigned()::text AS id'); // null if nothing was written
        try {
          await tx.query('COMMIT');
        } catch (err) {
          if (!isDbUnavailable(err)) throw err;
          broken = err as Error;
          if (!rows[0].id || !(await wasCommitted(db, rows[0].id))) throw err; // not saved, so it is safe to run again
        }
        return result;
      } catch (err) {
        // A lost connection is thrown away, not asked to roll back: Postgres does that when it ends.
        if (connectionLost(err)) broken = err as Error;
        else if (!broken) await tx.query('ROLLBACK').catch((e) => (broken = e));
        throw err;
      } finally {
        tx.release(broken);
      }
    },
    (err) => isDbUnavailable(err) && !(err instanceof OutcomeUnknown),
  );
}

class OutcomeUnknown extends Error {
  code = 'COMMIT_OUTCOME_UNKNOWN';
}

/** Asks over a new connection what became of a transaction. The old session may need a moment to end. */
async function wasCommitted(db: Db, id: string): Promise<boolean> {
  try {
    for (const end = Date.now() + RETRY_FOR_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
      const status = (await db.query('SELECT pg_xact_status($1::xid8) AS status', [id])).rows[0].status;
      if (status === 'committed') return true;
      if (status === 'aborted') return false;
    }
  } catch {
    /* still unreachable */
  }
  throw new OutcomeUnknown('The database went away while saving');
}

export async function migrate(db: Db) {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await inTx(db, async (tx) => {
    // If two instances boot together, the second waits here.
    await tx.query('SELECT pg_advisory_xact_lock(727274)');
    await tx.query(sql);
  });
}
