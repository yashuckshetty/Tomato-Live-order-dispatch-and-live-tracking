import type { Ctx } from '../../context.js';
import { removeSilentRiders } from '../riders/locations.js';
import type { DispatchJob } from './queue.js';
import { dispatchWaiting, expireOffer, expireOverdueOffers, retryOrdersNear } from './service.js';

const SWEEP_MS = 1000;

export function startDispatch(ctx: Ctx): () => Promise<void> {
  ctx.queue.startWorker(async (job: DispatchJob) => {
    if (job.type === 'expire-offer' && !(await expireOffer(ctx, job.orderId, job.offerId))) return;
    if (job.type === 'wake' && job.riderId) await retryOrdersNear(ctx, job.riderId);
    await dispatchWaiting(ctx);
  });

  // The safety net. If Redis loses its jobs or the process dies between commit and enqueue, this finds
  // the work in Postgres. A plain timer, because a schedule stored in Redis would be lost with Redis.
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const step = (name: string, fn: () => Promise<unknown>) =>
    fn().catch((err) => ctx.log.error({ err: err.message, step: name }, 'sweep step failed'));
  const sweep = async () => {
    await step('expire', () => expireOverdueOffers(ctx));
    await step('dispatch', () => dispatchWaiting(ctx));
    await step('offline', () => removeSilentRiders(ctx));
    ctx.lastSweepAt = Date.now();
  };
  const loop = () => {
    if (stopped) return;
    running = sweep();
    running.finally(() => setTimeout(loop, SWEEP_MS).unref());
  };
  setTimeout(loop, SWEEP_MS).unref();

  return async () => {
    stopped = true;
    await running;
  };
}
