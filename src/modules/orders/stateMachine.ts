import type { Role } from '../auth/tokens.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** For each current status: the statuses it may move to, and who may make that move. */
const MOVES: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  // Once the food is cooked the customer can no longer cancel.
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

/** undefined means the move is illegal for everyone. */
export const whoMayMove = (from: Status, to: Status): Role[] | undefined => MOVES[from][to];
export const nextStatuses = (from: Status) => Object.keys(MOVES[from]) as Status[];
export const isFinal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';
