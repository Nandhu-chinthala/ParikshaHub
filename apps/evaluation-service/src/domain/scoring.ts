import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { writeAudit, type Db } from '@parikshahub/database';
import { NORMALISATION_FORMULA_VERSION, SCORING_ALGORITHM_VERSION, computeStats, scoreSheet, type AnswerKeyMap, type Responses } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';
import { latestKeyVersions, loadKeyMap } from './keys';

/**
 * START (OR RESTART) SCORING FOR AN EXAM - the entry point of "revised key -> re-score -> re-normalise -> republish".
 *  1. Freeze which key version each shift will be scored with (ScoreVersion.keyVersions) - ALL shifts at once, so a
 *     revised key can never be applied to two shifts but not the third (last year's failure).
 *  2. Create a durable RescoringWorkflow (state machine, survives restarts).
 *  3. Fan out one `rescoring.requested` event per sheet using ONE set-based INSERT into the outbox (same transaction),
 *     so 3 lakh sheets cost one statement, and either all jobs exist or none do.
 */
export async function startScoring(deps: Deps, actorId: string, input: { examId: string; label: string }) {
  const shifts = await deps.db.shiftCatalog.findMany({ where: { examId: input.examId } });
  if (!shifts.length) throw AppError.validation('Unknown exam (no shifts known)');
  const keys = await latestKeyVersions(deps.db, input.examId);
  const missing = shifts.filter((s) => !keys[s.shiftId]);
  if (missing.length) throw AppError.conflict('Every shift needs an answer key before scoring', { shiftsWithoutKey: missing.map((m) => m.code) });
  const keyVersions = Object.fromEntries(shifts.map((s) => [s.shiftId, keys[s.shiftId]!.versionId]));

  return deps.db.$transaction(async (tx) => {
    // Another workflow still running for this exam would race on publication; refuse (re-run after it finishes).
    const running = await tx.rescoringWorkflow.findFirst({ where: { state: { in: ['QUEUED', 'RESCORING', 'NORMALISING', 'BUILDING_RESULTS'] }, scoreVersion: { examId: input.examId } } });
    if (running) throw AppError.conflict('A scoring workflow is already running for this exam', { workflowId: running.id, state: running.state });

    const sv = await tx.scoreVersion.create({ data: { examId: input.examId, label: input.label, algorithmVersion: SCORING_ALGORITHM_VERSION, keyVersions } });
    const wf = await tx.rescoringWorkflow.create({ data: { scoreVersionId: sv.id, answerKeyVersionId: Object.values(keyVersions)[0] ?? '', state: 'RESCORING' } });
    const corr = randomUUID();
    const total = await tx.$executeRaw`
      INSERT INTO eval."OutboxEvent" (id, "eventType", envelope, "createdAt", attempts)
      SELECT j.id, 'rescoring.requested.v1',
             jsonb_build_object('eventId', j.id, 'type', 'rescoring.requested', 'version', 1, 'occurredAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
               'producer', 'evaluation-service', 'correlationId', ${corr}::text, 'causationId', NULL, 'traceId', ${corr}::text,
               'payload', jsonb_build_object('workflowId', ${wf.id}::text, 'sheetId', j."sheetId", 'answerKeyVersionId', ${JSON.stringify(keyVersions)}::jsonb ->> j."shiftId")),
             now(), 0
      FROM (SELECT gen_random_uuid() AS id, s."sheetId", s."shiftId" FROM eval."ScannedSheet" s
            LEFT JOIN eval."AttendanceFlag" a ON a."applicationId" = s."applicationId"
            WHERE s."shiftId" = ANY(${shifts.map((s) => s.shiftId)}::text[]) AND NOT s."flaggedAbsent" AND COALESCE(a.absent, false) = false) j`;
    await tx.rescoringWorkflow.update({ where: { id: wf.id }, data: { totalSheets: total } });
    await writeAudit(tx, 'eval', { actorId, action: 'scoring.started', entityType: 'RescoringWorkflow', entityId: wf.id, metadata: { label: input.label, keyVersions, sheets: total } });
    return { workflowId: wf.id, scoreVersionId: sv.id, totalSheets: total, keyVersions };
  }, { timeout: 120_000 });
}

