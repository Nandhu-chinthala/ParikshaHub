import type { Logger } from 'pino';
import type { Clock } from '@parikshahub/domain';
import type { Db } from '@parikshahub/database';
import type { ObjectStorage, Redis, Metrics } from '@parikshahub/platform';
import type { AppConfig } from './config';
import type { PaymentGateway } from './gateway';

/** Everything a request handler needs, injected once. Tests pass fakes; production passes real clients. */
export interface Deps {
  config: Pick<AppConfig, 'JWT_SECRET' | 'CORS_ORIGINS' | 'PAYMENT_WEBHOOK_SECRET' | 'PAYMENT_CALLBACK_URL' | 'RECONCILE_AFTER_SECONDS'> & { LOGIN_RATE_LIMIT_PER_MIN?: number; REGISTER_RATE_LIMIT_PER_HOUR?: number };
  logger: Logger;
  db: Db;
  redis: Redis | null;
  storage: Pick<ObjectStorage, 'put' | 'presignGet' | 'healthCheck'>;
  gateway: PaymentGateway;
  clock: Clock;
  metrics: Metrics;
  readiness: Array<{ name: string; check: () => Promise<void> }>;
}
