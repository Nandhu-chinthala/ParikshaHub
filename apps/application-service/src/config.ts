import { z } from 'zod';
import { createServiceConfig } from '@parikshahub/shared';

export const SERVICE_NAME = 'application-service';

/**
 * Validated runtime configuration. Infrastructure URLs are REQUIRED to run the service for real
 * (use `buildApp` with injected fakes in unit tests - see test/). Secrets come from the environment only.
 */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  createServiceConfig(env, 4001, {
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    RABBITMQ_URL: z.string().url(),
    MINIO_ENDPOINT: z.string().url(),
    MINIO_PUBLIC_ENDPOINT: z.string().url().optional(),
    MINIO_ACCESS_KEY: z.string().min(1),
    MINIO_SECRET_KEY: z.string().min(1),
    MINIO_BUCKET: z.string().default('parikshahub'),
    JWT_SECRET: z.string().min(32),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
    PAYMENT_GATEWAY_URL: z.string().url().default('http://localhost:5001'),
    PAYMENT_WEBHOOK_SECRET: z.string().min(16),
    /** Public URL the gateway calls back (reachable from the gateway container). */
    PAYMENT_CALLBACK_URL: z.string().url().default('http://localhost:4001/webhooks/payment'),
    PAYMENT_GATEWAY_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
    /** How long an unresolved PENDING payment waits before reconciliation asks the gateway. */
    RECONCILE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),
    /** Brute-force protection. Strict by default; raised in docker-compose so scenario runs can log in repeatedly. */
    LOGIN_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(10),
    REGISTER_RATE_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(20),
    CONSUMER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  });
export type AppConfig = ReturnType<typeof loadConfig>;
