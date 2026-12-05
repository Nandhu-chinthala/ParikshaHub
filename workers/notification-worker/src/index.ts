import { z } from 'zod';
import { createLogger, createServiceApp, createServiceConfig } from '@parikshahub/shared';
import { QUEUES } from '@parikshahub/event-contracts';
import { createDb } from '@parikshahub/database';
import { Broker, sleep, startOutboxRelay } from '@parikshahub/platform';
import { startService } from '@parikshahub/shared';
import { NotificationEngine } from './engine';

/**
 * NOTIFICATION WORKER: event consumer + rate-limited sender loops (SMS, WhatsApp) + receipt reconciler + a tiny ops API
 * (/stats, /invariants) on :4004. All durable state is in PostgreSQL (schema notify), so it can be killed and restarted at any time.
 */
async function main() {
  const config = createServiceConfig(process.env, 4004, {
    DATABASE_URL: z.string().url(), RABBITMQ_URL: z.string().url(),
    SMS_VENDOR_URL: z.string().url().default('http://sms-vendor:5002'),
    WHATSAPP_VENDOR_URL: z.string().url().default('http://whatsapp-vendor:5003'),
    SMS_RATE_PER_SEC: z.coerce.number().int().positive().default(90),
    SMS_RECEIPT_DEADLINE_MS: z.coerce.number().int().positive().default(12_000),
    WHATSAPP_RECEIPT_DEADLINE_MS: z.coerce.number().int().positive().default(60_000),
    GATEWAY_CONTROL_KEY: z.string().min(8).default('dev-control-key'),
  });
  const logger = createLogger({ service: 'notification-worker', level: config.LOG_LEVEL });
  const db = createDb(config.DATABASE_URL);
  const broker = new Broker(config.RABBITMQ_URL, logger);
  await broker.connect();
  const engine = new NotificationEngine(db, { smsUrl: config.SMS_VENDOR_URL, whatsappUrl: config.WHATSAPP_VENDOR_URL },
    { smsRatePerSec: config.SMS_RATE_PER_SEC, smsReceiptDeadlineMs: config.SMS_RECEIPT_DEADLINE_MS, whatsappReceiptDeadlineMs: config.WHATSAPP_RECEIPT_DEADLINE_MS, sendTimeoutMs: 3000, maxAttempts: 10 }, logger);
  const relay = startOutboxRelay({ db, schema: 'notify', broker, logger });
  await broker.consume(QUEUES['notification']!, (e) => engine.handleEvent(e), 50);

  let running = true;
  const loop = (name: string, everyMs: number, fn: () => Promise<unknown>) => (async () => {
    while (running) {
      const started = Date.now();
      try { await fn(); } catch (err) { logger.error({ err, loop: name }, 'loop iteration failed'); }
      await sleep(Math.max(50, everyMs - (Date.now() - started)));
    }
  })();
  const loops = [
    loop('sms', 1000, () => engine.sendTick('SMS')),          // one batch per second => never above SMS_RATE_PER_SEC
    loop('whatsapp', 1000, () => engine.sendTick('WHATSAPP')),
    loop('reconcile', 1000, () => engine.reconcileTick()),
  ];

  const app = createServiceApp({
    serviceName: 'notification-worker', logger,
    readinessChecks: [{ name: 'postgres', check: async () => { await db.$queryRaw`SELECT 1`; } }],
    registerRoutes: (r) => {
      const ops = (req: { header(n: string): string | undefined }, res: { status(c: number): { json(b: unknown): void } }, next: () => void) => (req.header('x-control-key') === config.GATEWAY_CONTROL_KEY ? next() : res.status(401).json({ error: 'ops key required' }));
      r.get('/stats', ops, (_req, res) => { engine.stats().then((s) => res.json(s), (e) => res.status(500).json({ error: String(e) })); });
      r.get('/invariants', ops, (_req, res) => { engine.invariants().then((s) => res.json(s), (e) => res.status(500).json({ error: String(e) })); });
    },
  });
  startService({ app, port: config.PORT, logger, onShutdown: [async () => { running = false; await Promise.all(loops); }, () => relay.stop(), () => broker.close(), () => db.$disconnect()] });
}
main().catch((e) => { console.error(e); process.exit(1); });
