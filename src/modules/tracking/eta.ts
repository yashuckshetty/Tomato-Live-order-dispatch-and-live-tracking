import type { Ctx } from '../../context.js';
import { distanceM, type LatLng } from '../../geo.js';
import type { Order } from '../orders/service.js';
import { getPosition, type RiderPosition } from '../riders/locations.js';

const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const SPEED_MPS = 20_000 / 3600; // 20 km/h average in city traffic
const HANDOVER_S = 120; // parking and handing over
const FIND_RIDER_S = 300; // allowance until a rider is assigned

export const travelSeconds = (from: LatLng, to: LatLng) => Math.round((distanceM(from, to) * ROAD_FACTOR) / SPEED_MPS);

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
  const toRestaurant = pickedUp ? 0 : rider ? travelSeconds(rider, o.pickup) : null;
  if (toRestaurant === null) notes.push('no rider assigned yet, 5 minutes allowed for finding one');

  const from = pickedUp && rider ? rider : o.pickup;
  const toDropoff = o.dropoff ? travelSeconds(from, o.dropoff) : null;
  if (toDropoff === null) notes.push('drop-off location is unknown, so the total cannot be estimated');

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
