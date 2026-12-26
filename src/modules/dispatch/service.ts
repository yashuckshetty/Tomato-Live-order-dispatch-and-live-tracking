import { randomUUID } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { inTx, type Tx } from '../../db.js';
import { conflict, notFound } from '../../errors.js';
import { boundingBox } from '../../geo.js';
import { addEvent, announce, loadOrder, type Order } from '../orders/service.js';
import { getPosition, nearbyRiders, type NearbyRider } from '../riders/locations.js';
import { joinBatch, preferSharedRoute, type Trip } from './batching.js';
import { releaseSlot, reserveSlot } from './slots.js';
import { isSurge } from './surge.js';

const RETRY_ALL_TRIED_SECONDS = 5;
const SYSTEM = { role: 'system' };

/**
 * Gives every waiting order an offer if a rider is free. Safe to run in any number of workers at once.
 * Orders with a real chance go first, oldest first: new ones, and ones whose situation just changed.
 * Orders that found no rider last time (NO_RIDER) come after them, once each per pass, so that a pile of
 * hopeless orders cannot hold up the rest.
 */
export async function dispatchWaiting(ctx: Ctx) {
  // As text: a JavaScript date would lose the microseconds.
  const { rows } = await ctx.db.query('SELECT clock_timestamp()::text AS now');
  for (let i = 0; i < 1000; i++) {
    if (!(await dispatchNext(ctx, rows[0].now))) return;
  }
}

/**
 * A rider has just become available, so the oldest orders waiting near them get their turn now. This is
 * also what stops a new order from overtaking one that has been waiting there.
 */
export async function retryOrdersNear(ctx: Ctx, riderId: string) {
  const at = await getPosition(ctx, riderId);
  if (!at?.online) return;
  // A box is enough here: dispatch itself measures the exact distance.
  await ctx.db.query(
    `UPDATE orders SET next_dispatch_at = clock_timestamp(), dispatch_note = NULL WHERE id IN (
       SELECT o.id FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.dispatch_note = 'NO_RIDER'
         AND r.lat BETWEEN $1 AND $2 AND r.lng BETWEEN $3 AND $4
       ORDER BY o.ready_at, o.id LIMIT 20 FOR UPDATE OF o SKIP LOCKED)`,
    boundingBox(at, ctx.cfg.DISPATCH_RADIUS_M),
  );
}

