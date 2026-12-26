import { distanceM, type LatLng } from '../../geo.js';

const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const SPEED_MPS = 20_000 / 3600; // 20 km/h average in city traffic
export const HANDOVER_S = 120; // parking and handing over

export const travelSeconds = (from: LatLng, to: LatLng) => Math.round((distanceM(from, to) * ROAD_FACTOR) / SPEED_MPS);
