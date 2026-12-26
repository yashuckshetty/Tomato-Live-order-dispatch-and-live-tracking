import { readFile } from 'node:fs/promises';
import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createDb(url: string, max: number): Db {
  return new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 10_000 });
}

/** Runs fn in one transaction: commit if it returns, roll back if it throws. */
export async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch((e) => (broken = e));
    throw err;
  } finally {
    tx.release(broken); // a connection that could not roll back is thrown away
  }
}

export async function migrate(db: Db) {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await inTx(db, async (tx) => {
    // If two instances boot together, the second waits here.
    await tx.query('SELECT pg_advisory_xact_lock(727274)');
    await tx.query(sql);
  });
}
