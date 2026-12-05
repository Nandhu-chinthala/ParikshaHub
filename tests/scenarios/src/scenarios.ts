import { createHash } from 'node:crypto';
import { SimulatedNetworkError, generateSheets, uploadBatch } from '@parikshahub/scanning-hub-sim';
import { AssertionFailure, assertInvariants, check, gw, http, killService, login, rollNumber, seedSynthetic, setupExam, sleep, startService, waitAllocationRun, waitFor, type Ctx } from './lib';

export interface Scenario { id: number; name: string; invariants: string; run: (ctx: Ctx) => Promise<void> }

const API_PW = process.env.SEED_PASSWORD ?? 'Demo-Passw0rd!x';

/* ------------------------------------------------------------------ 1. payment timeout + duplicate callbacks */
async function s01(ctx: Ctx): Promise<void> {
  const fx = await setupExam(ctx, { districts: 3, centresPerDistrict: 1, shifts: 3, seatsPerCentreShift: 50 });
  await gw(ctx, '/control/reset');
  // Gateway takes the money but never answers the create-order request; later sends the success callback several times
  // (same event id, new event ids). Fault injection is deterministic: no randomness involved.
  await gw(ctx, '/control', { timeoutOnCreate: true, createHangMs: 15_000, autoPayOnCreate: true, duplicateCallbacks: 2, duplicateNewIds: 2, payDelayMs: 6000 }); // callbacks arrive AFTER our 3 s client timeout

  const email = `s01-${ctx.seed}-${Date.now()}@scenario.local`;
  const reg = await http('POST', `${ctx.urls.app}/auth/register`, { body: { email, password: API_PW, fullName: 'Scenario One', dateOfBirth: '1999-04-04', phone: '+919999900011', category: 'GENERAL' } });
  check(reg.status === 201, `register failed ${reg.status} ${JSON.stringify(reg.body)}`);
  const tok = (await http('POST', `${ctx.urls.app}/auth/login`, { body: { email, password: API_PW } })).body.token as string;
  const app = await http('POST', `${ctx.urls.app}/applications`, { token: tok, body: { examId: fx.examId, preferences: fx.districtIds.slice(0, 3) } });
  check(app.status === 201, `application failed ${app.status} ${JSON.stringify(app.body)}`);
  const applicationId = app.body.applicationId as string;

  const key = `s01-${ctx.seed}-${Date.now()}`;
  const pay = () => http('POST', `${ctx.urls.app}/applications/${applicationId}/payments`, { token: tok, body: {}, headers: { 'idempotency-key': key } });
  const results = await Promise.all(Array.from({ length: 5 }, pay));
  check(new Set(results.map((r) => r.body.id)).size === 1, `concurrent identical requests created more than one payment: ${JSON.stringify(results.map((r) => [r.status, r.body.id ?? r.body.error?.message]))}`);
  check(results.some((r) => r.status === 202), 'gateway timeout was not surfaced as PENDING/202');
  check(results.every((r) => r.body.status !== 'FAILED'), 'a timeout was treated as a FAILURE');
  ctx.log('5 concurrent requests -> 1 payment; timeout reported as pending, not failed');

  const second = await http('POST', `${ctx.urls.app}/applications/${applicationId}/payments`, { token: tok, body: {}, headers: { 'idempotency-key': `other-${key}` } });
  check(second.status === 409, `a second payment attempt while the first is unresolved must be refused, got ${second.status}`);

  const mine = async () => (await http('GET', `${ctx.urls.app}/payments/mine`, { token: tok })).body.items as any[];
  const settled = await waitFor('payment to reach SUCCEEDED via callback/reconciliation', async () => (await mine()).find((p) => p.status === 'SUCCEEDED'), { timeoutMs: 90_000 });

  // "...one of them an hour late": the gateway re-sends the success callback later with a fresh signature, with an old and a new event id.
  await gw(ctx, '/control/resend', { orderId: `ord_${settled.id}`, status: 'SUCCEEDED', newEventId: false });
  await gw(ctx, '/control/resend', { orderId: `ord_${settled.id}`, status: 'SUCCEEDED', newEventId: true });
  await sleep(2500);
  // ...and a conflicting FAILED one.
  await gw(ctx, '/control/resend', { orderId: `ord_${settled.id}`, status: 'FAILED', newEventId: true });
  await sleep(2500);

  const finalPayments = await mine();
  check(finalPayments.filter((p) => p.kind === 'EXAM_FEE').length === 1, 'more than one exam-fee payment exists');
  const p = finalPayments[0];
  check(p.status === 'SUCCEEDED' && p.amountPaise === 50000, `payment is ${p.status}/${p.amountPaise}, expected SUCCEEDED/50000`);
  const applied = p.transactions.filter((t: any) => t.outcome === 'SUCCEEDED' && t.decision === 'APPLIED');
  check(applied.length === 1, `success was APPLIED ${applied.length} times (must be exactly once)`);
  check(p.transactions.some((t: any) => t.decision === 'DUPLICATE'), 'duplicate callbacks were not recorded as duplicates');
  // The conflicting FAILED callback is RECORDED as a conflict and never applied. (The reconciliation sweeper may already have
  // asked the gateway and cleared the review flag by now - that is correct behaviour, so we assert the durable evidence.)
  check(p.transactions.some((t: any) => t.outcome === 'FAILED' && t.decision === 'CONFLICT'), 'conflicting FAILED callback was not recorded as a CONFLICT');
  const a = await http('GET', `${ctx.urls.app}/applications/${applicationId}`, { token: tok });
  check(a.body.status === 'PAID', `application status ${a.body.status}, expected PAID`);

  const fin = await login(ctx, 'finance');
  await http('POST', `${ctx.urls.app}/admin/payments/reconcile`, { token: fin, body: { paymentId: p.id } });
  check((await mine())[0].status === 'SUCCEEDED', 'reconciliation flipped a settled payment');
  await assertInvariants(ctx, ['app']);
}

