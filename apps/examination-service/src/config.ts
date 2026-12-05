import { z } from 'zod';
import { createServiceConfig } from '@parikshahub/shared';

export const SERVICE_NAME = 'examination-service';

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  createServiceConfig(env, 4002, {
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    RABBITMQ_URL: z.string().url(),
    MINIO_ENDPOINT: z.string().url(),
    MINIO_PUBLIC_ENDPOINT: z.string().url().optional(),
    MINIO_ACCESS_KEY: z.string().min(1),
    MINIO_SECRET_KEY: z.string().min(1),
    MINIO_BUCKET: z.string().default('parikshahub'),
    JWT_SECRET: z.string().min(32),
    QR_SECRET: z.string().min(16),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
    /** Scenario/demo endpoints that fabricate fictional candidates. MUST stay false in any real deployment. */
    ENABLE_DEV_ENDPOINTS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    ADMIT_LEASE_SECONDS: z.coerce.number().int().positive().default(60),
    ADMIT_BATCH_SIZE: z.coerce.number().int().positive().default(20),
    ADMIT_CONCURRENCY: z.coerce.number().int().positive().default(4),
    CONSUMER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  });
export type ExamConfig = ReturnType<typeof loadConfig>;
