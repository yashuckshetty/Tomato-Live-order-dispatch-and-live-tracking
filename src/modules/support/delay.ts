import type { Ctx } from '../../context.js';
import type { Order } from '../orders/service.js';
import { getPosition } from '../riders/locations.js';
import { travelSeconds } from '../tracking/travel.js';

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_SLOW_TO_ACCEPT',
  'PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'OFFERS_TIMED_OUT',
  'RIDER_OFFLINE',
  'RIDER_SLOW',
  'ON_TIME',
  'CANCELLED',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

/** How long each stage may take, in seconds, before it counts as a delay. */
const LIMIT = { accept: 180, assign: 60, pickup: 900, deliverUnknown: 1500 };

export interface Delay {
  reason: DelayReason;
  /** True when a stage has run over its limit. False can still come with a reason: what the order is waiting for. */
  is_late: boolean;
  late_by_seconds: number;
}

/** Plain rules over order timestamps and offers. No model is involved, so ops can trust and explain it. */
export async function classifyDelay(ctx: Ctx, o: Order, now = Date.now()): Promise<Delay> {
  const time = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const secs = (from: Date | null, to: Date | null) => ((time(to) ?? now) - time(from)!) / 1000;
  const result = (reason: DelayReason, over = 0): Delay => ({ reason, is_late: over > 0, late_by_seconds: Math.max(0, Math.round(over)) });

  if (o.status === 'CANCELLED') return result('CANCELLED');
  if (o.payment_status === 'pending') return result('PAYMENT_PENDING', secs(o.created_at, null) - 300);

  // Seconds over the limit for every stage reached so far.
  const over: [DelayReason, number][] = [['RESTAURANT_SLOW_TO_ACCEPT', secs(o.paid_at, o.accepted_at) - LIMIT.accept]];
  if (o.accepted_at) over.push(['PREP_DELAY', secs(o.accepted_at, o.ready_at) - o.prep_minutes * 60]);
  let waitingForRider: DelayReason | null = null;
  if (o.ready_at) {
    const { rows } = await ctx.db.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('expired','declined')`, [o.id]);
    const reason = rows[0].n > 0 ? 'OFFERS_TIMED_OUT' : 'NO_RIDER_AVAILABLE';
    over.push([reason, secs(o.ready_at, o.assigned_at) - LIMIT.assign]);
    if (!o.rider_id && (rows[0].n > 0 || o.dispatch_note === 'NO_RIDER')) waitingForRider = reason;
  }
  if (o.assigned_at) over.push(['RIDER_SLOW', secs(o.assigned_at, o.picked_up_at) - LIMIT.pickup]);
  if (o.picked_up_at) {
    const allowed = o.dropoff ? travelSeconds(o.pickup, o.dropoff) * 1.5 + 300 : LIMIT.deliverUnknown;
    over.push(['RIDER_SLOW', secs(o.picked_up_at, o.delivered_at) - allowed]);
  }
  const [worst, seconds] = over.reduce((a, b) => (b[1] > a[1] ? b : a));

  // What blocks the order right now matters more than an earlier delay.
  if (o.rider_id && o.status !== 'DELIVERED' && !(await getPosition(ctx, o.rider_id))?.online) {
    return { ...result('RIDER_OFFLINE', seconds), is_late: true };
  }
  if (waitingForRider) return result(waitingForRider, over.find(([r]) => r === waitingForRider)![1]);
  return seconds > 0 ? result(worst, seconds) : result('ON_TIME');
}
