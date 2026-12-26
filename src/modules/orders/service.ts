import { randomUUID } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { inTx, type Db, type Tx } from '../../db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../errors.js';
import type { LatLng } from '../../geo.js';
import type { Actor } from '../auth/tokens.js';
import { cancelPendingOffer, releaseSlot } from '../dispatch/slots.js';
import { forgetActiveOrders } from '../riders/activeOrders.js';
import { computeEta } from '../tracking/eta.js';
import { payableTotal, requestHash, type CreateOrder } from './input.js';
import { nextStatuses, whoMayMove, type Status } from './stateMachine.js';

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  /** Shared by two orders delivered on one route. */
  batch_id: string | null;
  status: Status;
  payment_status: 'pending' | 'paid' | 'refund_due';
  total: number;
  items: unknown[];
  dropoff: LatLng | null;
  dropoff_address: string | null;
  pickup: LatLng;
  prep_minutes: number;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  dispatch_note: 'NO_RIDER' | 'ALL_TRIED' | null;
}

export const ORDER_SELECT = `SELECT o.*, r.lat AS pickup_lat, r.lng AS pickup_lng, r.prep_minutes
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

export function rowToOrder(row: any): Order {
  const { pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ...rest } = row;
  return {
    ...rest,
    total: Number(row.total), // Postgres returns numeric as text
    pickup: { lat: pickup_lat, lng: pickup_lng },
    dropoff: dropoff_lat === null ? null : { lat: dropoff_lat, lng: dropoff_lng },
  };
}

const isUuid = (s: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);

/** With lock = true the order row stays locked until the transaction ends. */
export async function loadOrder(db: Db | Tx, id: string, lock = false): Promise<Order> {
  if (!isUuid(id)) throw notFound('Order');
  const { rows } = await db.query(`${ORDER_SELECT} WHERE o.id = $1 ${lock ? 'FOR UPDATE OF o' : ''}`, [id]);
  if (!rows[0]) throw notFound('Order');
  return rowToOrder(rows[0]);
}

export function assertOwner(order: Order, actor: Actor) {
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id, admin: actor.id }[actor.role];
  if (owner !== actor.id) throw forbidden('This order is not yours');
}

export const addEvent = (tx: Db | Tx, orderId: string, type: string, actor: { role: string; id?: string }, data: object = {}) =>
  tx.query('INSERT INTO order_events (order_id, type, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5)', [
    orderId,
    type,
    actor.role,
    actor.id ?? null,
    data,
  ]);

/** The JSON clients see. */
export const publicOrder = ({ dispatch_note, prep_minutes, ...o }: Order) => {
  const { next_dispatch_at, dispatch_round, ...visible } = o as any;
  return visible as Omit<Order, 'dispatch_note' | 'prep_minutes'>;
};

export async function createOrder(ctx: Ctx, customer: Actor, key: string, body: CreateOrder) {
  const total = payableTotal(body);
  const { dropoff } = body;
  if (dropoff && (dropoff.lat === undefined) !== (dropoff.lng === undefined)) throw badRequest('dropoff needs both lat and lng');
  if (dropoff && dropoff.lat === undefined && !dropoff.address) throw badRequest('dropoff needs lat and lng, or an address');
  const hash = requestHash(body);

  return inTx(ctx.db, async (tx) => {
    // Claim the key first. A parallel request with the same key waits on this insert until we commit.
    const claimed = await tx.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash, response) VALUES ($1,$2,$3,'null') ON CONFLICT DO NOTHING`,
      [customer.id, key, hash],
    );
    if (!claimed.rowCount) {
      const { rows } = await tx.query('SELECT request_hash, response FROM idempotency_keys WHERE customer_id = $1 AND key = $2', [
        customer.id,
        key,
      ]);
      if (rows[0].request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different body');
      }
      return { order: rows[0].response, replayed: true };
    }

    const found = await tx.query(
      'SELECT r.id AS restaurant, u.lat, u.lng FROM users u LEFT JOIN restaurants r ON r.id = $2 WHERE u.id = $1',
      [customer.id, body.restaurant_id],
    );
    if (!found.rows[0]?.restaurant) throw notFound('Restaurant');
    // An address without coordinates must not be paired with the saved location: they may be different places.
    const at = dropoff ? dropoff : found.rows[0];

    const id = randomUUID();
    await tx.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, total, items, dropoff_lat, dropoff_lng, dropoff_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, customer.id, body.restaurant_id, total, JSON.stringify(body.items), at.lat ?? null, at.lng ?? null, dropoff?.address ?? null],
    );
    await addEvent(tx, id, 'PLACED', customer);
    const order = publicOrder(await loadOrder(tx, id));
    await tx.query('UPDATE idempotency_keys SET response = $3 WHERE customer_id = $1 AND key = $2', [customer.id, key, JSON.stringify(order)]);
    return { order, replayed: false };
  });
}

/** Tells everyone watching the order what changed. Call only after the change is committed. */
export async function announce(ctx: Ctx, order: Order) {
  if (order.rider_id) await forgetActiveOrders(ctx, order.rider_id);
  await ctx.bus.publish(
    order.id,
    { event: 'status', data: { order_id: order.id, status: order.status, rider_id: order.rider_id, at: new Date().toISOString() } },
    { event: 'eta', data: { order_id: order.id, ...(await computeEta(ctx, order)) } },
  );
}

const TIMESTAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export async function moveOrder(ctx: Ctx, id: string, to: Status, actor: Actor): Promise<Order> {
  const { order, freedRider } = await inTx(ctx.db, async (tx) => {
    // Everything below happens under the order's row lock, so two moves can never interleave.
    const o = await loadOrder(tx, id, true);
    assertOwner(o, actor);
    const allowed = whoMayMove(o.status, to);
    if (!allowed) {
      throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${o.status} to ${to}`, { allowed: nextStatuses(o.status) });
    }
    if (!allowed.includes(actor.role)) throw forbidden(`Only ${allowed.join(' or ')} can move an order from ${o.status} to ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'paid') throw conflict('PAYMENT_REQUIRED', 'This order has not been paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    await tx.query(
      `UPDATE orders SET status = $2, ${TIMESTAMP[to]} = clock_timestamp(),
         next_dispatch_at = CASE WHEN $2 = 'READY' THEN clock_timestamp() ELSE 'infinity' END,
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'paid' THEN 'refund_due' ELSE payment_status END
       WHERE id = $1`,
      [id, to],
    );
    let freedRider: string | undefined;
    if (to === 'CANCELLED') freedRider = await cancelPendingOffer(tx, id);
    if ((to === 'CANCELLED' || to === 'DELIVERED') && o.rider_id) {
      await releaseSlot(tx, o.rider_id);
      freedRider = o.rider_id;
    }
    await addEvent(tx, id, to, actor);
    return { order: await loadOrder(tx, id), freedRider };
  });

  await announce(ctx, order);
  // The request only signals. The worker finds the rider.
  if (to === 'READY' || freedRider) await ctx.queue.add({ type: 'wake', riderId: freedRider });
  return order;
}
