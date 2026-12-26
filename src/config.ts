import { z } from 'zod';

const isOn = (v: string) => ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
const flag = z.string().default('false').transform(isOn);
const flagOnByDefault = z.string().default('true').transform((v) => v.trim() === '' || isOn(v));
/** Dashboards often save an empty string for an unset variable, so treat '' as missing. */
const optional = z.string().optional().transform((v) => v?.trim() || undefined);

const Env = z.object({
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  REDIS_PREFIX: z.string().default('tomato'),
  DB_POOL_SIZE: z.coerce.number().int().default(15),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8),
  EVAL_HOOKS_ENABLED: flag,
  RATE_LIMIT_ENABLED: flagOnByDefault,
  BATCHING_ENABLED: flagOnByDefault,
  SURGE_ENABLED: flagOnByDefault,
  ADMIN_EMAIL: optional,
  ADMIN_PASSWORD: optional,
  DISPATCH_RADIUS_M: z.coerce.number().positive().default(5000),
  SURGE_RADIUS_M: z.coerce.number().positive().default(8000),
  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().positive().default(60),
  LLM_API_KEY: optional,
  LLM_BASE_URL: z.string().default('https://api.groq.com/openai/v1'),
  /** Tried in this order. */
  LLM_MODEL: z.string().default('openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b'),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Names and reasons only: never print the values, they may be secrets.
    const why = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${why}`);
  }
  return parsed.data;
}
