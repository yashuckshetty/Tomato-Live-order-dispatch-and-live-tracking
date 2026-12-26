import type { Ctx } from '../../context.js';
import type { Order } from '../orders/service.js';
import type { Status } from '../orders/stateMachine.js';
import { computeEta, type Eta } from '../tracking/eta.js';
import { classifyDelay, type Delay, type DelayReason } from './delay.js';

export interface Facts {
  status?: { order_id: string; status: Status; meaning: string; payment_status: string; rider_assigned: boolean; eta: Eta };
  delay?: Delay & { explanation: string };
}

const EXPLAIN: Record<DelayReason, string> = {
  PAYMENT_PENDING: 'we have not received the payment yet, so the restaurant cannot start',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  PREP_DELAY: 'the restaurant is taking longer than planned to prepare the food',
  NO_RIDER_AVAILABLE: 'no rider was free near the restaurant',
  OFFERS_TIMED_OUT: 'riders nearby did not take the order in time, so we are asking the next one',
  RIDER_OFFLINE: 'we have lost contact with the rider for the moment',
  RIDER_SLOW: 'the rider is taking longer than expected',
  ON_TIME: 'the order is running on schedule',
  CANCELLED: 'the order was cancelled',
};

/**
 * Read-only tools. They take no arguments and are bound to one order that was already checked to belong
 * to the caller, so nothing written in a question can make the model read someone else's order.
 */
export const makeTools = (ctx: Ctx, order: Order) => ({
  get_order_status: {
    description: "Current status, payment state and ETA of the customer's order",
    run: async (facts: Facts) =>
      (facts.status = {
        order_id: order.id,
        status: order.status,
        meaning: describe(order.status, order.rider_id !== null),
        payment_status: order.payment_status,
        rider_assigned: order.rider_id !== null,
        eta: await computeEta(ctx, order),
      }),
  },
  get_delay_reason: {
    description: "Whether the customer's order is late, and why",
    run: async (facts: Facts) => {
      const delay = await classifyDelay(ctx, order);
      return (facts.delay = { ...delay, explanation: EXPLAIN[delay.reason] });
    },
  },
});
export type Tools = ReturnType<typeof makeTools>;

const DESCRIBE: Record<Status, string> = {
  PLACED: 'Your order has been placed and the restaurant has not accepted it yet.',
  ACCEPTED: 'The restaurant has accepted your order and is preparing it.',
  READY: 'Your food is ready at the restaurant.',
  PICKED_UP: 'Your order has been picked up and the rider is on the way to you.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
};

/** Also given to the model, so it does not have to guess what a status such as PLACED means. */
const describe = (status: Status, riderAssigned: boolean) =>
  status !== 'READY' ? DESCRIBE[status] : `${DESCRIBE.READY} ${riderAssigned ? 'A rider is on the way to collect it.' : 'We are finding a rider for it.'}`;

export function templateAnswer({ status, delay }: Required<Facts>): string {
  const parts = [status.meaning];
  if (status.eta.eta_minutes !== null) parts.push(`The estimated time to delivery is about ${status.eta.eta_minutes} minutes.`);
  if (delay.reason === 'ON_TIME') {
    if (status.status !== 'DELIVERED') parts.push('It is running on schedule.');
  } else if (delay.reason !== 'CANCELLED') {
    parts.push(`${delay.is_late ? 'It is late because' : 'Right now'} ${delay.explanation}.`);
  }
  return parts.join(' ');
}

/** Phrases that claim something about the order, and the statuses in which each is true. */
const CLAIMS: [RegExp, (f: Required<Facts>) => boolean][] = [
  [/\bdelivered\b/i, (f) => f.status.status === 'DELIVERED'],
  [/\bcancel/i, (f) => f.status.status === 'CANCELLED'],
  [/\b(picked[ _-]?up|collected|out for delivery|(on (the|its|their) way|heading|en route) to you)\b/i, (f) => ['PICKED_UP', 'DELIVERED'].includes(f.status.status)],
  [/\b(is|food is|now) ready\b/i, (f) => f.status.status === 'READY'],
  [/\b(being prepared|preparing|cooking)\b/i, (f) => f.status.status === 'ACCEPTED'],
  [/\brefund/i, (f) => f.status.payment_status === 'refund_due'],
  [/\b(on time|on schedule|not late|no delay)\b/i, (f) => !f.delay.is_late],
  [/\brider (has been |is |was )?assigned\b/i, (f) => f.status.rider_assigned],
  // Riders are only looked for once the food is READY.
  [/\b(being assigned|assigning|(finding|looking for|searching for|waiting for) (a|another|the next|an available) rider)\b/i, (f) => f.status.status === 'READY' && !f.status.rider_assigned],
];

/**
 * Strict on purpose: a false alarm only means the customer gets the template answer. The reply must name
 * the true situation, make no claim that is false, and contain no number that did not come from a tool.
 */
export function contradicts(text: string, facts: Required<Facts>): boolean {
  if (!text.trim() || text.length > 700) return true;
  if (CLAIMS.some(([claim, isTrue]) => claim.test(text) && !isTrue(facts))) return true;
  const allowed = new Set([facts.status.eta.eta_minutes, Math.round(facts.delay.late_by_seconds / 60)].map(String));
  const numbers = text.replaceAll(facts.status.order_id, '').match(/\d+/g) ?? [];
  return numbers.some((n) => !allowed.has(n));
}
