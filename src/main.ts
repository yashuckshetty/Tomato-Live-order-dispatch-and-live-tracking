import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db.js';
import { seedAdmin } from './modules/auth/routes.js';

const cfg = loadConfig();
const { app, ctx } = await buildApp(cfg);
await migrate(ctx.db);
await seedAdmin(ctx);
await app.listen({ port: cfg.PORT, host: '::' }); // '::' accepts IPv4 and IPv6

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => app.close().then(() => process.exit(0)));
}
