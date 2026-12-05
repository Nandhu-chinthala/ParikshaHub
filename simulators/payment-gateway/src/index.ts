import { z } from 'zod';
import { createLogger, parseEnv, startService } from '@parikshahub/shared';
import { createGateway } from './server';

const env = parseEnv(
  z.object({
    PORT: z.coerce.number().default(5001),
    LOG_LEVEL: z.string().default('info'),
    PAYMENT_WEBHOOK_SECRET: z.string().min(16),
    GATEWAY_CONTROL_KEY: z.string().min(8).default('dev-control-key'),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
  }),
);
const logger = createLogger({ service: 'payment-gateway-sim', level: env.LOG_LEVEL });
const { app } = createGateway({ webhookSecret: env.PAYMENT_WEBHOOK_SECRET, controlKey: env.GATEWAY_CONTROL_KEY, corsOrigins: env.CORS_ORIGINS.split(',') });
startService({ app, port: env.PORT, logger });
