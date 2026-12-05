import { z } from 'zod';

/** Thrown at startup when environment variables are invalid. Never includes values (may be secrets). */
export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n - ${issues.join('\n - ')}`);
    this.name = 'ConfigError';
  }
}

const optionalUrl = z.string().url().optional();

/**
 * Variables every service understands. Infrastructure URLs are OPTIONAL in Phase 1
 * (nothing connects to them yet); later phases make the ones they need required.
 */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: optionalUrl,
  REDIS_URL: optionalUrl,
  RABBITMQ_URL: optionalUrl,
  MINIO_ENDPOINT: optionalUrl,
  MINIO_ACCESS_KEY: z.string().min(1).optional(),
  MINIO_SECRET_KEY: z.string().min(1).optional(),
});

/** Parses `env` with `schema`; throws ConfigError listing the offending variable names (not values). */
export function parseEnv<S extends z.ZodTypeAny>(schema: S, env: NodeJS.ProcessEnv = process.env): z.infer<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  return result.data;
}

/** Base config plus a PORT that defaults to the service's own port. */
export function createServiceConfig<E extends z.ZodRawShape = {}>(env: NodeJS.ProcessEnv, defaultPort: number, extra?: E) {
  return parseEnv(
    baseEnvSchema.extend({ PORT: z.coerce.number().int().min(1).max(65535).default(defaultPort) }).extend((extra ?? {}) as E),
    env,
  );
}
