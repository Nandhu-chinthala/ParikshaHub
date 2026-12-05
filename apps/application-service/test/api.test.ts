import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createLogger } from '@parikshahub/shared';
import { Metrics, signToken, signatureHeader } from '@parikshahub/platform';
import { systemClock } from '@parikshahub/domain';
import { buildApp } from '../src/app';
import type { Deps } from '../src/container';

/**
 * API-level tests WITHOUT infrastructure. The database is a Proxy that FAILS THE TEST if any code touches it,
 * which proves these requests are rejected by authentication/validation/RBAC BEFORE reaching business logic.
 * (Behaviour that needs PostgreSQL is covered by tests/integration - blocked until Docker is available.)
 */
const SECRET = 's'.repeat(40);
const WEBHOOK = 'w'.repeat(20);
const explode = () => new Proxy({}, { get: (_t, p) => { throw new Error(`database touched: ${String(p)}`); } });
const deps: Deps = {
  config: { JWT_SECRET: SECRET, CORS_ORIGINS: 'http://localhost:5173', PAYMENT_WEBHOOK_SECRET: WEBHOOK, PAYMENT_CALLBACK_URL: 'http://x/cb', RECONCILE_AFTER_SECONDS: 60 },
  logger: createLogger({ service: 't', level: 'silent' }),
  db: explode() as never, redis: null, storage: explode() as never, gateway: explode() as never,
  clock: systemClock, metrics: new Metrics(), readiness: [],
};
const app = buildApp(deps);
const bearer = (role: string, extra = {}) => `Bearer ${signToken({ userId: 'u', role: role as never, ...extra }, SECRET)}`;

describe('application-service API guards', () => {
  it('health and metrics are public', async () => {
    expect((await request(app).get('/health')).status).toBe(200);
    expect((await request(app).get('/metrics')).status).toBe(200);
  });
  it('requires authentication on protected routes', async () => {
    for (const [m, p] of [['get', '/me'], ['get', '/applications'], ['post', '/applications'], ['get', '/admin/payments'], ['get', '/payments/mine']] as const)
      expect((await (request(app) as any)[m](p)).status, `${m} ${p}`).toBe(401);
  });
  it('candidates cannot call admin endpoints (403)', async () => {
    for (const p of ['/admin/payments', '/admin/refunds', '/admin/audit-logs', '/admin/applications'])
      expect((await request(app).get(p).set('authorization', bearer('CANDIDATE', { candidateId: 'c' }))).status, p).toBe(403);
  });
  it('only system admins create users; finance cannot', async () => {
    const res = await request(app).post('/admin/users').set('authorization', bearer('FINANCE_ADMIN')).send({});
    expect(res.status).toBe(403);
  });
  it('only finance/system admins can trigger reconciliation', async () => {
    expect((await request(app).post('/admin/payments/reconcile').set('authorization', bearer('EVALUATOR')).send({})).status).toBe(403);
  });
  it('staff roles cannot act as candidates', async () => {
    expect((await request(app).post('/applications').set('authorization', bearer('EXAM_ADMIN')).send({})).status).toBe(403);
  });
  it('validates registration input before touching the database', async () => {
    const res = await request(app).post('/auth/register').send({ email: 'bad', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
  it('requires an Idempotency-Key for payments', async () => {
    const res = await request(app).post('/applications/abc/payments').set('authorization', bearer('CANDIDATE', { candidateId: 'c' })).send({});
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Idempotency-Key/);
  });
  it('rejects unsigned, mis-signed and replayed payment webhooks (401) without touching the database', async () => {
    const body = JSON.stringify({ eventId: 'e1', orderId: 'o1', status: 'SUCCEEDED' });
    const send = (sig?: string) => { const r = request(app).post('/webhooks/payment').set('content-type', 'application/json'); if (sig) r.set('x-signature', sig); return r.send(body); };
    expect((await send()).status).toBe(401);
    expect((await send(signatureHeader('wrong-secret-wrong', body))).status).toBe(401);
    expect((await send(signatureHeader(WEBHOOK, body, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401); // stale = replay
  });
  it('sets security headers and honours the CORS allow-list', async () => {
    const ok = await request(app).get('/health').set('origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    const bad = await request(app).get('/health').set('origin', 'http://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('rejects non-image photo uploads (candidate) before storage', async () => {
    const res = await request(app).put('/me/photo').set('authorization', bearer('CANDIDATE', { candidateId: 'c' })).set('content-type', 'application/octet-stream').send(Buffer.from('not an image'));
    // fails at DB lookup order? validation happens first inside updatePhoto -> 400
    expect(res.status).toBe(400);
  });
});
