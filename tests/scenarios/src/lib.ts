import { execSync } from 'node:child_process';

/** Everything a scenario needs: service URLs, demo credentials, HTTP helpers, polling, fault/kill hooks. */
export interface Ctx {
  seed: number;
  scale: { cards: number; candidates: number; sheetsPerShift: number };
  urls: { app: string; exam: string; eval: string; gateway: string };
  creds: Record<string, { email: string; password: string }>;
  gatewayKey: string;
  log: (msg: string) => void;
  tokens: Map<string, string>;
}

export class AssertionFailure extends Error {}
export function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new AssertionFailure(message);
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function makeCtx(opts: { seed: number; cards?: number; candidates?: number; log: (m: string) => void }): Ctx {
  const password = process.env.SEED_PASSWORD ?? 'Demo-Passw0rd!x';
  const c = (email: string) => ({ email, password });
  return {
    seed: opts.seed,
    scale: { cards: opts.cards ?? 1200, candidates: opts.candidates ?? 4000, sheetsPerShift: 60 },
    urls: {
      app: process.env.APP_URL ?? 'http://localhost:4001', exam: process.env.EXAM_URL ?? 'http://localhost:4002',
      eval: process.env.EVAL_URL ?? 'http://localhost:4003', gateway: process.env.GATEWAY_URL ?? 'http://localhost:5001',
    },
    creds: { exam: c('exam@demo.local'), scan: c('scan@demo.local'), evaluator: c('evaluator@demo.local'), controller: c('controller@demo.local'), finance: c('finance@demo.local'), dept: c('dept@demo.local') },
    gatewayKey: process.env.GATEWAY_CONTROL_KEY ?? 'dev-control-key',
    log: opts.log,
    tokens: new Map(),
  };
}

export async function http<T = any>(method: string, url: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

/** Staff login against the application service (identity owner). Tokens are valid for every service (shared secret). */
export async function login(ctx: Ctx, who: keyof Ctx['creds']): Promise<string> {
  const cached = ctx.tokens.get(who);
  if (cached) return cached;
  const r = await http<{ token: string }>('POST', `${ctx.urls.app}/auth/login`, { body: ctx.creds[who] });
  check(r.status === 200, `cannot log in as ${who} (${r.status}) - did you run the seed? ${JSON.stringify(r.body)}`);
  ctx.tokens.set(who, r.body.token);
  return r.body.token;
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false>, opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<T> {
  const end = Date.now() + (opts.timeoutMs ?? 60_000);
  for (;;) {
    const v = await fn().catch((e) => { if (e instanceof AssertionFailure) throw e; return undefined; });
    if (v) return v;
    if (Date.now() > end) throw new AssertionFailure(`timed out waiting for: ${what}`);
    await sleep(opts.intervalMs ?? 500);
  }
}

export const gw = (ctx: Ctx, path: string, body?: unknown, method = 'POST') =>
  http(method, `${ctx.urls.gateway}${path}`, { body: body ?? {}, headers: { 'x-control-key': ctx.gatewayKey } });

/**
 * Component kill / restart. Defaults target Docker Compose; override WORKER_KILL_CMD / WORKER_START_CMD for other setups
 * (e.g. a local process manager). `{service}` is replaced with the compose service name.
 */
export function killService(ctx: Ctx, service: string): void {
  const cmd = (process.env.WORKER_KILL_CMD ?? 'docker compose kill {service}').replace('{service}', service);
  ctx.log(`FAULT: killing ${service}  ($ ${cmd})`);
  execSync(cmd, { stdio: 'inherit' });
}
export function startService(ctx: Ctx, service: string): void {
  const cmd = (process.env.WORKER_START_CMD ?? 'docker compose start {service}').replace('{service}', service);
  ctx.log(`RECOVERY: starting ${service}  ($ ${cmd})`);
  execSync(cmd, { stdio: 'inherit' });
}

export interface ExamFixture { examId: string; districtIds: string[]; shiftIds: string[]; centreIds: string[]; totalSeats: number }

/** Creates a fictional exam through the examination service and waits until the OTHER services learned about it via events. */
export async function setupExam(ctx: Ctx, o: { districts: number; centresPerDistrict: number; shifts: number; seatsPerCentreShift: number; accessibleShare?: number }): Promise<ExamFixture> {
  const examTok = await login(ctx, 'exam');
  const evalTok = await login(ctx, 'evaluator');
  const r = await http('POST', `${ctx.urls.exam}/admin/bulk-setup`, { token: examTok, body: { examName: `Scenario exam ${ctx.seed}-${Date.now() % 100000}`, examDate: '2026-08-15', accessibleShare: 0.1, ...o } });
  check(r.status === 201, `bulk-setup failed: ${r.status} ${JSON.stringify(r.body)}`);
  const examId: string = r.body.examId;
  await waitFor('catalog event to reach application-service', async () => (await http('GET', `${ctx.urls.app}/catalog`)).body.exams?.some((e: any) => e.examId === examId));
  await waitFor('catalog event to reach evaluation-service', async () => (await http('GET', `${ctx.urls.eval}/admin/shifts?examId=${examId}`, { token: evalTok })).body.items?.length === o.shifts);
  const centres = await http('GET', `${ctx.urls.exam}/admin/centres`, { token: examTok });
  const centreIds = (centres.body.items as any[]).filter((c) => c.capacities?.some((x: any) => r.body.shifts.includes(x.shiftId))).map((c) => c.id);
  return { examId, districtIds: r.body.districts, shiftIds: r.body.shifts, centreIds, totalSeats: r.body.totalSeats };
}

export async function seedSynthetic(ctx: Ctx, fx: ExamFixture, count: number, accessibleShare = 0.03): Promise<void> {
  const tok = await login(ctx, 'exam');
  const r = await http('POST', `${ctx.urls.exam}/admin/dev/seed-candidates`, { token: tok, body: { examId: fx.examId, count, seed: ctx.seed, accessibleShare, districtIds: fx.districtIds } });
  check(r.status === 201, `seed-candidates failed (${r.status}); is ENABLE_DEV_ENDPOINTS=true? ${JSON.stringify(r.body)}`);
}

export const rollNumber = (seed: number, i: number, examId: string) => `SYN-${seed.toString(36)}${examId.slice(0, 4)}-${String(i).padStart(7, '0')}`;

/** Runs EVERY server-side invariant check; any violation fails the scenario. */
export async function assertInvariants(ctx: Ctx, which: Array<'app' | 'exam' | 'eval'>): Promise<void> {
  for (const svc of which) {
    const tok = await login(ctx, svc === 'app' ? 'finance' : svc === 'exam' ? 'exam' : 'evaluator');
    const r = await http('GET', `${ctx.urls[svc]}/admin/invariants`, { token: tok });
    check(r.status === 200, `${svc} invariants endpoint failed: ${r.status}`);
    check(r.body.ok, `INVARIANT VIOLATION in ${svc}: ${JSON.stringify(r.body.violations)}`);
    ctx.log(`invariants ok (${svc})`);
  }
}

export async function waitAllocationRun(ctx: Ctx, runId: string, timeoutMs = 300_000): Promise<any> {
  const tok = await login(ctx, 'exam');
  return waitFor(`allocation run ${runId}`, async () => {
    const r = await http('GET', `${ctx.urls.exam}/admin/allocation/runs/${runId}`, { token: tok });
    if (r.body.status === 'FAILED') throw new AssertionFailure('allocation run FAILED');
    return r.body.status === 'COMPLETED' ? r.body : undefined;
  }, { timeoutMs, intervalMs: 1000 });
}
