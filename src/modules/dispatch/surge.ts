import type { Ctx } from '../../context.js';
import type { Tx } from '../../db.js';
import { boundingBox, type LatLng } from '../../geo.js';
import { nearbyRiders } from '../riders/locations.js';

/** Fewer waiting orders than this is not a surge: the next rider to become free will handle them. */
export const SURGE_MIN_WAITING = 5;

/**
 * Asked only when no rider within the normal radius has a free slot. Then any waiting orders outnumber
 * the free riders, and the question is whether enough have piled up here to bring riders in from further away.
 */
export async function isSurge(ctx: Ctx, tx: Tx, pickup: LatLng): Promise<boolean> {
  if (!ctx.cfg.SURGE_ENABLED) return false;
  // Cheap check first: with nobody in the wider area either, there is nothing to gain.
  if (!(await nearbyRiders(ctx, pickup, 1, ctx.cfg.SURGE_RADIUS_M)).riders.length) return false;
  // Orders waiting for over 30 minutes were probably abandoned, and must not cause a surge for ever.
  const { rowCount } = await tx.query(
    `SELECT 1 FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.next_dispatch_at < 'infinity'
       AND o.ready_at > now() - interval '30 minutes'
       AND r.lat BETWEEN $1 AND $2 AND r.lng BETWEEN $3 AND $4 LIMIT $5`,
    [...boundingBox(pickup, ctx.cfg.DISPATCH_RADIUS_M), SURGE_MIN_WAITING],
  );
  return rowCount === SURGE_MIN_WAITING;
}
