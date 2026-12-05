import { z } from 'zod';
import { createLogger, createServiceConfig } from '@parikshahub/shared';
import { QUEUES, parsePayload } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, startOutboxRelay } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { scoreOneSheet, type Deps } from '@parikshahub/evaluation-service';

/**
 * SCORING WORKER - one message = one sheet. Scale by running more copies and/or raising SCORING_CONCURRENCY (the broker
 * prefetch). Kill it at any time: unacked messages return to the queue; `scoreOneSheet` is idempotent (UNIQUE score row +
 * counter bumped in the same transaction), so already-scored sheets are skipped and nothing is scored twice or lost.
 * Failures retry with exponential backoff and end in `scoring.dlq`.
 */
async function main() {
  const config = createServiceConfig(process.env, 0, { DATABASE_URL: z.string().url(), RABBITMQ_URL: z.string().url(), SCORING_CONCURRENCY: z.coerce.number().int().positive().default(50) });
  const logger = createLogger({ service: 'scoring-worker', level: config.LOG_LEVEL });
  const db = createDb(config.DATABASE_URL);
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  const metrics = new Metrics();
  const deps = { config: {}, logger, db, redis: null, clock: systemClock, metrics, readiness: [] } as unknown as Deps;
  const relay = startOutboxRelay({ db, schema: 'eval', broker, logger });
  await broker.consume(QUEUES['scoring']!, async (e) => {
    const p = parsePayload('rescoring.requested.v1', e.payload);
    const r = await scoreOneSheet(deps, p.workflowId, p.sheetId);
    metrics.inc(`sheets_${r}_total`);
  }, config.SCORING_CONCURRENCY);
  const stop = async () => { logger.info('shutting down'); await broker.close(); await relay.stop(); await db.$disconnect(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