const keyCache = new Map<string, AnswerKeyMap>();
async function keyFor(db: Db, versionId: string): Promise<AnswerKeyMap> {
  let k = keyCache.get(versionId);
  if (!k) { k = await loadKeyMap(db, versionId); keyCache.set(versionId, k); } // key versions are immutable => safe to cache forever
  return k;
}

/**
 * SCORING WORKER LOGIC for one sheet - idempotent and crash-safe:
 *  - Score has UNIQUE(scoreVersionId, sheetId) and is written with ON CONFLICT DO NOTHING, so scoring the same sheet twice
 *    for the same scoring version is impossible, however often the message is redelivered.
 *  - The progress counter is incremented in the SAME transaction and ONLY when the insert actually happened, so
 *    completedSheets is exact even with duplicates and crashes (a worker killed mid-way loses nothing: unacked messages
 *    are redelivered and already-scored sheets are skipped).
 */
export async function scoreOneSheet(deps: Deps, workflowId: string, sheetId: string): Promise<'scored' | 'duplicate' | 'skipped-absent'> {
  const wf = await deps.db.rescoringWorkflow.findUnique({ where: { id: workflowId }, include: { scoreVersion: true } });
  if (!wf) throw new Error(`workflow ${workflowId} not found`);
  const sheet = await deps.db.scannedSheet.findUnique({ where: { sheetId } });
  if (!sheet) throw new Error(`sheet ${sheetId} not projected yet`);
  const att = sheet.applicationId ? await deps.db.attendanceFlag.findUnique({ where: { applicationId: sheet.applicationId } }) : null;
  if (att?.absent) {
    // Marked absent after the workflow started: flag, do not score; shrink the expected total so completion still works.
    await deps.db.rescoringWorkflow.update({ where: { id: workflowId }, data: { totalSheets: { decrement: 1 } } });
    return 'skipped-absent';
  }
  const keyVersionId = (wf.scoreVersion.keyVersions as Record<string, string>)[sheet.shiftId];
  if (!keyVersionId) throw new Error(`no key version for shift ${sheet.shiftId}`);
  const key = await keyFor(deps.db, keyVersionId);
  const responses: Responses = {};
  for (const [q, a] of Object.entries(sheet.responses as Record<string, string | null>)) responses[Number(q)] = a;
  const b = scoreSheet(responses, key);

  return deps.db.$transaction(async (tx) => {
    const n = await tx.$executeRaw`
      INSERT INTO eval."Score" (id, "scoreVersionId", "sheetId", "applicationId", "shiftId", "sheetChecksum", "answerKeyVersionId", "algorithmVersion", correct, wrong, blank, dropped, "rawMarks", details, "createdAt")
      VALUES (gen_random_uuid(), ${wf.scoreVersionId}::uuid, ${sheetId}, ${sheet.applicationId}, ${sheet.shiftId}, ${sheet.checksum}, ${keyVersionId}::uuid, ${wf.scoreVersion.algorithmVersion},
              ${b.correct}, ${b.wrong}, ${b.blank}, ${b.dropped}, ${b.rawMarks}::numeric, ${JSON.stringify({ perQuestion: b.perQuestion })}::jsonb, now())
      ON CONFLICT ("scoreVersionId", "sheetId") DO NOTHING`;
    if (n === 0) return 'duplicate' as const;
    await tx.$executeRaw`UPDATE eval."RescoringWorkflow" SET "completedSheets" = "completedSheets" + 1, "updatedAt" = now() WHERE id = ${workflowId}::uuid`;
    return 'scored' as const;
  });
}

