import { createHash } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import { z } from 'zod';

/**
 * MESSAGING VENDOR SIMULATOR - one engine, two personalities (see sms.ts / whatsapp.ts).
 *  SMS-like     : accepts at most `rateLimitPerSec` per second (HTTP 429 beyond it), SILENTLY DROPS ~`dropPercent` of accepted
 *                 messages (still answers 202), delivery becomes visible only via GET /messages/:id after `deliverDelayMs`.
 *  WhatsApp-like: reliable, but the delivery RECEIPT (status DELIVERED) only appears after `deliverDelayMs` (late receipts).
 * Idempotent on `idempotencyKey`: a retried send never produces a second message.
 * Deterministic: whether a message is dropped is a hash of (seed, idempotencyKey) - same seed, same losses.
 */
export interface VendorConfig {
  name: string;
  rateLimitPerSec: number; // 0 = unlimited
  dropPercent: number;
  deliverDelayMs: number;
  down: boolean;
  seed: number;
}
interface Msg { id: string; to: string; key: string; acceptedAt: number; dropped: boolean }

export function createVendor(name: string, defaults: Partial<VendorConfig>, controlKey: string, now: () => number = Date.now): { app: Express; state: { cfg: VendorConfig; msgs: Map<string, Msg>; stats: Record<string, number> } } {
  const state = {
    cfg: { name, rateLimitPerSec: 0, dropPercent: 0, deliverDelayMs: 1000, down: false, seed: 1, ...defaults } as VendorConfig,
    msgs: new Map<string, Msg>(),
    byKey: new Map<string, string>(),
    perSecond: new Map<number, number>(),
    stats: { accepted: 0, rejectedRateLimit: 0, rejectedDown: 0, duplicateSuppressed: 0, dropped: 0, peakPerSecond: 0 } as Record<string, number>,
  };
  const app = express();
  app.use(express.json());
  const control: RequestHandler = (req, res, next) => (req.header('x-control-key') === controlKey ? next() : void res.status(401).json({ error: 'bad control key' }));
  const isDropped = (key: string) => parseInt(createHash('sha256').update(`${state.cfg.seed}|${key}`).digest('hex').slice(0, 8), 16) % 10_000 < state.cfg.dropPercent * 100;

  app.post('/messages', (req, res) => {
    if (state.cfg.down) { state.stats.rejectedDown!++; return void res.status(503).json({ error: 'vendor unavailable' }); }
    const b = z.object({ to: z.string().min(5), text: z.string().min(1).max(1000), idempotencyKey: z.string().min(8).max(100) }).parse(req.body);
    const existing = state.byKey.get(b.idempotencyKey);
    if (existing) { state.stats.duplicateSuppressed!++; return void res.status(202).json({ messageId: existing, duplicate: true }); }
    const sec = Math.floor(now() / 1000);
    const used = state.perSecond.get(sec) ?? 0;
    if (state.cfg.rateLimitPerSec > 0 && used >= state.cfg.rateLimitPerSec) {
      state.stats.rejectedRateLimit!++;
      res.setHeader('Retry-After', '1');
      return void res.status(429).json({ error: 'rate limit exceeded' });
    }
    state.perSecond.set(sec, used + 1);
    state.stats.peakPerSecond = Math.max(state.stats.peakPerSecond!, used + 1);
    const id = `${state.cfg.name}_${createHash('sha256').update(b.idempotencyKey).digest('hex').slice(0, 16)}`;
    const dropped = isDropped(b.idempotencyKey);
    state.msgs.set(id, { id, to: b.to, key: b.idempotencyKey, acceptedAt: now(), dropped });
    state.byKey.set(b.idempotencyKey, id);
    state.stats.accepted!++;
    if (dropped) state.stats.dropped!++;
    res.status(202).json({ messageId: id }); // identical answer whether or not it was silently dropped
  });

  // Delivery report / receipt. A dropped message never becomes DELIVERED (and the vendor never says it was dropped).
  app.get('/messages/:id', (req, res) => {
    if (state.cfg.down) return void res.status(503).json({ error: 'vendor unavailable' });
    const m = state.msgs.get(req.params.id!);
    if (!m) return void res.status(404).json({ status: 'UNKNOWN' });
    const delivered = !m.dropped && now() - m.acceptedAt >= state.cfg.deliverDelayMs;
    res.json({ status: delivered ? 'DELIVERED' : 'UNKNOWN' });
  });

  app.get('/control', control, (_req, res) => res.json({ config: state.cfg, stats: state.stats, messages: state.msgs.size }));
  app.post('/control', control, (req, res) => {
    const p = z.object({ rateLimitPerSec: z.number().int().min(0), dropPercent: z.number().min(0).max(100), deliverDelayMs: z.number().int().min(0), down: z.boolean(), seed: z.number().int() }).partial().parse(req.body);
    state.cfg = { ...state.cfg, ...p };
    res.json(state.cfg);
  });
  app.post('/control/reset', control, (_req, res) => {
    state.msgs.clear(); state.byKey.clear(); state.perSecond.clear();
    for (const k of Object.keys(state.stats)) state.stats[k] = 0;
    state.cfg = { name, rateLimitPerSec: 0, dropPercent: 0, deliverDelayMs: 1000, down: false, seed: 1, ...defaults } as VendorConfig;
    res.json({ ok: true });
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok', service: `${name}-vendor-sim` }));
  app.use(((err, _req, res, _next) => { res.status(err instanceof z.ZodError ? 400 : 500).json({ error: err instanceof z.ZodError ? err.issues : 'internal error' }); }) as express.ErrorRequestHandler);
  return { app, state };
}
