import { z } from 'zod';
import { createServiceConfig } from '@parikshahub/shared';

export const SERVICE_NAME = 'evaluation-service';

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  createServiceConfig(env, 4003, {
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    RABBITMQ_URL: z.string().url(),
    JWT_SECRET: z.string().min(32),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
    /** Result lookups per candidate per minute. Strict by default; raised only for the load test. */
    RESULT_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(60),
    SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(2000),
    CONSUMER_CONCURRENCY: z.coerce.number().int().positive().default(20),
    SCORING_CONCURRENCY: z.coerce.number().int().positive().default(50),
  });
export type EvalConfig = ReturnType<typeof loadConfig>;
