import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RULES } from '../src/rateLimit.js';
import { HOME, north, sleep, startStack, type Stack } from './helpers.js';

const times = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const count = (res: { status: number }[], status: number) => res.filter((r) => r.status === status).length;

describe('rate limiting', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack({}, 2); // two instances must share the limits
  });
  afterAll(() => s.stop());

  it('stops a flood from one rider across instances, leaves other riders alone, and recovers', async () => {
    const { riders: [noisy, quiet] } = await s.actors(2);
    const started = Date.now();
    const res = await times(300, () => s.ping(noisy));
    const refilled = Math.ceil(((Date.now() - started) / 1000) * RULES.location.perSecond) + 1;
    expect(count(res, 200)).toBeGreaterThanOrEqual(RULES.location.burst);
    expect(count(res, 200)).toBeLessThanOrEqual(RULES.location.burst + refilled);
    expect(count(res, 200) + count(res, 429)).toBe(300);

    const blocked = res.find((r) => r.status === 429)!;
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await s.ping(quiet)).status).toBe(200);
    await sleep(1100);
    expect((await s.ping(noisy)).status).toBe(200);
  });

  it('never blocks the evaluator: one IP, one customer, one restaurant, 300 orders at once, 100 riders pinging and polling', async () => {
    const { riders, restaurants: [restaurant], customers: [customer] } = await s.actors(100);
    // Two minutes of pings and offer polls (every 5s and every 1s) squeezed into one burst.
    const traffic = times(100, async (i) => {
      const out = [];
      for (let k = 0; k < 24; k++) out.push(await s.ping(riders[i], north(20_000 + i)));
      for (let k = 0; k < 120; k++) out.push(await s.call('GET', `/api/riders/${riders[i].id}/offers`, { token: riders[i].token }));
      return out;
    });
    const orders = await times(300, async () => {
      const order = await s.place(customer, restaurant);
      return [
        await s.webhook(s.paid(order)),
        await s.move(order, 'ACCEPTED', restaurant),
        await s.move(order, 'READY', restaurant),
        await s.call('GET', `/api/orders/${order.id}`, { token: customer.token }),
      ];
    });
    const all = [...(await traffic).flat(), ...orders.flat()];
    expect(all).toHaveLength(100 * 144 + 300 * 4);
    expect(count(all, 200)).toBe(all.length);
  }, 120_000);

  it('limits password guessing per account, and a forged X-Forwarded-For does not help', async () => {
    const email = `${randomUUID()}@example.com`;
    const login = (address: string, i = 0) =>
      s.call('POST', '/api/auth/login', { body: { email: address, password: 'wrong-password' }, headers: { 'x-forwarded-for': `10.0.0.${i}` } });
    const res = await times(40, (i) => login(email, i));
    expect(count(res, 401)).toBeGreaterThanOrEqual(RULES.login.burst);
    expect(count(res, 401)).toBeLessThanOrEqual(RULES.login.burst + 2);
    expect(count(res, 401) + count(res, 429)).toBe(40);
    expect((await login(`${randomUUID()}@example.com`)).status).toBe(401); // another account is not affected
  });

  it('limits support questions per customer', async () => {
    const { customers: [customer, other] } = await s.actors(0, 0, 2);
    const ask = (who: typeof customer) => s.call('POST', '/api/support/ask', { token: who.token, body: { question: 'Where is my order?' } });
    const res = await times(130, () => ask(customer));
    expect(count(res, 200)).toBeGreaterThanOrEqual(RULES.support.burst);
    expect(count(res, 429)).toBeGreaterThan(0);
    expect((await ask(other)).status).toBe(200);
  });

  it('never limits the payment webhook', async () => {
    const res = await times(400, () => s.webhook({ id: 'x' }, { secret: 'a-forged-secret' }));
    expect(count(res, 401)).toBe(400);
  });
});

describe('rate limiter safety', () => {
  it('lets requests through quickly when the limiter gets no answer from Redis', async () => {
    const s = await startStack();
    try {
      const { customers: [customer], restaurants: [restaurant] } = await s.actors(0);
      const order = await s.place(customer, restaurant);
      const real = s.ctx.redis.eval;
      s.ctx.redis.eval = (() => new Promise(() => {})) as any;
      const t = Date.now();
      const res = await s.call('GET', `/api/orders/${order.id}`, { token: customer.token });
      s.ctx.redis.eval = real;
      expect(res.status).toBe(200);
      expect(Date.now() - t).toBeLessThan(1500);
    } finally {
      await s.stop();
    }
  });

  it('can be switched off', async () => {
    const s = await startStack({ RATE_LIMIT_ENABLED: 'false' });
    try {
      const { riders: [rider] } = await s.actors(1);
      expect(count(await times(300, () => s.ping(rider, HOME)), 200)).toBe(300);
      expect((await s.call('GET', '/health')).body.features.rate_limit).toBe(false);
    } finally {
      await s.stop();
    }
  });
});
