/**
 * REAL integration test: talks over HTTP to the running stack (application-service + PostgreSQL + Redis + RabbitMQ +
 * MinIO + payment-gateway simulator). It is NOT part of `npm test` and is reported BLOCKED (not passed) when the
 * stack is not up. Run with: docker compose up -d --build && npm run test:integration
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';

const API = process.env.INTEGRATION_API_URL ?? 'http://localhost:4001';
const GW = process.env.INTEGRATION_GATEWAY_URL ?? 'http://localhost:5001';
const CONTROL = process.env.GATEWAY_CONTROL_KEY ?? 'dev-control-key';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Demo-Passw0rd!x';

const j = async (url: string, init: RequestInit = {}) => {
  const r = await fetch(url, init);
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : {} };
};
const gw = (path: string, body?: unknown) => j(`${GW}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-control-key': CONTROL }, body: JSON.stringify(body ?? {}) });

async function newCandidate(category: string) {
  const email = `it-${crypto.randomUUID().slice(0, 8)}@demo.local`;
  expect((await j(`${API}/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD, fullName: 'Integration Tester', dateOfBirth: '1999-05-05', phone: '+919999900002', category }) })).status).toBe(201);
  const login = await j(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) });
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${login.body.token}` };
  const cat = (await j(`${API}/catalog`)).body;
  const app = await j(`${API}/applications`, { method: 'POST', headers: auth, body: JSON.stringify({ examId: cat.exams[0].examId, preferences: cat.districts.slice(0, 3).map((d: any) => d.districtId) }) });
  expect(app.status).toBe(201);
  return { auth, applicationId: app.body.applicationId as string };
}
const myPayments = async (auth: Record<string, string>) => (await j(`${API}/payments/mine`, { headers: auth })).body.items as any[];
async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await sleep(500); }
}

beforeAll(async () => { await gw('/control/reset'); });

describe('SCENARIO 1: payment timeout followed by duplicate success callbacks', () => {
  it('charges exactly once, never treats the timeout as failure, and ends PAID', async () => {
    await gw('/control', { timeoutOnCreate: true, autoPayOnCreate: true, duplicateCallbacks: 3, duplicateNewIds: 2, conflictingCallback: false, payDelayMs: 300 });
    const { auth, applicationId } = await newCandidate('GENERAL');
    const key = `it-key-${crypto.randomUUID()}`;

    // Five concurrent identical requests (double-click / retry storm) with the SAME idempotency key.
    const results = await Promise.all(Array.from({ length: 5 }, () => j(`${API}/applications/${applicationId}/payments`, { method: 'POST', headers: { ...auth, 'idempotency-key': key }, body: '{}' })));
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);                                   // one payment, not five
    expect(results.some((r) => r.status === 202)).toBe(true);   // gateway timeout surfaced as "pending", not an error/failure
    expect(results.every((r) => r.body.status !== 'FAILED')).toBe(true);

    // A DIFFERENT key while the first attempt is unresolved must be refused (cannot double charge).
    const second = await j(`${API}/applications/${applicationId}/payments`, { method: 'POST', headers: { ...auth, 'idempotency-key': `it-key-${crypto.randomUUID()}` }, body: '{}' });
    expect(second.status).toBe(409);

    // Callbacks (with duplicates) settle it.
    const settled = await waitFor(async () => (await myPayments(auth)).find((p) => p.status === 'SUCCEEDED'));
    const all = await myPayments(auth);
    expect(all.filter((p) => p.kind === 'EXAM_FEE')).toHaveLength(1);
    expect(settled.amountPaise).toBe(50000);
    const decisions = settled.transactions.map((t: any) => t.decision);
    expect(decisions.filter((d: string) => d === 'APPLIED').length).toBeGreaterThanOrEqual(1);
    const app = (await j(`${API}/applications/${applicationId}`, { headers: auth })).body;
    expect(app.status).toBe('PAID');
    // SUCCEEDED applied exactly once: duplicates were recorded but did nothing.
    expect(settled.transactions.filter((t: any) => t.outcome === 'SUCCEEDED' && t.decision === 'APPLIED' && t.source === 'CALLBACK')).toHaveLength(1);
  }, 60_000);

  it('a conflicting FAILED callback after success never flips the payment', async () => {
    await gw('/control/reset');
    await gw('/control', { autoPayOnCreate: true, conflictingCallback: true, payDelayMs: 100 });
    const { auth, applicationId } = await newCandidate('GENERAL');
    await j(`${API}/applications/${applicationId}/payments`, { method: 'POST', headers: { ...auth, 'idempotency-key': `it-key-${crypto.randomUUID()}` }, body: '{}' });
    await waitFor(async () => (await myPayments(auth)).find((p) => p.status === 'SUCCEEDED'));
    await sleep(3000);
    const p = (await myPayments(auth))[0];
    expect(p.status).toBe('SUCCEEDED');
    expect(p.needsReconciliation).toBe(true); // conflict was flagged for finance review, not applied
  }, 60_000);
});

describe('fee waiver', () => {
  it('waived candidates (SC) need no payment and are marked paid immediately', async () => {
    const { auth, applicationId } = await newCandidate('SC');
    const app = (await j(`${API}/applications/${applicationId}`, { headers: auth })).body;
    expect(app.status).toBe('PAID');
    expect(app.payments[0]).toMatchObject({ status: 'WAIVED', amountPaise: 0 });
    const attempt = await j(`${API}/applications/${applicationId}/payments`, { method: 'POST', headers: { ...auth, 'idempotency-key': `it-key-${crypto.randomUUID()}` }, body: '{}' });
    expect(attempt.status).toBe(409);
  }, 30_000);
});

describe('data isolation', () => {
  it("a candidate cannot read or pay for another candidate's application", async () => {
    const a = await newCandidate('GENERAL');
    const b = await newCandidate('GENERAL');
    expect((await j(`${API}/applications/${a.applicationId}`, { headers: b.auth })).status).toBe(404);
    expect((await j(`${API}/applications/${a.applicationId}/payments`, { method: 'POST', headers: { ...b.auth, 'idempotency-key': `it-key-${crypto.randomUUID()}` }, body: '{}' })).status).toBe(404);
  }, 30_000);
});
