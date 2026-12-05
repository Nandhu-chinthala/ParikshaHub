import { PrismaClient, Prisma } from '@prisma/client';

export type Db = PrismaClient;
export type Tx = Prisma.TransactionClient;
export { Prisma, PrismaClient };

/**
 * One PrismaClient per process. Connection pooling is controlled by the URL, e.g.
 * `?connection_limit=10&pool_timeout=10` (set per service in docker-compose / .env).
 * Each service passes ITS role's URL (svc_app, svc_exam, ...) so PostgreSQL itself blocks cross-schema access.
 */
export function createDb(url: string, log: Array<'warn' | 'error'> = ['warn', 'error']): Db {
  return new PrismaClient({ datasources: { db: { url } }, log });
}

/** Retry wrapper for serialization failures / deadlocks (P2034, 40001, 40P01) in contended transactions. */
export async function withTxRetry<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
  opts: { retries?: number; isolation?: Prisma.TransactionIsolationLevel; timeoutMs?: number } = {},
): Promise<T> {
  const { retries = 5, isolation, timeoutMs = 30_000 } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(fn, { isolationLevel: isolation, timeout: timeoutMs, maxWait: 10_000 });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const retryable = code === 'P2034' || code === '40001' || code === '40P01';
      if (!retryable || attempt >= retries) throw err;
      // short jittered pause between DB-level retries of the SAME transaction (not job scheduling)
      await new Promise((r) => setTimeout(r, 25 * 2 ** attempt + Math.random() * 25));
    }
  }
}
