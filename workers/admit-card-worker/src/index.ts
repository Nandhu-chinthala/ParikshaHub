import { z } from 'zod';
import { createLogger, createServiceConfig } from '@parikshahub/shared';
import { createDb } from '@parikshahub/database';
import { Broker, Metrics, ObjectStorage, sleep, startOutboxRelay } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { processAdmitCardBatch, type Deps } from '@parikshahub/examination-service';

/**
 * ADMIT-CARD WORKER - pulls leased batches from the durable job table (see decision 0003). Run as many copies as you
 * like: `docker compose up -d --scale admit-card-worker=4`. Kill one at any time: its leases expire and others finish its jobs.
 */
async function main() {
  const config = createServiceConfig(process.env, 0, {
    DATABASE_URL: z.string().url(), RABBITMQ_URL: z.string().url(),
    MINIO_ENDPOINT: z.string().url(), MINIO_ACCESS_KEY: z.string(), MINIO_SECRET_KEY: z.string(), MINIO_BUCKET: z.string().default('parikshahub'),
    QR_SECRET: z.string().min(16),
    ADMIT_LEASE_SECONDS: z.coerce.number().int().positive().default(60), ADMIT_BATCH_SIZE: z.coerce.number().int().positive().default(20), ADMIT_CONCURRENCY: z.coerce.number().int().positive().default(4),
    WORKER_ID: z.string().default(`card-${process.pid}-${Math.random().toString(36).slice(2, 6)}`),
  });
  const logger = createLogger({ service: 'admit-card-worker', level: config.LOG_LEVEL });
  const db = createDb(config.DATABASE_URL);
  const storage = new ObjectStorage({ endpoint: config.MINIO_ENDPOINT, accessKey: config.MINIO_ACCESS_KEY, secretKey: config.MINIO_SECRET_KEY, bucket: config.MINIO_BUCKET });
  await storage.ensureBucket();
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  const metrics = new Metrics();
  const deps = { config, logger, db, redis: null, storage, clock: systemClock, metrics, readiness: [] } as unknown as Deps;
  const relay = startOutboxRelay({ db, schema: 'exam', broker, logger });

  let running = true;
  const loop = (async () => {
    logger.info({ workerId: config.WORKER_ID }, 'admit card worker started');
    while (running) {
      try {
        const n = await processAdmitCardBatch(deps, config.WORKER_ID);
        if (n > 0) logger.info({ processed: n, workerId: config.WORKER_ID }, 'batch done');
        else await sleep(500);
      } catch (err) { logger.error({ err }, 'batch failed'); await sleep(2000); }
    }
  })();
  const stop = async () => { running = false; await loop; await relay.stop(); await broker.close(); await db.$disconnect(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
