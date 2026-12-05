import { createHash } from 'node:crypto';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import { z } from 'zod';
import { signatureHeader, verifySignature } from '@parikshahub/platform';

/**
 * PAYMENT GATEWAY SIMULATOR - a stand-in for a real PSP, with FAILURE INJECTION.
 * It is intentionally in-memory: it simulates an EXTERNAL system (not part of ParikshaHub's own data).
 *
 * Control knobs (POST /control, header x-control-key):
 *  timeoutOnCreate     - order IS created but the HTTP response hangs past the client's timeout (client sees a timeout)
 *  payDelayMs          - delay between the customer paying and the webhook being sent
 *  duplicateCallbacks  - send the SUCCESS callback this many EXTRA times with the SAME event id (broker-style redelivery)
 *  duplicateNewIds     - send extra SUCCESS callbacks with NEW event ids (a misbehaving gateway)
 *  conflictingCallback - after SUCCESS also send a FAILED callback
 *  failPayments        - customer payments end as FAILED
 *  autoPayOnCreate     - customer "pays" automatically right after the order is created (used with timeoutOnCreate)
 * Everything is deterministic: txn ids are hashes of the order id.
 */
export interface GatewayConfig {
  timeoutOnCreate: boolean;
  createHangMs: number;
  payDelayMs: number;
  duplicateCallbacks: number;
  duplicateNewIds: number;
  conflictingCallback: boolean;
  failPayments: boolean;
  autoPayOnCreate: boolean;
}
export const defaultConfig = (): GatewayConfig => ({ timeoutOnCreate: false, createHangMs: 10_000, payDelayMs: 200, duplicateCallbacks: 0, duplicateNewIds: 0, conflictingCallback: false, failPayments: false, autoPayOnCreate: false });

interface Order { orderId: string; amountPaise: number; callbackUrl: string; status: 'CREATED' | 'SUCCEEDED' | 'FAILED'; txnId: string; events: number }
interface Refund { refundId: string; gatewayRefundId: string; txnId: string; amountPaise: number }

export interface GatewayDeps {
  webhookSecret: string;
  controlKey: string;
  corsOrigins: string[];
  fetchFn?: typeof fetch;
  /** Replaceable in tests so callbacks are observable and instantaneous. */
  schedule?: (fn: () => void, ms: number) => void;
}

