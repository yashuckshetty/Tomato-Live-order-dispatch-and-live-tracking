import type { LatLng } from '../../geo.js';
import type { Order } from '../orders/service.js';
import { HANDOVER_S, travelSeconds } from './travel.js';

export interface Stop extends LatLng {
  type: 'pickup' | 'dropoff';
  order_id: string;
  /** Estimated seconds from now until arrival. */
  arrive_in_seconds: number;
}

/** All pickups, then all drop-offs, always going to the closest one next. */
export function planRoute(from: LatLng, orders: Order[]): Stop[] {
  const stops: Stop[] = [];
  let at = from;
  let clock = 0;
  const visit = (type: Stop['type'], places: { order_id: string; place: LatLng }[]) => {
    const left = [...places];
    while (left.length) {
      left.sort((a, b) => travelSeconds(at, a.place) - travelSeconds(at, b.place));
      const { order_id, place } = left.shift()!;
      clock += travelSeconds(at, place);
      stops.push({ type, order_id, lat: place.lat, lng: place.lng, arrive_in_seconds: clock });
      if (type === 'dropoff') clock += HANDOVER_S;
      at = place;
    }
  };
  visit('pickup', orders.filter((o) => o.status === 'READY').map((o) => ({ order_id: o.id, place: o.pickup })));
  visit('dropoff', orders.filter((o) => o.dropoff).map((o) => ({ order_id: o.id, place: o.dropoff! })));
  return stops;
}
