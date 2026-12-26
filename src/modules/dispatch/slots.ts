import type { Tx } from '../../db.js';

/**
 * A rider's `load` counts pending offers plus carried orders. Lock order everywhere: order first, then
 * rider. Because no transaction takes them the other way round, they cannot deadlock.
 */

/** Takes one slot if there is room. One conditional UPDATE, so two workers cannot both take the last slot. */
export async function reserveSlot(tx: Tx, riderId: string): Promise<boolean> {
  const res = await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
  return res.rowCount === 1;
}

export const releaseSlot = (tx: Tx, riderId: string) => tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);

/** The caller must hold the order lock. Returns the rider whose slot was freed, if any. */
export async function cancelPendingOffer(tx: Tx, orderId: string): Promise<string | undefined> {
  const { rows } = await tx.query(
    `UPDATE offers SET status = 'cancelled', responded_at = clock_timestamp() WHERE order_id = $1 AND status = 'pending' RETURNING rider_id`,
    [orderId],
  );
  if (rows[0]) await releaseSlot(tx, rows[0].rider_id);
  return rows[0]?.rider_id;
}
