import { randomUUID } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';
import { signPayload } from '../src/modules/payments/signature.js';

export const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
if (!SECRET) throw new Error('Set PAYMENT_WEBHOOK_SECRET to the same value as the server');

export interface Person {
  id: string;
  token: string;
}
export interface Actors {
  riders: (Person & { capacity: number })[];
  restaurants: Person[];
  customers: Person[];
}
export interface Point {
  lat: number;
  lng: number;
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const north = (p: Point, m: number): Point => ({ lat: p.lat + m / 111_195, lng: p.lng });
/** A random spot, so riders left over from an earlier run are never within range. */
export const randomPlace = (): Point => ({ lat: -50 + Math.random() * 100, lng: -170 + Math.random() * 340 });

/** At most this many requests at once. An HTTP/2 connection to a typical host allows 100. */
const MAX_IN_FLIGHT = Number(process.env.MAX_IN_FLIGHT ?? 80);
let inFlight = 0;
const waiting: (() => void)[] = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  else inFlight++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next(); // hands the slot straight over
    else inFlight--;
  }
}

/** Time from sending a request to its full reply; waiting for a slot is not included. */
export const latencies: number[] = [];
/** The part of each request spent inside the server, from its Server-Timing header. */
export const serverTimes: number[] = [];
interface CallOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}
export const call = (method: string, path: string, o: CallOptions = {}) => withSlot(() => send(method, path, o));

interface Reply {
  status: number;
  text: string;
  timing: string;
}

/**
 * All HTTPS requests share one HTTP/2 connection. Opening a TLS connection per request, hundreds in a few
 * seconds, overloads a home network and then the test measures the network instead of the server.
 */
let session: ClientHttp2Session | undefined;
function overHttp2(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  if (!session || session.closed || session.destroyed) {
    session = connect(BASE);
    session.on('error', () => session?.destroy()); // the requests on it report the error themselves
  }
  const req = session.request({ ':method': method, ':path': path, ...headers });
  return new Promise((resolve, reject) => {
    let status = 0;
    let timing = '';
    let text = '';
    req.setEncoding('utf8');
    req.setTimeout(20_000, () => req.destroy(new Error('no reply for 20s')));
    req.on('response', (h) => {
      status = Number(h[':status']);
      timing = String(h['server-timing'] ?? '');
    });
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => resolve({ status, text, timing }));
    req.on('error', reject);
    req.on('close', () => reject(new Error('connection closed'))); // no effect after 'end'
    req.end(body);
  });
}

async function overFetch(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  const res = await fetch(BASE + path, { method, headers, body, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: await res.text(), timing: res.headers.get('server-timing') ?? '' };
}

async function send(method: string, path: string, o: CallOptions) {
  const headers = {
    ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
    ...o.headers,
  };
  const raw = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
  const started = performance.now();
  const res = await (BASE.startsWith('https:') ? overHttp2 : overFetch)(method, path, headers, raw).catch((err) => {
    throw new Error(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}: ${err.cause?.code ?? err.message}`); // say why, not just "fetch failed"
  });
  latencies.push(performance.now() - started);
  const spent = /app;dur=([\d.]+)/.exec(res.timing);
  if (spent) serverTimes.push(Number(spent[1]));
  let body: any = res.text;
  try {
    body = JSON.parse(res.text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body };
}

export const actors = async (near: Point, riders: number, restaurants = 1, customers = 1, rider_capacity = 2): Promise<Actors> =>
  (await call('POST', '/api/eval/actors', { body: { riders, restaurants, customers, near, rider_capacity } })).body;

export const place = (customer: Person, restaurant: Person, dropoff: Point, key: string = randomUUID()) =>
  call('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': key },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Masala Dosa', quantity: 2, price: 80 }], dropoff },
  });

export function webhook(event: unknown, t = Math.floor(Date.now() / 1000), secret = SECRET!) {
  const raw = JSON.stringify(event);
  return call('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': `t=${t},v1=${signPayload(secret, t, raw)}` } });
}
export const paidEvent = (order: { id: string; total: number }) => ({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: order.id, amount: order.total },
});
export const move = (orderId: string, status: string, who: Person) =>
  call('POST', `/api/orders/${orderId}/status`, { token: who.token, body: { status } });
export const ping = (rider: Person, at: Point) => call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: at });
export const offersOf = async (rider: Person): Promise<{ offer_id: string; order_id: string }[]> =>
  (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers ?? [];
export const accept = (rider: Person, offerId: string) =>
  call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });

export async function readyOrder(customer: Person, restaurant: Person, dropoff: Point) {
  const order = (await place(customer, restaurant, dropoff)).body;
  for (const step of [() => webhook(paidEvent(order)), () => move(order.id, 'ACCEPTED', restaurant), () => move(order.id, 'READY', restaurant)]) {
    const res = await step();
    if (res.status !== 200) throw new Error(`setup failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return order as { id: string; total: number };
}

/** Opens the SSE stream and collects its events until it ends. */
export async function track(orderId: string, token: string) {
  const res = await fetch(`${BASE}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` } });
  const events: { event: string; data: any; at: number }[] = [];
  const done = (async () => {
    let buffer = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream()) as any) {
      const parts = (buffer += chunk).split('\n\n');
      buffer = parts.pop()!;
      for (const p of parts) {
        const m = /^event: (.+)\ndata: (.+)$/.exec(p);
        if (m) events.push({ event: m[1], data: JSON.parse(m[2]), at: Date.now() });
      }
    }
  })().catch(() => {});
  return { status: res.status, events, done };
}

export const percentile = (list: number[], p: number) => Math.round([...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * p)] ?? NaN);
