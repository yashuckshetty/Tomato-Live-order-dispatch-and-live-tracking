import { randomUUID } from 'node:crypto';
import type { Ctx } from '../../context.js';
import type { Tx } from '../../db.js';
import { distanceM, type LatLng } from '../../geo.js';
import type { NearbyRider } from '../riders/locations.js';

/** Two orders share a route if both the pickups and the drop-offs are close together. */
const PICKUPS_WITHIN_M = 300;
const DROPOFFS_WITHIN_M = 1500;
/** A batching rider may be only this much further away than the nearest free rider. */
const EXTRA_DISTANCE_M = 300;

export interface Trip {
  pickup: LatLng;
  dropoff: LatLng | null;
}

export const canShareRoute = (a: Trip, b: Trip) =>
  a.dropoff !== null &&
  b.dropoff !== null &&
  distanceM(a.pickup, b.pickup) <= PICKUPS_WITHIN_M &&
  distanceM(a.dropoff, b.dropoff) <= DROPOFFS_WITHIN_M;

/** Orders these riders have accepted but not collected yet, that are not part of a pair. */
async function openTrips(tx: Tx, riderIds: string[]) {
  const { rows } = await tx.query(
    `SELECT o.id, o.rider_id, r.lat, r.lng, o.dropoff_lat, o.dropoff_lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.rider_id = ANY($1) AND o.status = 'READY' AND o.batch_id IS NULL ORDER BY o.assigned_at`,
    [riderIds],
  );
  return rows.map((o) => ({
    id: o.id as string,
    riderId: o.rider_id as string,
    pickup: { lat: o.lat, lng: o.lng },
    dropoff: o.dropoff_lat === null ? null : { lat: o.dropoff_lat, lng: o.dropoff_lng },
  }));
}

/** riders: free riders, nearest first. Moves those who can add this order to their route to the front. */
export async function preferSharedRoute(ctx: Ctx, tx: Tx, riders: NearbyRider[], trip: Trip): Promise<NearbyRider[]> {
  if (!ctx.cfg.BATCHING_ENABLED || !trip.dropoff || !riders.length) return riders;
  const close = riders.filter((r) => r.distance <= riders[0].distance + EXTRA_DISTANCE_M);
  const trips = await openTrips(tx, close.map((r) => r.id));
  const sharing = new Set(trips.filter((t) => canShareRoute(t, trip)).map((t) => t.riderId));
  return [...close.filter((r) => sharing.has(r.id)), ...riders.filter((r) => !sharing.has(r.id))];
}

/**
 * Called while an accept is being saved. Joins the order with another one of this rider's, if one fits.
 * Locking the rider makes two accepts by one rider take turns, so an order cannot end up in two pairs.
 */
export async function joinBatch(ctx: Ctx, tx: Tx, orderId: string, riderId: string, trip: Trip): Promise<{ batchId: string; with: string } | null> {
  if (!ctx.cfg.BATCHING_ENABLED || !trip.dropoff) return null;
  // NO KEY UPDATE, because setting orders.rider_id already took a shared key lock on the rider: a plain FOR
  // UPDATE would wait for the other accept's shared lock while that one waits for ours.
  await tx.query('SELECT 1 FROM riders WHERE id = $1 FOR NO KEY UPDATE', [riderId]);
  for (const other of await openTrips(tx, [riderId])) {
    if (other.id === orderId || !canShareRoute(other, trip)) continue;
    const batchId = randomUUID();
    // The usual lock order is order, then rider. Here it is the other way round, so this must not wait
    // for a lock, or it could deadlock. SKIP LOCKED never waits: a busy order is simply not joined.
    const joined = await tx.query(
      `UPDATE orders SET batch_id = $2 WHERE id = (
         SELECT id FROM orders WHERE id = $1 AND rider_id = $3 AND status = 'READY' AND batch_id IS NULL FOR UPDATE SKIP LOCKED)`,
      [other.id, batchId, riderId],
    );
    if (!joined.rowCount) continue;
    await tx.query('UPDATE orders SET batch_id = $2 WHERE id = $1', [orderId, batchId]);
    return { batchId, with: other.id };
  }
  return null;
}