export function createGateway(deps: GatewayDeps): { app: Express; state: { orders: Map<string, Order>; refunds: Map<string, Refund>; cfg: GatewayConfig; sent: Array<{ orderId: string; status: string; eventId: string; httpStatus: number }> } } {
  const { webhookSecret, controlKey } = deps;
  const doFetch = deps.fetchFn ?? fetch;
  const schedule = deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms));
  const state = { orders: new Map<string, Order>(), refunds: new Map<string, Refund>(), cfg: defaultConfig(), sent: [] as Array<{ orderId: string; status: string; eventId: string; httpStatus: number }> };
  const app = express();
  app.use(cors({ origin: deps.corsOrigins }));
  app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody?: Buffer }).rawBody = buf; } }));

  const signed: RequestHandler = (req, res, next) => {
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody?.toString('utf8') ?? '';
    if (!verifySignature(webhookSecret, raw, req.header('x-signature') ?? undefined)) return void res.status(401).json({ error: 'bad signature' });
    next();
  };
  const control: RequestHandler = (req, res, next) => (req.header('x-control-key') === controlKey ? next() : void res.status(401).json({ error: 'bad control key' }));
  const txnFor = (orderId: string) => `txn_${createHash('sha256').update(orderId).digest('hex').slice(0, 16)}`;

  async function sendCallback(o: Order, status: 'SUCCEEDED' | 'FAILED', eventId: string): Promise<void> {
    const body = JSON.stringify({ eventId, orderId: o.orderId, status, txnId: o.txnId, amountPaise: o.amountPaise });
    // Retry like a real PSP: until a 2xx, up to 5 times.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await doFetch(o.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signatureHeader(webhookSecret, body) }, body });
        state.sent.push({ orderId: o.orderId, status, eventId, httpStatus: res.status });
        if (res.status < 300) return;
      } catch {
        state.sent.push({ orderId: o.orderId, status, eventId, httpStatus: 0 });
      }
      await new Promise((r) => schedule(() => r(undefined), 500 * (attempt + 1)));
    }
  }

  function settle(o: Order): void {
    const cfg = state.cfg;
    o.status = cfg.failPayments ? 'FAILED' : 'SUCCEEDED';
    const main = o.status;
    schedule(() => {
      void (async () => {
        await sendCallback(o, main, `evt_${o.orderId}_${main}`);
        for (let i = 0; i < cfg.duplicateCallbacks; i++) await sendCallback(o, main, `evt_${o.orderId}_${main}`); // same id: redelivery
        for (let i = 0; i < cfg.duplicateNewIds; i++) await sendCallback(o, main, `evt_${o.orderId}_${main}_dup${i}`); // new ids
        if (cfg.conflictingCallback && main === 'SUCCEEDED') await sendCallback(o, 'FAILED', `evt_${o.orderId}_FAILED_conflict`);
      })();
    }, cfg.payDelayMs);
  }

  app.post('/orders', signed, (req, res) => {
    const b = z.object({ orderId: z.string(), amountPaise: z.number().int().nonnegative(), callbackUrl: z.string().url() }).parse(req.body);
    let o = state.orders.get(b.orderId);
    if (!o) {
      o = { ...b, status: 'CREATED', txnId: txnFor(b.orderId), events: 0 };
      state.orders.set(b.orderId, o); // idempotent on orderId
    }
    const created = o;
    if (state.cfg.autoPayOnCreate && created.status === 'CREATED') settle(created);
    const respond = () => res.status(201).json({ checkoutUrl: `/orders/${encodeURIComponent(created.orderId)}/pay` });
    if (state.cfg.timeoutOnCreate) schedule(respond, state.cfg.createHangMs); // client gives up long before this
    else respond();
  });

  app.get('/orders/:id', signed, (req, res) => {
    const o = state.orders.get(req.params.id!);
    if (!o) return void res.status(404).json({ status: 'NOT_FOUND' });
    res.json({ status: o.status === 'CREATED' ? 'PENDING' : o.status, txnId: o.status === 'SUCCEEDED' ? o.txnId : undefined, amountPaise: o.amountPaise });
  });

  // The "customer paying at the bank page". Public on purpose (the browser calls it); safe: only settles an existing CREATED order.
  app.post('/orders/:id/pay', (req, res) => {
    const o = state.orders.get(req.params.id!);
    if (!o) return void res.status(404).json({ error: 'unknown order' });
    if (o.status === 'CREATED') settle(o);
    res.json({ status: o.status });
  });

  app.post('/refunds', signed, (req, res) => {
    const b = z.object({ refundId: z.string(), txnId: z.string(), amountPaise: z.number().int().positive() }).parse(req.body);
    const existing = state.refunds.get(b.refundId); // idempotent on refundId: never refunds twice
    if (existing) return void res.json({ gatewayRefundId: existing.gatewayRefundId });
    const r: Refund = { ...b, gatewayRefundId: `rfnd_${createHash('sha256').update(b.refundId).digest('hex').slice(0, 12)}` };
    state.refunds.set(b.refundId, r);
    res.json({ gatewayRefundId: r.gatewayRefundId });
  });

  app.get('/control', control, (_req, res) => res.json({ config: state.cfg, orders: state.orders.size, refunds: state.refunds.size, sent: state.sent.length }));
  app.post('/control', control, (req, res) => {
    const patch = z.object({ timeoutOnCreate: z.boolean(), createHangMs: z.number().int().min(0), payDelayMs: z.number().int().min(0), duplicateCallbacks: z.number().int().min(0).max(20), duplicateNewIds: z.number().int().min(0).max(20), conflictingCallback: z.boolean(), failPayments: z.boolean(), autoPayOnCreate: z.boolean() }).partial().parse(req.body);
    state.cfg = { ...state.cfg, ...patch };
    res.json(state.cfg);
  });
  app.post('/control/reset', control, (_req, res) => { state.orders.clear(); state.refunds.clear(); state.sent.length = 0; state.cfg = defaultConfig(); res.json({ ok: true }); });
  // Re-sends a callback LATER (e.g. "an hour late"): fresh signature, same or new event id. Used by scenario 1.
  app.post('/control/resend', control, (req, res) => {
    const b = z.object({ orderId: z.string(), status: z.enum(['SUCCEEDED', 'FAILED']).default('SUCCEEDED'), newEventId: z.boolean().default(false) }).parse(req.body);
    const o = state.orders.get(b.orderId);
    if (!o) return void res.status(404).json({ error: 'unknown order' });
    void sendCallback(o, b.status, b.newEventId ? `evt_${o.orderId}_${b.status}_late${Date.now()}` : `evt_${o.orderId}_${b.status}`);
    res.json({ ok: true });
  });
  app.get('/control/callbacks', control, (_req, res) => res.json({ sent: state.sent }));
  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'payment-gateway-sim' }));

  app.use(((err, _req, res, _next) => { res.status(err instanceof z.ZodError ? 400 : 500).json({ error: err instanceof z.ZodError ? err.issues : 'internal error' }); }) as express.ErrorRequestHandler);
  return { app, state };
}
