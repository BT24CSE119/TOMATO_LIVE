import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

function isValidUrlWithProtocols(value, protocols) {
  try {
    const u = new URL(value);
    return protocols.includes(u.protocol) && Boolean(u.hostname && u.hostname.trim().length > 0);
  } catch {
    return false;
  }
}

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGIN: z.string().trim().min(1).default('*'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z
    .string()
    .trim()
    .min(1, 'DATABASE_URL is required')
    .refine((v) => isValidUrlWithProtocols(v, ['postgresql:', 'postgres:']), {
      message: 'DATABASE_URL must be a valid postgresql:// or postgres:// URL with a hostname',
    }),
  REDIS_URL: z
    .string()
    .trim()
    .min(1, 'REDIS_URL is required')
    .default('redis://localhost:6379')
    .refine((v) => isValidUrlWithProtocols(v, ['redis:', 'rediss:']), {
      message: 'REDIS_URL must be a valid redis:// or rediss:// URL with a hostname',
    }),

  JWT_SECRET: z.string().trim().min(16, 'JWT_SECRET must be at least 16 non-whitespace characters'),
  JWT_EXPIRES_IN: z.string().trim().min(1).default('7d'),

  PAYMENT_WEBHOOK_SECRET: z.string().trim().min(1, 'PAYMENT_WEBHOOK_SECRET is required'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(86400).default(300),

  OFFER_TTL_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().finite().positive().max(200).default(10),
  AVERAGE_RIDER_SPEED_KMH: z.coerce.number().finite().positive().max(200).default(25),

  ENABLE_EVAL_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  EMBEDDED_WORKER: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  AI_PROVIDER: z.enum(['fallback', 'gemini', 'openai']).default('fallback'),
  AI_MODEL: z.string().trim().optional().default(''),
  AI_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(8000),
  GEMINI_API_KEY: z.string().optional().default(''),
  OPENAI_API_KEY: z.string().optional().default(''),
});

export function parseEnv(rawEnv = process.env) {
  return envSchema.safeParse(rawEnv);
}

const parsed = parseEnv(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export default env;