/* ------------------------------------------------------------------ 2. allocation: capacity + determinism */
async function s02(ctx: Ctx): Promise<void> {
  const fx = await setupExam(ctx, { districts: 6, centresPerDistrict: 4, shifts: 3, seatsPerCentreShift: 100 });
  const demand = ctx.scale.candidates > 0 ? Math.max(ctx.scale.candidates, Math.round(fx.totalSeats * 1.1)) : Math.round(fx.totalSeats * 1.1);
  await seedSynthetic(ctx, fx, demand, 0.04);
  ctx.log(`seeded ${demand} candidates for ${fx.totalSeats} seats (demand exceeds supply on purpose)`);
  const tok = await login(ctx, 'exam');
  const summary = async () => JSON.stringify((await http('GET', `${ctx.urls.exam}/admin/allocation/summary`, { token: tok })).body);

  const run = async () => {
    const r = await http('POST', `${ctx.urls.exam}/admin/allocation/run`, { token: tok, body: { examId: fx.examId } });
    check(r.status === 202, `run request failed ${r.status}`);
    return waitAllocationRun(ctx, r.body.id);
  };
  const r1 = await run();
  check(r1.allocated + r1.unallocated === demand, `candidates lost: ${r1.allocated}+${r1.unallocated} != ${demand}`);
  check(r1.allocated <= fx.totalSeats, 'more allocations than seats');
  const s1 = await summary();
  await assertInvariants(ctx, ['exam']);

  const r2 = await run();
  const s2 = await summary();
  check(r2.fingerprint === r1.fingerprint, `NON-DETERMINISTIC: fingerprints differ (${r1.fingerprint} vs ${r2.fingerprint})`);
  check(s1 === s2, 'per-slot usage changed between identical runs');
  const runs = (await http('GET', `${ctx.urls.exam}/admin/allocation/runs`, { token: tok })).body.items as any[];
  check(runs.find((x) => x.id === r2.id)?.allocated === r1.allocated, 'allocated count changed between identical runs');
  ctx.log(`run 1 == run 2 (fingerprint ${r1.fingerprint.slice(0, 12)}…, allocated ${r1.allocated}, unallocated ${r1.unallocated})`);
  await assertInvariants(ctx, ['exam']);
}

