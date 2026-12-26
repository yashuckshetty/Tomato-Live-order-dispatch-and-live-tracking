import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Config } from '../../config.js';
import { connectRedis } from '../../context.js';

export interface TrackingEvent {
  event: 'status' | 'location' | 'eta';
  data: Record<string, unknown>;
}
type Listener = (e: TrackingEvent) => void;

/**
 * Order events over Redis pub/sub, so a ping handled by one instance reaches a customer connected to
 * another. Each instance holds one subscriber connection however many customers are watching.
 */
export class TrackingBus {
  private sub;
  private listeners = new Map<string, Set<Listener>>();

  constructor(
    private cfg: Config,
    private log: FastifyBaseLogger,
    private redis: Redis,
  ) {
    this.sub = connectRedis(cfg.REDIS_URL, log);
    this.sub.on('message', (channel: string, message: string) => {
      const event = JSON.parse(message) as TrackingEvent;
      for (const listener of this.listeners.get(channel) ?? []) listener(event);
    });
  }

  private channel = (orderId: string) => `${this.cfg.REDIS_PREFIX}:track:${orderId}`;

  /** Never throws: the change is already committed, and open streams re-read the order regularly. */
  async publish(orderId: string, ...events: TrackingEvent[]) {
    try {
      for (const e of events) await this.redis.publish(this.channel(orderId), JSON.stringify(e));
    } catch (err) {
      this.log.error({ err: (err as Error).message }, 'publish failed');
    }
  }

  async subscribe(orderId: string, listener: Listener): Promise<() => void> {
    const channel = this.channel(orderId);
    const set = this.listeners.get(channel) ?? new Set();
    this.listeners.set(channel, set.add(listener));
    await this.sub.subscribe(channel);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  async close() {
    this.sub.disconnect();
  }
}
