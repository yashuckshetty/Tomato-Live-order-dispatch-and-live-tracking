import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;

export const signPayload = (secret: string, t: number | string, raw: Buffer | string) =>
  createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');

/** Header: "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>" */
export function verifySignature(secret: string, header: unknown, raw: Buffer, nowSeconds = Date.now() / 1000): boolean {
  if (typeof header !== 'string') return false;
  const parts = new Map(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = parts.get('t') ?? '';
  const v1 = parts.get('v1') ?? '';
  if (!/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  // The timestamp is part of the signed text, so an attacker cannot refresh an old request.
  if (Math.abs(nowSeconds - Number(t)) > TOLERANCE_SECONDS) return false;
  // Constant-time compare: response timing must not reveal how many characters were right.
  return timingSafeEqual(Buffer.from(signPayload(secret, t, raw), 'hex'), Buffer.from(v1, 'hex'));
}