/* ------------------------------------------------------------------ 4. admit-card worker killed halfway */
async function s04(ctx: Ctx): Promise<void> {
  const cards = ctx.scale.cards;
  const fx = await setupExam(ctx, { districts: 4, centresPerDistrict: 3, shifts: 2, seatsPerCentreShift: Math.ceil(cards / 24) + 10 });
  await seedSynthetic(ctx, fx, cards, 0.03);
  const tok = await login(ctx, 'exam');
  const r = await http('POST', `${ctx.urls.exam}/admin/allocation/run`, { token: tok, body: { examId: fx.examId } });
  const run = await waitAllocationRun(ctx, r.body.id);
  const total = run.allocated as number;
  check(total > 0, 'nothing allocated');
  const sum = async () => (await http('GET', `${ctx.urls.exam}/admin/admit-cards/summary?examId=${fx.examId}`, { token: tok })).body as Record<string, number>;
  ctx.log(`${total} admit cards queued; waiting until the run is roughly half done`);

  const half = await waitFor('generation to reach ~10-80%', async () => {
    const s = await sum();
    const ready = s.READY ?? 0;
    if (ready >= total) throw new AssertionFailure(`generation finished (${ready}/${total}) before the kill - increase --cards or lower ADMIT_CONCURRENCY`);
    return ready >= Math.max(3, total * 0.1) ? ready : undefined;
  }, { timeoutMs: 300_000, intervalMs: 300 });
  killService(ctx, 'admit-card-worker');
  await sleep(4000);
  const afterKill = (await sum()).READY ?? 0;
  ctx.log(`killed at ${half}/${total}; ${afterKill} ready after the kill`);
  check(afterKill < total, 'run completed even though the only worker was killed (increase --cards)');
  await sleep(4000);
  check(((await sum()).READY ?? 0) === afterKill, 'cards were still being produced with no worker running');
  startService(ctx, 'admit-card-worker');

  await waitFor('all cards READY after restart (leases of the killed worker expire, then work resumes)', async () => {
    const s = await sum();
    return (s.READY ?? 0) === total && !(s.PENDING ?? 0) && !(s.GENERATING ?? 0) ? s : undefined;
  }, { timeoutMs: 600_000, intervalMs: 2000 });
  const s = await sum();
  check((s.READY ?? 0) === total, `READY ${s.READY} != allocated ${total} (gap or duplicate)`);
  check(!(s.FAILED ?? 0) && !(s.INVALIDATED ?? 0), `unexpected FAILED/INVALIDATED cards: ${JSON.stringify(s)}`);
  await assertInvariants(ctx, ['exam']); // includes "at most one current card per candidate" and "card matches an active seat"
}

