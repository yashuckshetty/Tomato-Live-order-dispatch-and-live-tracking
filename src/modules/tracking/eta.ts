import type { Ctx } from '../../context.js';
import type { Order } from '../orders/service.js';
import { activeOrders } from '../riders/activeOrders.js';
import { getPosition, type RiderPosition } from '../riders/locations.js';
import { planRoute } from './route.js';
import { HANDOVER_S, travelSeconds } from './travel.js';

const FIND_RIDER_S = 300; // allowance until a rider is assigned

export interface Eta {
  is_estimate: true;
  eta_minutes: number | null;
  eta_at: string | null;
  prep_seconds: number;
  to_restaurant_seconds: number | null;
  to_dropoff_seconds: number | null;
  notes: string[];
}

/**
 * ETA = remaining prep + rider to restaurant + restaurant to drop-off + handover.
 * After pickup only "rider to drop-off + handover" is left. Without a known drop-off there is no honest
 * total, so eta_minutes is null and notes says why.
 * If two orders are delivered on one route, the stops of the other order that come first are included.
 */
export async function computeEta(ctx: Ctx, o: Order, position?: RiderPosition | null): Promise<Eta> {
  const none = { is_estimate: true as const, eta_minutes: null, eta_at: null, prep_seconds: 0, to_restaurant_seconds: null, to_dropoff_seconds: null };
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return { ...none, notes: [`order is ${o.status}`] };

  const notes: string[] = [];
  const rider = o.rider_id ? (position ?? (await getPosition(ctx, o.rider_id))) : null;
  if (rider && !rider.online) notes.push('rider location is stale');

  let prep = 0;
  if (o.status === 'PLACED') prep = o.prep_minutes * 60;
  if (o.status === 'ACCEPTED') {
    prep = Math.max(0, Math.round(o.prep_minutes * 60 - (Date.now() - new Date(o.accepted_at!).getTime()) / 1000));
  }

  const pickedUp = o.status === 'PICKED_UP';
  let toRestaurant = pickedUp ? 0 : rider ? travelSeconds(rider, o.pickup) : null;
  if (toRestaurant === null) notes.push('no rider assigned yet, 5 minutes allowed for finding one');

  const from = pickedUp && rider ? rider : o.pickup;
  let toDropoff = o.dropoff ? travelSeconds(from, o.dropoff) : null;
  if (toDropoff === null) notes.push('drop-off location is unknown, so the total cannot be estimated');

  if (rider && o.batch_id && o.dropoff) {
    const other = (await activeOrders(ctx, o.rider_id!)).filter((x) => x.batch_id === o.batch_id && x.id !== o.id);
    if (other.length) {
      const stops = planRoute(rider, [o, ...other]).filter((s) => s.order_id === o.id);
      toRestaurant = stops.find((s) => s.type === 'pickup')?.arrive_in_seconds ?? 0;
      toDropoff = stops.find((s) => s.type === 'dropoff')!.arrive_in_seconds - toRestaurant;
      notes.push('the rider is delivering two orders on one route');
    }
  }

  const total = toDropoff === null ? null : prep + (toRestaurant ?? FIND_RIDER_S) + toDropoff + HANDOVER_S;
  return {
    is_estimate: true,
    eta_minutes: total === null ? null : Math.ceil(total / 60),
    eta_at: total === null ? null : new Date(Date.now() + total * 1000).toISOString(),
    prep_seconds: prep,
    to_restaurant_seconds: toRestaurant,
    to_dropoff_seconds: toDropoff,
    notes,
  };
}
