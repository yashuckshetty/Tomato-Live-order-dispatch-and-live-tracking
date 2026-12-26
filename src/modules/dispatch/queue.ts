import { Queue, Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../../config.js';
import { connectRedis } from '../../context.js';

export type DispatchJob =
  | { type: 'wake'; riderId?: string } // an order became READY, or this rider came online or has a free slot again
  | { type: 'expire-offer'; orderId: string; offerId: string };

const NAME = 'dispatch';

/**
 * BullMQ queue. Jobs are only signals: Postgres holds the truth, so a lost job costs at most one sweep
 * interval, and a duplicated job finds nothing to do.
 */
export class DispatchQueue {
  private connection;
  private queue;
  private worker?: Worker;

  constructor(
    private cfg: Config,
    private log: FastifyBaseLogger,
  ) {
    // Fail fast when Redis is down instead of holding HTTP requests open.
    this.connection = connectRedis(cfg.REDIS_URL, log, { maxRetriesPerRequest: 2, commandTimeout: 5000 });
    this.queue = new Queue(NAME, { connection: this.connection, prefix: `${cfg.REDIS_PREFIX}:bull` });
    this.queue.on('error', (err) => log.error({ err: err.message }, 'queue error'));
  }

  /** Never throws: the caller has already committed, and the sweep recovers anything not enqueued. */
  async add(job: DispatchJob, delayMs = 0) {
    try {
      await this.queue.add(job.type, job, {
        delay: delayMs,
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: 'fixed', delay: 200 },
      });
    } catch (err) {
      this.log.error({ err: (err as Error).message, job: job.type }, 'enqueue failed, the sweep will recover it');
    }
  }

  startWorker(handle: (job: DispatchJob) => Promise<void>, concurrency = 5) {
    const connection = connectRedis(this.cfg.REDIS_URL, this.log, { maxRetriesPerRequest: null });
    this.worker = new Worker(NAME, (job) => handle(job.data as DispatchJob), {
      connection,
      concurrency,
      prefix: `${this.cfg.REDIS_PREFIX}:bull`,
    });
    this.worker.on('error', (err) => this.log.error({ err: err.message }, 'worker error'));
    this.worker.on('failed', (job, err) => this.log.error({ err: err.message, job: job?.name }, 'dispatch job failed'));
    this.worker.on('closed', () => connection.disconnect());
  }

  async close() {
    await this.worker?.close();
    await this.queue.close();
    this.connection.disconnect();
  }
}
