import { z } from 'zod';

// Load backend/.env when present (local dev). Real env vars always win.
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().default('postgres://ems:ems@localhost:5433/ems'),

  JWT_ACCESS_SECRET: z.string().min(16).default('dev-access-secret-change-me-please'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(7),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // 32-byte key (hex or any string, it is hashed) used to encrypt SNMP secrets at rest
  APP_ENCRYPTION_KEY: z.string().min(16).default('dev-encryption-key-change-me-please'),

  CORS_ORIGIN: z.string().default('http://localhost:3000'),

  ADMIN_EMAIL: z.string().email().default('admin@ems.local'),
  ADMIN_PASSWORD: z.string().min(8).default('Admin@12345'),

  POLL_INTERVAL_SECONDS: z.coerce.number().min(10).default(60),
  POLL_CONCURRENCY: z.coerce.number().min(1).default(16),
  METRICS_RETENTION_DAYS: z.coerce.number().min(1).default(30),
  SNMP_TIMEOUT_MS: z.coerce.number().default(1500),
  SNMP_RETRIES: z.coerce.number().default(1),
  DISCOVERY_CONCURRENCY: z.coerce.number().min(1).default(64),
  DISCOVERY_MAX_HOSTS: z.coerce.number().default(4096),

  RUN_MIGRATIONS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  ENABLE_POLLER: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  ENABLE_BACKGROUND_DISCOVERY: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  LOG_LEVEL: z.string().default('info'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

if (config.NODE_ENV === 'production') {
  for (const key of ['JWT_ACCESS_SECRET', 'APP_ENCRYPTION_KEY'] as const) {
    if (config[key].startsWith('dev-')) {
      console.warn(`[security] ${key} is using the development default. Set it in production.`);
    }
  }
}
