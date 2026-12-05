import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { signatureHeader } from '@parikshahub/platform';
import { createGateway } from '../src/server';

const SECRET = 'g'.repeat(20);
const KEY = 'control-key-1';

function setup() {
  const received: Array<{ body: any; sig: string }> = [];
  const pending: Array<() => void> = [];
  const fetchFn = (async (_url: string, init: any) => {
    received.push({ body: JSON.parse(init.body), sig: init.headers['x-signature'] });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const gw = createGateway({ webhookSecret: SECRET, controlKey: KEY, corsOrigins: [], fetchFn, schedule: (fn) => pending.push(fn) });
  const flush = async () => { while (pending.length) { pending.shift()!(); await new Promise((r) => setTimeout(r, 5)); } };
  const post = (path: string, body: unknown) => { const raw = JSON.stringify(body); return request(gw.app).post(path).set('content-type', 'application/json').set('x-signature', signatureHeader(SECRET, raw)).send(raw); };
  return { gw, received, flush, post };
}

describe('payment gateway simulator', () => {
  it('rejects unsigned requests', async () => {
    const { gw } = setup();
    expect((await request(gw.app).post('/orders').send({ orderId: 'o', amountPaise: 1, callbackUrl: 'http://x/cb' })).status).toBe(401);
  });

  it('creates an order idempotently and sends ONE signed success callback after the customer pays', async () => {
    const { post, gw, received, flush } = setup();
    const body = { orderId: 'ord_1', amountPaise: 50000, callbackUrl: 'http://app/cb' };
    expect((await post('/orders', body)).status).toBe(201);
    expect((await post('/orders', body)).status).toBe(201);
    expect(gw.state.orders.size).toBe(1);
    await request(gw.app).post('/orders/ord_1/pay');
    await flush();
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({ orderId: 'ord_1', status: 'SUCCEEDED', amountPaise: 50000, eventId: 'evt_ord_1_SUCCEEDED' });
    expect(received[0]!.sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it('duplicate-callback injection resends the SAME event id (redelivery) and new ids when asked', async () => {
    const { post, gw, received, flush } = setup();
    await request(gw.app).post('/control').set('x-control-key', KEY).send({ duplicateCallbacks: 2, duplicateNewIds: 1, conflictingCallback: true });
    await post('/orders', { orderId: 'ord_2', amountPaise: 50000, callbackUrl: 'http://app/cb' });
    await request(gw.app).post('/orders/ord_2/pay');
    await flush();
    const ids = received.map((r) => r.body.eventId);
    expect(ids.filter((i) => i === 'evt_ord_2_SUCCEEDED')).toHaveLength(3);
    expect(ids).toContain('evt_ord_2_SUCCEEDED_dup0');
    expect(received.at(-1)!.body.status).toBe('FAILED'); // conflicting callback last
  });

  it('timeout mode: order exists server-side although the response is withheld; status API reports the truth', async () => {
    const { post, gw, flush } = setup();
    await request(gw.app).post('/control').set('x-control-key', KEY).send({ timeoutOnCreate: true, autoPayOnCreate: true });
    const p = post('/orders', { orderId: 'ord_3', amountPaise: 50000, callbackUrl: 'http://app/cb' }).then((r) => r.status);
    await new Promise((r) => setTimeout(r, 30));
    expect(gw.state.orders.get('ord_3')?.status).toBe('SUCCEEDED'); // money moved even though caller saw no response yet
    await flush();
    expect(await p).toBe(201);
    const raw = '';
    const st = await request(gw.app).get('/orders/ord_3').set('x-signature', signatureHeader(SECRET, raw));
    expect(st.body).toMatchObject({ status: 'SUCCEEDED', amountPaise: 50000 });
  });

  it('refunds are idempotent on refundId', async () => {
    const { post } = setup();
    const a = await post('/refunds', { refundId: 'r1', txnId: 't', amountPaise: 10000 });
    const b = await post('/refunds', { refundId: 'r1', txnId: 't', amountPaise: 10000 });
    expect(a.body.gatewayRefundId).toBe(b.body.gatewayRefundId);
  });

  it('control endpoints need the control key', async () => {
    const { gw } = setup();
    expect((await request(gw.app).post('/control').send({})).status).toBe(401);
  });
});
