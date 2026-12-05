import { createLogger, startService } from '@parikshahub/shared';
import { QUEUES } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, createRedis, redisHealthCheck, sleep, startOutboxRelay } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { buildApp } from './app';
import { SERVICE_NAME, loadConfig } from './config';
import type { Deps } from './container';
import { handleEvalProjection } from './domain/projections';
import { buildRevision } from './domain/results';
import { advanceWorkflows } from './domain/scoring';

/**
 * API + projections + the WORKFLOW SWEEPER. The sweeper is the "coordinator" of revised key -> re-score -> re-normalise ->
 * new revision: it only reads the durable workflow rows and advances them one idempotent step at a time, so after any crash
 * (or with several instances) it simply continues from the stored state. Per-sheet scoring runs in scoring-worker processes.
 */
async function main() {
  const config = loadConfig();
  const logger = createLogger({ service: SERVICE_NAME, level: config.LOG_LEVEL, pretty: config.NODE_ENV === 'development' });
  const db = createDb(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  const deps: Deps = {
    config, logger, db, redis, clock: systemClock, metrics: new Metrics(),
    readiness: [
      { name: 'postgres', check: async () => { await db.$queryRaw`SELECT 1`; } },
      { name: 'redis', check: () => redisHealthCheck(redis) },
      { name: 'rabbitmq', check: () => broker.healthCheck() },
    ],
  };
  const relay = startOutboxRelay({ db, schema: 'eval', broker, logger });
  const project = async (e: Parameters<typeof handleEvalProjection>[1]) => { await handleEvalProjection(deps, e); };
  await broker.consume(QUEUES['eval.catalog']!, project, config.CONSUMER_CONCURRENCY);
  await broker.consume(QUEUES['scoring.projection']!, project, config.CONSUMER_CONCURRENCY);

  let running = true;
  const sweeper = (async () => {
    while (running) {
      await advanceWorkflows(deps, buildRevision).catch((err) => logger.error({ err }, 'workflow sweep failed'));
      await sleep(config.SWEEP_INTERVAL_MS);
    }
  })();
  startService({ app: buildApp(deps), port: config.PORT, logger, onShutdown: [async () => { running = false; await sweeper; }, () => relay.stop(), () => broker.close(), async () => { redis.disconnect(); }, () => db.$disconnect()] });
}
main().catch((err) => { console.error(err); process.exit(1); });
