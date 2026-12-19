import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  POSTGRES_HOST: z.string().default('localhost'),
  POSTGRES_USER: z.string().min(1, 'POSTGRES_USER is required'),
  POSTGRES_PASSWORD: z.string().min(1, 'POSTGRES_PASSWORD is required'),
  POSTGRES_DB: z.string().min(1, 'POSTGRES_DB is required'),
  POSTGRES_PORT: z.coerce.number().int().positive().default(5432),

  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'REDIS_URL must start with redis:// or rediss://')
    .default('redis://127.0.0.1:6379'),

  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET must be at least 32 characters long'),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(3600),

  // How long a seat hold lives (FR-9). Default 5 minutes.
  HOLD_SECONDS: z.coerce.number().int().positive().default(300),

  // Requests per second (FR-29, NFR-16). The IP limit is raised for
  // benchmarks (A-5). The user limit stays on.
  RATE_LIMIT_USER_PER_SECOND: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_IP_PER_SECOND: z.coerce.number().int().positive().default(100),

  MOCK_PAYMENT_URL: z.url().default('http://127.0.0.1:4000'),
  PAYMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
});

const result = envSchema.safeParse(process.env);
if (!result.success) {
  for (const issue of result.error.issues) {
    console.error(`Config error: ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = Object.freeze(result.data);
