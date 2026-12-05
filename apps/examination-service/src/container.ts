import type { Logger } from 'pino';
import type { Clock } from '@parikshahub/domain';
import type { Db } from '@parikshahub/database';
import type { Metrics, ObjectStorage, Redis } from '@parikshahub/platform';
import type { ExamConfig } from './config';

export interface Deps {
  config: Pick<ExamConfig, 'JWT_SECRET' | 'QR_SECRET' | 'CORS_ORIGINS' | 'ENABLE_DEV_ENDPOINTS' | 'ADMIT_LEASE_SECONDS' | 'ADMIT_BATCH_SIZE' | 'ADMIT_CONCURRENCY'>;
  logger: Logger;
  db: Db;
  redis: Redis | null;
  storage: Pick<ObjectStorage, 'put' | 'get' | 'exists' | 'presignGet' | 'healthCheck'>;
  clock: Clock;
  metrics: Metrics;
  readiness: Array<{ name: string; check: () => Promise<void> }>;
}