/* ------------------------------------------------------------------ 7. interrupted scan upload + duplicate batch */
async function s07(ctx: Ctx): Promise<void> {
  const fx = await setupExam(ctx, { districts: 3, centresPerDistrict: 1, shifts: 2, seatsPerCentreShift: 200 });
  await seedSynthetic(ctx, fx, 240, 0.02);
  const evalTok = await login(ctx, 'evaluator');
  const tok = await login(ctx, 'scan');
  const centreId = fx.centreIds[0]!;
  const shiftId = fx.shiftIds[0]!;
  const rolls = Array.from({ length: 200 }, (_, i) => rollNumber(ctx.seed, i, fx.examId));
  const sheets = generateSheets({ seed: ctx.seed, rollNumbers: rolls, corruptIndexes: [7, 77, 177] });
  const base = { apiBase: ctx.urls.exam, token: tok, centreId, shiftId, sheets, chunkSize: 20, log: ctx.log };
  const batchKey = createHash('sha256').update(`hub-1|${ctx.seed}|${Date.now()}`).digest('hex');
  const reviewsBefore = ((await http('GET', `${ctx.urls.exam}/scan/reviews`, { token: tok })).body.items as any[]).length;

  // (a) the connection dies after 3 of 10 chunks
  let broke = false;
  try { await uploadBatch({ ...base, batchKey, faults: { breakAfterChunks: 3, seed: ctx.seed } }); } catch (e) { broke = e instanceof SimulatedNetworkError; }
  check(broke, 'the simulated network failure did not interrupt the upload');
  const open = await http('POST', `${ctx.urls.exam}/scan/batches`, { token: tok, body: { batchKey, centreId, shiftId, expectedChunks: 10, expectedSheets: 200 } });
  check(open.body.receivedChunks.length === 3, `server should remember exactly 3 chunks, has ${open.body.receivedChunks.length}`);
  ctx.log('upload interrupted after 3/10 chunks; server remembers them');

  // (b) the hub reconnects and RESUMES over a bad network (random resets, in-transit corruption)
  const resumed = await uploadBatch({ ...base, batchKey, faults: { failRate: 0.4, corruptRate: 0.25, seed: ctx.seed, maxRetries: 12 } });
  check(resumed.chunksSkipped === 3 && resumed.chunksSent === 7, `resume should send only the 7 missing chunks (sent ${resumed.chunksSent}, skipped ${resumed.chunksSkipped})`);
  check(resumed.retries > 0, 'the poor-network simulation produced no retries');
  const c = resumed.completion as any;
  check(c.storedSheets === 200 && c.missingSheets === 0, `stored ${c.storedSheets}/200 sheets`);
  check(c.routedToScoring === 197, `expected 197 readable sheets routed to scoring, got ${c.routedToScoring}`);
  const sum = (await http('GET', `${ctx.urls.exam}/scan/batches/${resumed.batchId}`, { token: tok })).body;
  check(sum.sheets.ACCEPTED === 197 && sum.sheets.QUARANTINED === 3, `sheet states ${JSON.stringify(sum.sheets)}`);
  const reviews = ((await http('GET', `${ctx.urls.exam}/scan/reviews`, { token: tok })).body.items as any[]).filter((r) => r.reason === 'CORRUPT_IMAGE');
  check(reviews.length >= reviewsBefore + 3, 'corrupt sheets were not sent to the review queue');
  ctx.log(`resumed OK (${resumed.retries} retries); 3 corrupt sheets quarantined without blocking the other 197`);

  // (c) another hub uploads the SAME batch again
  const dup = await uploadBatch({ ...base, batchKey });
  check(dup.duplicateBatch && dup.chunksSent === 0, 'a duplicate batch upload was not recognised');
  // (d) ...or re-uploads the same sheets under a different batch key (the identity of a SHEET is what matters)
  const again = await uploadBatch({ ...base, batchKey: `${batchKey}-again` });
  check((again.completion as any).routedToScoring === 0, 'the same sheets uploaded twice were accepted twice');

  // evaluation must have received each readable sheet exactly once
  await waitFor('197 sheets in the evaluation read model', async () => ((await http('GET', `${ctx.urls.eval}/admin/sheets/count?examId=${fx.examId}`, { token: evalTok })).body.sheets === 197), { timeoutMs: 60_000 });
  await sleep(3000);
  const finalCount = (await http('GET', `${ctx.urls.eval}/admin/sheets/count?examId=${fx.examId}`, { token: evalTok })).body.sheets;
  check(finalCount === 197, `evaluation holds ${finalCount} sheets, expected exactly 197 (duplicates leaked through)`);
  await assertInvariants(ctx, ['exam', 'eval']);
}

/* ------------------------------------------------------------------ 10. revised key -> re-score -> re-normalise -> new revision */
const keyBody = (examId: string, shiftId: string, reason: string, status: 'PROVISIONAL' | 'FINAL', mod: (q: number) => { accepted: string[]; dropped: boolean }) => ({
  examId, shiftId, reason, status, questions: Array.from({ length: 150 }, (_, i) => ({ number: i + 1, ...mod(i + 1) })),
});

