import { z } from 'zod';
import { createLogger, parseEnv, startService } from '@parikshahub/shared';
import { createVendor, type VendorConfig } from './vendor';

/** Shared entry for both vendors; behaviour comes from env so one image serves both containers. */
const env = parseEnv(z.object({
  VENDOR_NAME: z.enum(['sms', 'whatsapp']),
  PORT: z.coerce.number().default(5002),
  LOG_LEVEL: z.string().default('info'),
  GATEWAY_CONTROL_KEY: z.string().min(8).default('dev-control-key'),
  VENDOR_RATE_LIMIT_PER_SEC: z.coerce.number().int().optional(),
  VENDOR_DROP_PERCENT: z.coerce.number().optional(),
  VENDOR_DELIVER_DELAY_MS: z.coerce.number().int().optional(),
}));
// SMS: 100 msg/s limit, ~2 % silent loss, quick delivery. WhatsApp: no loss, but receipts arrive late.
const defaults: Partial<VendorConfig> = env.VENDOR_NAME === 'sms'
  ? { rateLimitPerSec: 100, dropPercent: 2, deliverDelayMs: 1500 }
  : { rateLimitPerSec: 0, dropPercent: 0, deliverDelayMs: 4000 };
if (env.VENDOR_RATE_LIMIT_PER_SEC !== undefined) defaults.rateLimitPerSec = env.VENDOR_RATE_LIMIT_PER_SEC;
if (env.VENDOR_DROP_PERCENT !== undefined) defaults.dropPercent = env.VENDOR_DROP_PERCENT;
if (env.VENDOR_DELIVER_DELAY_MS !== undefined) defaults.deliverDelayMs = env.VENDOR_DELIVER_DELAY_MS;
const logger = createLogger({ service: `${env.VENDOR_NAME}-vendor-sim`, level: env.LOG_LEVEL });
startService({ app: createVendor(env.VENDOR_NAME, defaults, env.GATEWAY_CONTROL_KEY).app, port: env.PORT, logger });