/**
 * NORMALISATION STEP (RESCORING -> BUILDING_RESULTS). Runs only when every sheet has a score. Writes a NEW immutable
 * NormalisationVersion + per-shift statistics; nothing earlier is touched. The row lock on the workflow makes the step
 * safe to attempt from several instances: the loser sees the state already advanced and does nothing.
 */
async function normaliseStep(deps: Deps, workflowId: string): Promise<boolean> {
  return deps.db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ state: string; completedSheets: number; totalSheets: number; scoreVersionId: string }>>`
      SELECT state::text AS state, "completedSheets", "totalSheets", "scoreVersionId" FROM eval."RescoringWorkflow" WHERE id = ${workflowId}::uuid FOR UPDATE`;
    const wf = locked[0];
    if (!wf || wf.state !== 'RESCORING' || wf.completedSheets < wf.totalSheets) return false;
    const scores = await tx.$queryRaw<Array<{ shiftId: string; raw: string }>>`SELECT "shiftId", "rawMarks"::text AS raw FROM eval."Score" WHERE "scoreVersionId" = ${wf.scoreVersionId}::uuid AND "applicationId" IS NOT NULL`;
    if (scores.length === 0) throw new Error('no scores to normalise');
    const overall = computeStats(scores.map((s) => s.raw));
    const version = (await tx.normalisationVersion.count({ where: { scoreVersionId: wf.scoreVersionId } })) + 1;
    const norm = await tx.normalisationVersion.create({ data: { scoreVersionId: wf.scoreVersionId, version, formulaVersion: NORMALISATION_FORMULA_VERSION, overallMean: overall.mean.toFixed(10), overallStdDev: overall.stdDev.toFixed(10), candidateCount: overall.count } });
    const byShift = new Map<string, string[]>();
    for (const s of scores) (byShift.get(s.shiftId) ?? byShift.set(s.shiftId, []).get(s.shiftId)!).push(s.raw);
    for (const [shiftId, raws] of byShift) {
      const st = computeStats(raws);
      await tx.shiftStatistics.create({ data: { normalisationId: norm.id, shiftId, candidateCount: st.count, mean: st.mean.toFixed(10), stdDev: st.stdDev.toFixed(10), zeroSdPolicyApplied: st.stdDev.isZero() } });
    }
    await tx.rescoringWorkflow.update({ where: { id: workflowId }, data: { state: 'BUILDING_RESULTS' } });
    return true;
  }, { timeout: 300_000 });
}

/** Drives every workflow forward one step. Called by the sweeper loop; idempotent and safe to call from many instances. */
export async function advanceWorkflows(deps: Deps, buildRevision: (deps: Deps, workflowId: string) => Promise<void>): Promise<number> {
  let moved = 0;
  const open = await deps.db.rescoringWorkflow.findMany({ where: { state: { in: ['RESCORING', 'BUILDING_RESULTS'] } }, select: { id: true, state: true } });
  for (const w of open) {
    try {
      if (w.state === 'RESCORING' && (await normaliseStep(deps, w.id))) moved++;
      const cur = await deps.db.rescoringWorkflow.findUnique({ where: { id: w.id }, select: { state: true } });
      if (cur?.state === 'BUILDING_RESULTS') { await buildRevision(deps, w.id); moved++; }
    } catch (err) {
      deps.logger.error({ err, workflowId: w.id }, 'workflow step failed; will retry on next sweep');
      await deps.db.rescoringWorkflow.update({ where: { id: w.id }, data: { lastError: String((err as Error).message).slice(0, 500) } }).catch(() => undefined);
    }
  }
  return moved;
}

export async function workflowStatus(db: Db, workflowId: string) {
  const w = await db.rescoringWorkflow.findUnique({ where: { id: workflowId } });
  if (!w) throw AppError.notFound('Workflow not found');
  return { ...w, percent: w.totalSheets ? Math.round((w.completedSheets / w.totalSheets) * 1000) / 10 : 100 };
}

export { Decimal };
