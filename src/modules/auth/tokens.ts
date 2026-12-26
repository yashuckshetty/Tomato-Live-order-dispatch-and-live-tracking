import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { forbidden, unauthorized } from '../../errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  id: string;
  role: Role;
}
const ROLES: readonly string[] = ['customer', 'restaurant', 'rider', 'admin'];

const key = (secret: string) => new TextEncoder().encode(secret);

export function signToken(secret: string, actor: Actor): Promise<string> {
  return new SignJWT({ role: actor.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(actor.id)
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(key(secret));
}

export async function verifyToken(secret: string, token: string): Promise<Actor> {
  try {
    // Pinning the algorithm stops "alg: none" style tricks.
    const { payload } = await jwtVerify(token, key(secret), { algorithms: ['HS256'] });
    if (typeof payload.sub === 'string' && ROLES.includes(payload.role as string)) {
      return { id: payload.sub, role: payload.role as Role };
    }
  } catch {
    /* expired, forged and malformed tokens all get the same answer */
  }
  throw unauthorized();
}

declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor;
  }
}

/** Route guard: requires a valid token and, if roles are given, one of those roles. */
export function requireRole(secret: string, ...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const header = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    req.actor = await verifyToken(secret, header?.[1] ?? '');
    if (roles.length && !roles.includes(req.actor.role)) {
      throw forbidden(`This needs role: ${roles.join(' or ')}`);
    }
  };
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
