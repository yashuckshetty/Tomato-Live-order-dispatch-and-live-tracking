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
 * The model's read-only tool. It takes no arguments and is bound to one order that was already checked to
 * belong to the caller, so nothing written in a question can make the model read someone else's order.
 * One tool rather than two, because every extra round trip uses up the provider's small free quota.
 */
export const makeTools = (ctx: Ctx, order: Order) => ({
  get_order_details: {
    description: "The customer's order: current status, payment state, ETA, whether it is late, and why",
    run: async (facts: Facts) => {
      const [eta, delay] = await Promise.all([computeEta(ctx, order), classifyDelay(ctx, order)]);
      facts.status = {
        order_id: order.id,
        status: order.status,
        meaning: describe(order.status, order.rider_id !== null),
        payment_status: order.payment_status,
        rider_assigned: order.rider_id !== null,
        eta,
      };
      facts.delay = { ...delay, explanation: EXPLAIN[delay.reason] };
      return facts;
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
  [/\b(will not|won['\u2019]t|cannot|can['\u2019]t|never) (be|get|arrive)\b/i, () => false],
  [/\bcancel/i, (f) => f.status.status === 'CANCELLED'],
  [/\b(picked[ _-]?up|collected|out for delivery|(on (the|its|their) way|heading|en route) to you)\b/i, (f) => ['PICKED_UP', 'DELIVERED'].includes(f.status.status)],
  [/\bready\b/i, (f) => f.status.status === 'READY'],
  [/\b(being prepared|preparing|cooking)\b/i, (f) => f.status.status === 'ACCEPTED'],
  [/\brefund/i, (f) => f.status.payment_status === 'refund_due'],
  [/\b(on time|on schedule|not late|no delay)\b/i, (f) => !f.delay.is_late],
  [/\brider (has been |is |was )?assigned\b/i, (f) => f.status.rider_assigned],
  // Riders are only looked for once the food is READY.
  [/\b(being assigned|assigning|(finding|looking for|searching for|waiting for) (a|another|the next|an available) rider)\b/i, (f) => f.status.status === 'READY' && !f.status.rider_assigned],
];

const NEGATED = /\b(no|not|cannot)\b|n['\u2019]t\b/i;
/** "will be delivered in 10 minutes", "once it is picked up": fine for a step that is still to come. */
const FUTURE = /\b(yet to|will|should|expected|estimated|once|until|before|when|after)\b/i;
const IS_STEP = /delivered|picked|ready|prepar/;

/** False if the text claims something untrue, or says that something true has not happened yet. */
function claimHolds(text: string, claim: RegExp, isTrue: boolean): boolean {
  for (const match of text.matchAll(new RegExp(claim, 'gi'))) {
    // Only the few words just before the claim, in the same part of the sentence, can change its meaning.
    const clause = text.slice(0, match.index).split(/[.,;:!?\n]|\b(?:and|but|because|so)\b/i).pop()!;
    const before = clause.trim().split(/\s+/).slice(-5).join(' ');
    const notYet = NEGATED.test(before) || (IS_STEP.test(claim.source) && FUTURE.test(before));
    if (notYet === isTrue) return false;
  }
  return true;
}

/**
 * Strict on purpose: a false alarm only means the customer gets the template answer. The reply must make
 * no claim that is false, and contain no number that did not come from a tool.
 * Returns what is wrong, or null if the reply can be used.
 */
export function findContradiction(text: string, facts: Required<Facts>): string | null {
  if (!text.trim()) return 'EMPTY';
  if (text.length > 700) return 'TOO_LONG';
  if (CLAIMS.some(([claim, isTrue]) => !claimHolds(text, claim, isTrue(facts)))) return 'FALSE_CLAIM';
  const allowed = new Set([facts.status.eta.eta_minutes, Math.round(facts.delay.late_by_seconds / 60)].map(String));
  const numbers = text.replaceAll(facts.status.order_id, '').match(/\d+/g) ?? [];
  return numbers.some((n) => !allowed.has(n)) ? 'UNKNOWN_NUMBER' : null;
}
