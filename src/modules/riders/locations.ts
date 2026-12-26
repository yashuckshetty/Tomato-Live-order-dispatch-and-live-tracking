import type { Ctx } from '../../context.js';
import type { LatLng } from '../../geo.js';

/**
 * Rider positions live only in Redis:
 *   riders:geo    GEO set, answers "who is nearest"
 *   riders:seen   sorted set, id -> time of last ping (ms), answers "who is online"
 *   rider:<id>    hash with the exact last position
 * A ping overwrites the previous one, so memory depends on the number of riders, not of pings.
 */
const keys = (ctx: Ctx) => {
  const p = ctx.cfg.REDIS_PREFIX;
  return { geo: `${p}:riders:geo`, seen: `${p}:riders:seen`, rider: (id: string) => `${p}:rider:${id}` };
};
const cutoff = (ctx: Ctx) => Date.now() - ctx.cfg.RIDER_OFFLINE_SECONDS * 1000;

/** Returns true if the rider was offline (or never seen) before this ping. */
export async function savePing(ctx: Ctx, id: string, at: LatLng): Promise<boolean> {
  const k = keys(ctx);
  const now = Date.now();
  const res = await ctx.redis
    .multi() // one round trip, applied together
    .zscore(k.seen, id)
    .geoadd(k.geo, at.lng, at.lat, id)
    .zadd(k.seen, now, id)
    .hset(k.rider(id), { lat: at.lat, lng: at.lng, at: now })
    .expire(k.rider(id), 86_400)
    .exec();
  const failed = res?.find(([err]) => err);
  if (!res || failed) throw failed?.[0] ?? new Error('ping was not saved');
  const before = res[0][1] as string | null;
  return before === null || Number(before) < cutoff(ctx);
}

export interface RiderPosition extends LatLng {
  at: number;
  online: boolean;
}

export async function getPosition(ctx: Ctx, id: string): Promise<RiderPosition | null> {
  const h = await ctx.redis.hgetall(keys(ctx).rider(id));
  if (!h.at) return null;
  return { lat: Number(h.lat), lng: Number(h.lng), at: Number(h.at), online: Number(h.at) >= cutoff(ctx) };
}

export interface NearbyRider {
  id: string;
  distance: number;
}

/** Online riders within the radius, nearest first. `more` says the limit cut the list short. */
export async function nearbyRiders(
  ctx: Ctx, from: LatLng, limit: number, radius = ctx.cfg.DISPATCH_RADIUS_M,
): Promise<{ riders: NearbyRider[]; more: boolean }> {
  const k = keys(ctx);
  const found = (await ctx.redis.call(
    'GEOSEARCH', k.geo, 'FROMLONLAT', from.lng, from.lat, 'BYRADIUS', radius, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][];
  if (!found.length) return { riders: [], more: false };
  // Checked on every query, so a silent rider is excluded at once, even before the cleanup sweep runs.
  const seen = await ctx.redis.zmscore(k.seen, ...found.map(([id]) => id));
  const min = cutoff(ctx);
  const riders = found.filter((_, i) => Number(seen[i] ?? 0) >= min).map(([id, d]) => ({ id, distance: Number(d) }));
  return { riders, more: found.length === limit };
}

// A script, so a ping cannot land between "is this rider silent?" and the removal.
const REMOVE_SILENT = `
  local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 500)
  if #ids > 0 then
    redis.call('ZREM', KEYS[1], unpack(ids))
    redis.call('ZREM', KEYS[2], unpack(ids))
  end
  return #ids`;

export async function removeSilentRiders(ctx: Ctx): Promise<number> {
  const k = keys(ctx);
  return Number(await ctx.redis.eval(REMOVE_SILENT, 2, k.seen, k.geo, cutoff(ctx)));
}
