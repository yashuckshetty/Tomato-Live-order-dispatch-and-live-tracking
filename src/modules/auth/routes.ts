import { randomUUID } from 'node:crypto';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { inTx } from '../../db.js';
import { badRequest, conflict, unauthorized } from '../../errors.js';
import { LatLng } from '../../geo.js';
import { clientIp, limit } from '../../rateLimit.js';
import { checkPassword, hashPassword, signToken, type Role } from './tokens.js';

const Email = z.string().trim().toLowerCase().pipe(z.email());

const Register = z
  .object({
    // 'admin' is deliberately not in this list.
    role: z.enum(['customer', 'restaurant', 'rider']),
    name: z.string().trim().min(1).max(100),
    email: Email,
    password: z.string().min(8).max(200),
    location: LatLng.optional().describe('Required for restaurants; the saved drop-off location for customers'),
    capacity: z.number().int().min(1).max(10).default(2).describe('Riders only'),
  })
  .meta({
    example: {
      role: 'customer',
      name: 'Asha',
      email: 'asha@example.com',
      password: 'a-long-password',
      location: { lat: 12.9716, lng: 77.5946 },
    },
  });

export function authRoutes(app: App, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/auth/register', { schema: { tags: ['auth'], security: [], body: Register } }, async (req, reply) => {
    const { role, name, email, password, location, capacity } = req.body;
    if (role === 'restaurant' && !location) throw badRequest('Restaurants need a location');
    const id = randomUUID();
    const hash = await hashPassword(password);
    await inTx(ctx.db, async (tx) => {
      const added = await tx.query(
        `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (email) DO NOTHING`,
        [id, role, name, email, hash, location?.lat, location?.lng],
      );
      if (!added.rowCount) throw conflict('EMAIL_TAKEN', 'This email is already registered');
      if (role === 'restaurant') {
        await tx.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1,$2,$3)', [id, location!.lat, location!.lng]);
      }
      if (role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, capacity]);
    });
    return reply.code(201).send({ id, role, token: await signToken(ctx.cfg.JWT_SECRET, { id, role }) });
  });

  r.post(
    '/api/auth/login',
    { schema: { tags: ['auth'], security: [], body: z.object({ email: Email, password: z.string().max(200) }) } },
    async (req, reply) => {
      await limit(ctx, reply, 'login', `${clientIp(req)}:${req.body.email}`); // before the costly password check
      const { rows } = await ctx.db.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email]);
      const user = rows[0] as { id: string; role: Role; password_hash: string | null } | undefined;
      if (!user?.password_hash || !(await checkPassword(req.body.password, user.password_hash))) {
        throw unauthorized('Wrong email or password');
      }
      return { id: user.id, role: user.role, token: await signToken(ctx.cfg.JWT_SECRET, user) };
    },
  );
}

/** The only way to get an admin: environment variables on the server. */
export async function seedAdmin(ctx: Ctx) {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = ctx.cfg;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  // If the email already belongs to a non-admin, nothing is changed: a stranger must not be promoted.
  await ctx.db.query(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1,'admin','Admin',$2,$3)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [randomUUID(), ADMIN_EMAIL.toLowerCase(), await hashPassword(ADMIN_PASSWORD)],
  );
}
