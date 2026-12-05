import { z } from 'zod';
import { createLogger, createServiceConfig } from '@parikshahub/shared';
import { QUEUES, parsePayload } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, startOutboxRelay } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { handleCentreCancelled, runAllocation, type Deps } from '@parikshahub/examination-service';

/**
 * ALLOCATION WORKER - consumes `allocation.requested` and `centre.cancelled` from the `allocation` queue.
 * prefetch=1: allocation is heavy and global, so one run at a time per worker (extra workers give failover, and the
 * advisory lock inside the transaction keeps two runs from writing at once). A crash mid-run = message not acked =
 * redelivered; the pure algorithm recomputes the same answer and the transaction applies it all-or-nothing.
 */
async function main() {
  const config = createServiceConfig(process.env, 0, { DATABASE_URL: z.string().url(), RABBITMQ_URL: z.string().url(), WORKER_ID: z.string().default(`alloc-${process.pid}`) });
  const logger = createLogger({ service: 'allocation-worker', level: config.LOG_LEVEL });
  const db = createDb(config.DATABASE_URL);
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  const deps = { config: {}, logger, db, redis: null, storage: {}, clock: systemClock, metrics: new Metrics(), readiness: [] } as unknown as Deps;
  const relay = startOutboxRelay({ db, schema: 'exam', broker, logger });

  await broker.consume(QUEUES['allocation']!, async (e) => {
    const key = `${e.type}.v${e.version}`;
    if (key === 'allocation.requested.v1') {
      const p = parsePayload('allocation.requested.v1', e.payload);
      logger.info({ ...p, correlationId: e.correlationId }, 'allocation started');
      const out = await runAllocation(deps, p.examId, p.runId);
      logger.info({ ...out, runId: p.runId }, 'allocation finished');
    } else if (key === 'centre.cancelled.v1') {
      const p = parsePayload('centre.cancelled.v1', e.payload);
      logger.info({ ...p }, 'reallocating after centre cancellation');
      logger.info(await handleCentreCancelled(deps, p.examId, p.centreId), 'reallocation finished');
    }
  }, 1);

  const stop = async () => { logger.info('shutting down'); await relay.stop(); await broker.close(); await db.$disconnect(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