/** Handles one order in one transaction. Returns false when no order is due. */
async function dispatchNext(ctx: Ctx, passStart: string): Promise<boolean> {
  const result = await inTx(ctx.db, async (tx) => {
    // SKIP LOCKED: a row another worker is handling is passed over, so no order is handled twice at once.
    const { rows } = await tx.query(
      `SELECT o.id, o.dispatch_round, r.lat, r.lng, o.dropoff_lat, o.dropoff_lng, extract(epoch FROM clock_timestamp() - o.ready_at)::float AS waited
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.next_dispatch_at <= clock_timestamp()
         AND (o.dispatch_note IS DISTINCT FROM 'NO_RIDER' OR o.next_dispatch_at <= $1::timestamptz)
       ORDER BY (o.dispatch_note IS NOT DISTINCT FROM 'NO_RIDER'), o.ready_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
      [passStart],
    );
    const order = rows[0];
    if (!order) return null;

    const trip: Trip = {
      pickup: { lat: order.lat, lng: order.lng },
      dropoff: order.dropoff_lat === null ? null : { lat: order.dropoff_lat, lng: order.dropoff_lng },
    };
    let pick = await reserveNearest(ctx, tx, order.id, order.dispatch_round, trip, ctx.cfg.DISPATCH_RADIUS_M);
    if (!pick.rider && !pick.allTried && (await isSurge(ctx, tx, trip.pickup))) {
      pick = await reserveNearest(ctx, tx, order.id, order.dispatch_round, trip, ctx.cfg.SURGE_RADIUS_M);
    }
    if (!pick.rider) {
      // Nobody can take it now. retryOrdersNear brings it back when a rider becomes available; this timer only
      // covers riders who drive into range, so it can slow down from 2s to 30s as the order gets older.
      const backoff = Math.min(30, Math.max(2, order.waited / 10));
      const [note, wait, round] = pick.allTried
        ? ['ALL_TRIED', RETRY_ALL_TRIED_SECONDS, order.dispatch_round + 1]
        : ['NO_RIDER', backoff, order.dispatch_round];
      await tx.query(
        `UPDATE orders SET dispatch_note = $2, dispatch_round = $3, next_dispatch_at = clock_timestamp() + make_interval(secs => $4) WHERE id = $1`,
        [order.id, note, round, wait],
      );
      return { offer: null };
    }

    const offer = { id: randomUUID(), orderId: order.id as string };
    // The unique index one_pending_offer_per_order would reject a second open offer.
    await tx.query(
      `INSERT INTO offers (id, order_id, rider_id, round, distance_m, expires_at)
       VALUES ($1,$2,$3,$4,$5, clock_timestamp() + make_interval(secs => $6))`,
      [offer.id, order.id, pick.rider.id, order.dispatch_round, Math.round(pick.rider.distance), ctx.cfg.OFFER_TTL_SECONDS],
    );
    await tx.query(`UPDATE orders SET next_dispatch_at = 'infinity', dispatch_note = NULL WHERE id = $1`, [order.id]);
    await addEvent(tx, order.id, 'OFFERED', SYSTEM, { offer_id: offer.id, rider_id: pick.rider.id });
    return { offer };
  });

  if (!result) return false;
  if (result.offer) {
    const { id: offerId, orderId } = result.offer;
    await ctx.queue.add({ type: 'expire-offer', orderId, offerId }, ctx.cfg.OFFER_TTL_SECONDS * 1000 + 50);
  }
  return true;
}

/**
 * Finds the nearest online rider with a free slot who has not had this order in this round, and takes the
 * slot. A rider who can add the order to their route goes first, if almost as near.
 */
async function reserveNearest(
  ctx: Ctx, tx: Tx, orderId: string, round: number, trip: Trip, radius: number,
): Promise<{ rider: NearbyRider | null; allTried: boolean }> {
  const { rows } = await tx.query('SELECT rider_id FROM offers WHERE order_id = $1 AND round = $2', [orderId, round]);
  const tried = new Set(rows.map((r) => r.rider_id));

  let skippedTried = false;
  // Look at the nearest 100 first; widen only if they are all busy.
  for (const limit of [100, 1000, 10_000]) {
    const { riders, more } = await nearbyRiders(ctx, trip.pickup, limit, radius);
    const free = await tx.query('SELECT id FROM riders WHERE id = ANY($1) AND load < capacity', [riders.map((r) => r.id)]);
    const isFree = new Set(free.rows.map((r) => r.id));
    const available = riders.filter((r) => isFree.has(r.id));
    const candidates = available.filter((r) => !tried.has(r.id));
    if (candidates.length < available.length) skippedTried = true;
    for (const rider of await preferSharedRoute(ctx, tx, candidates, trip)) {
      // Another worker may have taken the slot since the SELECT; then this is false and we try the next rider.
      if (await reserveSlot(tx, rider.id)) return { rider, allTried: false };
    }
    if (!more) break;
  }
  return { rider: null, allTried: skippedTried };
}

export async function pendingOffers(ctx: Ctx, riderId: string) {
  const { rows } = await ctx.db.query(
    `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.expires_at, r.lat, r.lng
     FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.id = o.restaurant_id
     WHERE f.rider_id = $1 AND f.status = 'pending' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map(({ lat, lng, ...offer }) => ({ ...offer, surge: offer.distance_m > ctx.cfg.DISPATCH_RADIUS_M, pickup: { lat, lng } }));
}

const OFFER_CLOSED: Record<string, [string, string]> = {
  expired: ['OFFER_EXPIRED', 'This offer has expired and the order has moved on'],
  declined: ['OFFER_DECLINED', 'You already declined this offer'],
  cancelled: ['OFFER_CANCELLED', 'The order was cancelled'],
};

/** Locks the order, then the offer, and returns the offer as it is once both locks are held. */
async function lockOffer(tx: Tx, riderId: string, offerId: string) {
  // Compared as text, so an id that is not a UUID is simply not found.
  const ref = await tx.query('SELECT order_id FROM offers WHERE id::text = $1 AND rider_id = $2', [offerId.toLowerCase(), riderId]);
  if (!ref.rows[0]) throw notFound('Offer');
  const order = await loadOrder(tx, ref.rows[0].order_id, true);
  // clock_timestamp() is the real time now. now() would be the time the transaction began, which may be
  // from before a long wait for the lock, and could let a late accept through.
  const { rows } = await tx.query('SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
  return { order, status: rows[0].status as string, late: rows[0].late as boolean };
}

export async function acceptOffer(ctx: Ctx, riderId: string, offerId: string): Promise<Order> {
  const { order, isNew } = await inTx(ctx.db, async (tx) => {
    const { order, status, late } = await lockOffer(tx, riderId, offerId);
    if (status === 'accepted') return { order, isNew: false }; // the rider's app retried
    if (status !== 'pending' || late) {
      const [code, message] = OFFER_CLOSED[status] ?? OFFER_CLOSED.expired;
      throw conflict(code, message);
    }
    if (order.status !== 'READY' || order.rider_id) throw conflict('ORDER_UNAVAILABLE', 'This order can no longer be accepted');

    // The slot was reserved when the offer was made, so load does not change here.
    await tx.query(`UPDATE offers SET status = 'accepted', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await tx.query('UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1', [order.id, riderId]);
    await addEvent(tx, order.id, 'ASSIGNED', { role: 'rider', id: riderId }, { offer_id: offerId });
    const batch = await joinBatch(ctx, tx, order.id, riderId, order);
    if (batch) await addEvent(tx, order.id, 'BATCHED', SYSTEM, { batch_id: batch.batchId, with_order_id: batch.with });
    return { order: await loadOrder(tx, order.id), isNew: true };
  });
  if (isNew) await announce(ctx, order);
  return order;
}

export async function declineOffer(ctx: Ctx, riderId: string, offerId: string) {
  await inTx(ctx.db, async (tx) => {
    const { order, status, late } = await lockOffer(tx, riderId, offerId);
    if (status === 'declined') return;
    if (status === 'accepted') throw conflict('OFFER_ACCEPTED', 'You already accepted this offer');
    if (status !== 'pending' || late) throw conflict(...(OFFER_CLOSED[status] ?? OFFER_CLOSED.expired));
    await closeOffer(tx, order.id, offerId, riderId, 'declined');
  });
  await ctx.queue.add({ type: 'wake', riderId });
}

/** Ends a pending offer without an accept: frees the slot and makes the order due for the next rider. */
async function closeOffer(tx: Tx, orderId: string, offerId: string, riderId: string, status: 'declined' | 'expired') {
  await tx.query('UPDATE offers SET status = $2, responded_at = clock_timestamp() WHERE id = $1', [offerId, status]);
  await releaseSlot(tx, riderId);
  await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [orderId]);
  await addEvent(tx, orderId, `OFFER_${status.toUpperCase()}`, SYSTEM, { offer_id: offerId, rider_id: riderId });
}

/** Does nothing if the offer was already answered or is not due yet. */
export async function expireOffer(ctx: Ctx, orderId: string, offerId: string): Promise<boolean> {
  const riderId = await inTx(ctx.db, async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const { rows } = await tx.query(
      `SELECT rider_id FROM offers WHERE id = $1 AND status = 'pending' AND expires_at <= clock_timestamp() FOR UPDATE`,
      [offerId],
    );
    if (!rows[0]) return null;
    await closeOffer(tx, orderId, offerId, rows[0].rider_id, 'expired');
    return rows[0].rider_id as string;
  });
  if (riderId) await retryOrdersNear(ctx, riderId);
  return riderId !== null;
}

export async function expireOverdueOffers(ctx: Ctx) {
  const { rows } = await ctx.db.query(
    `SELECT id, order_id FROM offers WHERE status = 'pending' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 200`,
  );
  for (const o of rows) await expireOffer(ctx, o.order_id, o.id);
}
