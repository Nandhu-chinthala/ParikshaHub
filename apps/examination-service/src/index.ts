import { createLogger, startService } from '@parikshahub/shared';
import { QUEUES } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, ObjectStorage, createRedis, redisHealthCheck, startOutboxRelay } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { buildApp } from './app';
import { SERVICE_NAME, loadConfig } from './config';
import type { Deps } from './container';
import { handleExamProjection } from './domain/projections';

/**
 * The API process: HTTP + outbox relay + the event projection consumer (cheap, stays near the data).
 * Heavy/slow work runs in SEPARATE worker processes (workers/allocation-worker, workers/admit-card-worker) so each can be
 * scaled, killed and restarted independently.
 */
async function main() {
  const config = loadConfig();
  const logger = createLogger({ service: SERVICE_NAME, level: config.LOG_LEVEL, pretty: config.NODE_ENV === 'development' });
  const db = createDb(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  const storage = new ObjectStorage({ endpoint: config.MINIO_ENDPOINT, publicEndpoint: config.MINIO_PUBLIC_ENDPOINT, accessKey: config.MINIO_ACCESS_KEY, secretKey: config.MINIO_SECRET_KEY, bucket: config.MINIO_BUCKET });
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  await storage.ensureBucket();
  const deps: Deps = {
    config, logger, db, redis, storage, clock: systemClock, metrics: new Metrics(),
    readiness: [
      { name: 'postgres', check: async () => { await db.$queryRaw`SELECT 1`; } },
      { name: 'redis', check: () => redisHealthCheck(redis) },
      { name: 'rabbitmq', check: () => broker.healthCheck() },
      { name: 'minio', check: () => storage.healthCheck() },
    ],
  };
  const relay = startOutboxRelay({ db, schema: 'exam', broker, logger });
  await broker.consume(QUEUES['exam.projection']!, async (e) => { await handleExamProjection(deps, e); }, config.CONSUMER_CONCURRENCY);
  startService({ app: buildApp(deps), port: config.PORT, logger, onShutdown: [() => relay.stop(), () => broker.close(), async () => { redis.disconnect(); }, () => db.$disconnect()] });
}
main().catch((err) => { console.error(err); process.exit(1); });
