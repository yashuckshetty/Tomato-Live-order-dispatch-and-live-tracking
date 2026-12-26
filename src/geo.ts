import { z } from 'zod';

/** Redis GEO only supports latitudes within ±85.05112878. */
export const Lat = z.number().min(-85.05112878).max(85.05112878);
export const Lng = z.number().min(-180).max(180);
export const LatLng = z.object({ lat: Lat, lng: Lng });
export type LatLng = z.infer<typeof LatLng>;

/** Straight-line distance in metres (haversine). */
export function distanceM(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** [south, north, west, east] of a box around a point. Rough but quick; used to narrow down a search. */
export function boundingBox(at: LatLng, metres: number): [number, number, number, number] {
  const lat = metres / 111_195;
  const lng = lat / Math.max(0.01, Math.cos((at.lat * Math.PI) / 180));
  return [at.lat - lat, at.lat + lat, at.lng - lng, at.lng + lng];
}

/** Accepts lat/latitude and lng/lon/long/longitude. Returns the input unchanged if it is not an object. */
export function normalizeLatLng(v: any): any {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const { latitude, lon, long, longitude, ...rest } = v;
  return { ...rest, lat: v.lat ?? latitude, lng: v.lng ?? lon ?? long ?? longitude };
}
