import type { Ctx } from '../../context.js';
import { ORDER_SELECT, rowToOrder, type Order } from '../orders/service.js';

const TTL_SECONDS = 5;
const key = (ctx: Ctx, riderId: string) => `${ctx.cfg.REDIS_PREFIX}:rider:${riderId}:active`;

/**
 * Orders a rider is carrying, needed on every ping to know which customers to notify. Cached in Redis so
 * pings do not hit Postgres. The cache is dropped on every change, and the short TTL bounds any mistake.
 */
export async function activeOrders(ctx: Ctx, riderId: string): Promise<Order[]> {
  const cached = await ctx.redis.get(key(ctx, riderId));
  if (cached) return JSON.parse(cached);
  const { rows } = await ctx.db.query(`${ORDER_SELECT} WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP')`, [riderId]);
  const orders = rows.map(rowToOrder);
  await ctx.redis.set(key(ctx, riderId), JSON.stringify(orders), 'EX', TTL_SECONDS);
  return orders;
}

export const forgetActiveOrders = (ctx: Ctx, riderId: string) =>
  ctx.redis.del(key(ctx, riderId)).catch((err) => ctx.log.error({ err: err.message }, 'cache delete failed'));
