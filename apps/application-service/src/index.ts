import { createLogger, startService } from '@parikshahub/shared';
import { QUEUES } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, ObjectStorage, createRedis, redisHealthCheck, startOutboxRelay, sleep } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { buildApp } from './app';
import { SERVICE_NAME, loadConfig } from './config';
import type { Deps } from './container';
import { HttpPaymentGateway } from './gateway';
import { handleProjectionEvent } from './domain/projections';
import { handleObjectionUpheld, processPendingRefunds } from './domain/refunds';
import { reconcileStale } from './domain/payments';

async function main() {
  const config = loadConfig();
  const logger = createLogger({ service: SERVICE_NAME, level: config.LOG_LEVEL, pretty: config.NODE_ENV === 'development' });
  const db = createDb(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  const storage = new ObjectStorage({ endpoint: config.MINIO_ENDPOINT, publicEndpoint: config.MINIO_PUBLIC_ENDPOINT, accessKey: config.MINIO_ACCESS_KEY, secretKey: config.MINIO_SECRET_KEY, bucket: config.MINIO_BUCKET });
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  await storage.ensureBucket();
  const metrics = new Metrics();

  const deps: Deps = {
    config, logger, db, redis, storage, clock: systemClock, metrics,
    gateway: new HttpPaymentGateway(config.PAYMENT_GATEWAY_URL, config.PAYMENT_WEBHOOK_SECRET, config.PAYMENT_GATEWAY_TIMEOUT_MS),
    readiness: [
      { name: 'postgres', check: async () => { await db.$queryRaw`SELECT 1`; } },
      { name: 'redis', check: () => redisHealthCheck(redis) },
      { name: 'rabbitmq', check: () => broker.healthCheck() },
      { name: 'minio', check: () => storage.healthCheck() },
    ],
  };

  const relay = startOutboxRelay({ db, schema: 'app', broker, logger });
  await broker.consume(QUEUES['app.projection']!, (e) => handleProjectionEvent(deps, e), config.CONSUMER_CONCURRENCY);
  await broker.consume(QUEUES['refunds']!, async (e) => { await handleObjectionUpheld(deps, e); await processPendingRefunds(deps); }, 5);

  // Durable-state sweepers: they act on rows in PostgreSQL, so a restart simply resumes them.
  let running = true;
  const sweeper = (async () => {
    while (running) {
      await reconcileStale(deps).catch((err) => logger.error({ err }, 'reconcile sweep failed'));
      await processPendingRefunds(deps).catch((err) => logger.error({ err }, 'refund sweep failed'));
      await sleep(5_000);
    }
  })();

  startService({
    app: buildApp(deps), port: config.PORT, logger,
    onShutdown: [
      async () => { running = false; await sweeper; },
      () => relay.stop(), () => broker.close(), async () => { redis.disconnect(); }, () => db.$disconnect(),
    ],
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