async function s10(ctx: Ctx): Promise<void> {
  const perShift = ctx.scale.sheetsPerShift;
  const fx = await setupExam(ctx, { districts: 3, centresPerDistrict: 1, shifts: 3, seatsPerCentreShift: 100 });
  const total = perShift * 3;
  await seedSynthetic(ctx, fx, total, 0.02);
  const scan = await login(ctx, 'scan'), ev = await login(ctx, 'evaluator'), ctl = await login(ctx, 'controller');
  const v1 = (q: number) => ({ accepted: ['A'], dropped: false });
  const keyV1: Record<number, string[]> = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [i + 1, ['A']]));

  for (let s = 0; s < 3; s++) {
    const rolls = Array.from({ length: total }, (_, i) => i).filter((i) => i % 3 === s).map((i) => rollNumber(ctx.seed, i, fx.examId));
    const sheets = generateSheets({ seed: ctx.seed + s, rollNumbers: rolls, correctShare: 0.45 + s * 0.1, key: keyV1 });
    await uploadBatch({ apiBase: ctx.urls.exam, token: scan, batchKey: createHash('sha256').update(`s10|${ctx.seed}|${fx.examId}|${s}`).digest('hex'), centreId: fx.centreIds[0]!, shiftId: fx.shiftIds[s]!, sheets, chunkSize: 20 });
  }
  await waitFor(`${total} sheets projected into evaluation`, async () => (await http('GET', `${ctx.urls.eval}/admin/sheets/count?examId=${fx.examId}`, { token: ev })).body.sheets === total, { timeoutMs: 90_000 });

  const publishKeys = async (reason: string, status: 'PROVISIONAL' | 'FINAL', mod: (q: number) => { accepted: string[]; dropped: boolean }) => {
    for (const shiftId of fx.shiftIds) {
      const r = await http('POST', `${ctx.urls.eval}/admin/answer-keys`, { token: ev, body: keyBody(fx.examId, shiftId, reason, status, mod) });
      check(r.status === 201, `publishing key failed ${r.status} ${JSON.stringify(r.body)}`);
    }
  };
  const runWorkflow = async (label: string) => {
    const r = await http('POST', `${ctx.urls.eval}/admin/scoring/start`, { token: ev, body: { examId: fx.examId, label } });
    check(r.status === 202, `scoring start failed ${r.status} ${JSON.stringify(r.body)}`);
    const wf = await waitFor(`workflow "${label}" to be READY_TO_PUBLISH`, async () => {
      const w = (await http('GET', `${ctx.urls.eval}/admin/scoring/workflows/${r.body.workflowId}`, { token: ev })).body;
      if (w.state === 'FAILED') throw new AssertionFailure(`workflow failed: ${w.lastError}`);
      return w.state === 'READY_TO_PUBLISH' ? w : undefined;
    }, { timeoutMs: 300_000, intervalMs: 1000 });
    check(wf.completedSheets === wf.totalSheets && wf.totalSheets === total, `scored ${wf.completedSheets}/${wf.totalSheets}, expected ${total}`);
    return wf;
  };
  const revisions = async () => (await http('GET', `${ctx.urls.eval}/admin/results/revisions?examId=${fx.examId}`, { token: ev })).body.items as any[];

  // ---- provisional key -> revision 1, published at an announced minute in the near future
  await publishKeys('provisional key', 'PROVISIONAL', v1);
  await runWorkflow('provisional answer key');
  const r1 = (await revisions()).find((r) => r.revisionNumber === 1);
  check(r1?.status === 'READY' && r1.candidateCount === total, 'revision 1 not built correctly');
  const status0 = (await http('GET', `${ctx.urls.eval}/results/status?examId=${fx.examId}`)).body;
  check(!status0.live, 'results visible before being published');
  const when = new Date(Date.now() + 6000).toISOString();
  const p1 = await http('POST', `${ctx.urls.eval}/admin/results/publish`, { token: ctl, body: { revisionId: r1.id, scheduledFor: when } });
  check(p1.status === 200, `publish r1 failed ${p1.status} ${JSON.stringify(p1.body)}`);
  check((await http('GET', `${ctx.urls.eval}/results/status?examId=${fx.examId}`)).body.live === false, 'results went live BEFORE the announced minute');
  await waitFor('results to go live at the announced time', async () => (await http('GET', `${ctx.urls.eval}/results/status?examId=${fx.examId}`)).body.live === true, { timeoutMs: 30_000, intervalMs: 250 });
  check((await http('POST', `${ctx.urls.eval}/admin/results/revisions/${r1.id}/verify`, { token: ev })).body.matches === true, 'revision 1 does not match its own history');
  const r1Rows = (await http('GET', `${ctx.urls.eval}/admin/results/revisions/${r1.id}/results?limit=5000`, { token: ev })).body.items as any[];
  ctx.log('revision 1 live');

  // ---- revised key: 3 answers changed (Q5,Q6,Q7 -> B) and Q10 dropped, in ALL shifts at once
  await publishKeys('expert review: Q5-Q7 answers corrected, Q10 dropped', 'FINAL', (q) => (q >= 5 && q <= 7 ? { accepted: ['B'], dropped: false } : q === 10 ? { accepted: [], dropped: true } : { accepted: ['A'], dropped: false }));
  const staleTry = await http('POST', `${ctx.urls.eval}/admin/results/publish`, { token: ctl, body: { revisionId: r1.id, scheduledFor: new Date().toISOString() } });
  check(staleTry.status === 200 && staleTry.body.alreadyPublished === true, 'republishing an already published revision should be a no-op');
  await runWorkflow('revised answer key');
  const revs = await revisions();
  const r2 = revs.find((r) => r.revisionNumber === 2);
  check(r2?.status === 'READY' && r2.candidateCount === total, 'revision 2 was not built');
  const keys = (await http('GET', `${ctx.urls.eval}/admin/answer-keys?examId=${fx.examId}`, { token: ev })).body;
  const newKeyIds = new Set(Object.values(keys.latest as Record<string, { versionId: string }>).map((v) => v.versionId));
  const r2Rows = (await http('GET', `${ctx.urls.eval}/admin/results/revisions/${r2.id}/results?limit=5000`, { token: ev })).body.items as any[];
  check(r2Rows.length === total, `revision 2 has ${r2Rows.length} rows, expected ${total}`);
  check(r2Rows.every((r) => newKeyIds.has(r.answerKeyVersionId)), 'some marks were NOT computed with the latest key of their shift (partial application!)');
  check(r2Rows.every((r) => r.sheetChecksum && r.normalisationId && r.algorithmVersion), 'a mark is missing its trace (sheet checksum / normalisation / algorithm)');
  check(r2Rows.some((r) => /dropped/.test(r.changeExplanation ?? '')), 'no candidate was told that a dropped question changed their marks');
  const changed = r2Rows.filter((r) => r.changeExplanation && !/unchanged/.test(r.changeExplanation)).length;
  check(changed > 0, 'no candidate has an explained change');
  ctx.log(`revision 2 built; ${changed}/${total} candidates have an explained change`);

  const p2 = await http('POST', `${ctx.urls.eval}/admin/results/publish`, { token: ctl, body: { revisionId: r2.id, scheduledFor: new Date().toISOString(), reason: 'answer key revised after objections' } });
  check(p2.status === 200 && p2.body.immediate === true, 'a correction to LIVE results must be visible immediately');
  const after = await revisions();
  check(after.find((r) => r.revisionNumber === 1)?.status === 'SUPERSEDED' && after.find((r) => r.revisionNumber === 2)?.status === 'PUBLISHED', 'revision statuses wrong after correction');
  check((await http('POST', `${ctx.urls.eval}/admin/results/revisions/${r2.id}/verify`, { token: ev })).body.matches === true, 'revision 2 does not match its own history');
  const r1After = (await http('GET', `${ctx.urls.eval}/admin/results/revisions/${r1.id}/results?limit=5000`, { token: ev })).body.items as any[];
  check(JSON.stringify(r1After) === JSON.stringify(r1Rows), 'revision 1 CHANGED after the correction (history must be immutable)');
  check((await http('POST', `${ctx.urls.eval}/admin/results/revisions/${r1.id}/verify`, { token: ev })).body.matches === true, 'revision 1 no longer reproducible');
  await assertInvariants(ctx, ['eval']);
}

export const SCENARIOS: Scenario[] = [
  { id: 1, name: 'Payment timeout, then duplicate success callbacks (one very late)', invariants: 'inv 1 (fee charged once)', run: s01 },
  { id: 2, name: 'Allocation: capacity never exceeded, accessibility met, deterministic re-run', invariants: 'inv 2, 3', run: s02 },
  { id: 4, name: 'Admit-card worker killed halfway; run finishes with no gaps/duplicates', invariants: 'inv 3, 8 (one valid card per seat)', run: s04 },
  { id: 7, name: 'Scan upload interrupted + resumed; duplicate batch; corrupt sheets', invariants: 'inv 4 (no sheet lost or duplicated)', run: s07 },
  { id: 10, name: 'Revised key (3 changed, 1 dropped): re-score, re-normalise, explained revision', invariants: 'inv 4, 5, 6, 7', run: s10 },
];
