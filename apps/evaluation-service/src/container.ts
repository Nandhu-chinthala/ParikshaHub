import type { Logger } from 'pino';
import type { Clock } from '@parikshahub/domain';
import type { Db } from '@parikshahub/database';
import type { Metrics, Redis } from '@parikshahub/platform';
import type { EvalConfig } from './config';

export interface Deps {
  config: Pick<EvalConfig, 'JWT_SECRET' | 'CORS_ORIGINS'> & { RESULT_RATE_LIMIT_PER_MIN?: number };
  logger: Logger;
  db: Db;
  redis: Redis | null;
  /** Injectable clock: tests/scenarios control "the announced minute" without waiting. */
  clock: Clock;
  metrics: Metrics;
  readiness: Array<{ name: string; check: () => Promise<void> }>;
}
