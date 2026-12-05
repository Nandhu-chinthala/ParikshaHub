import Decimal from 'decimal.js';
import { enqueueEvent, writeAudit, type Db, type Tx } from '@parikshahub/database';
import { buildMeritList, canonicalJson, normalise, sha256Hex, type MeritEntry, type Stats } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import { bumpNamespace, cached, namespaceVersion } from '@parikshahub/platform';
import type { Deps } from '../container';
import { diffKeyVersions, latestKeyVersions } from './keys';

const PRODUCER = 'evaluation-service';
type Q = Db | Tx;

interface ScoredRow {
  id: string; applicationId: string; shiftId: string; sheetChecksum: string; answerKeyVersionId: string; algorithmVersion: string;
  correct: number; wrong: number; blank: number; dropped: number; raw: string; applicationNumber: string; fullName: string; dateOfBirth: string;
}
export interface RankedRow extends ScoredRow, MeritEntry { normalised: string }

const toStats = (count: number, mean: { toString(): string }, sd: { toString(): string }): Stats => ({ count, mean: new Decimal(mean.toString()), stdDev: new Decimal(sd.toString()) });

/**
 * PURE-FROM-HISTORY computation of the ranked result list: inputs are only the immutable Score rows and the stored
 * normalisation statistics. Building a revision and VERIFYING/REBUILDING one both call this, so a rebuild from the
 * system's own history matches the published list exactly.
 */
export async function computeRanked(db: Q, scoreVersionId: string, normalisationId: string): Promise<RankedRow[]> {
  const norm = await db.normalisationVersion.findUniqueOrThrow({ where: { id: normalisationId }, include: { shifts: true } });
  const overall = toStats(norm.candidateCount, norm.overallMean, norm.overallStdDev);
  const shiftStats = new Map(norm.shifts.map((s) => [s.shiftId, toStats(s.candidateCount, s.mean, s.stdDev)]));
  const rows = await db.$queryRaw<Array<Omit<ScoredRow, 'raw'> & { raw: string }>>`
    SELECT s.id, s."applicationId", s."shiftId", s."sheetChecksum", s."answerKeyVersionId"::text AS "answerKeyVersionId", s."algorithmVersion", s.correct, s.wrong, s.blank, s.dropped, s."rawMarks"::text AS raw,
           rc."applicationNumber", rc."fullName", rc."dateOfBirth"
    FROM eval."Score" s JOIN eval."ResultCandidate" rc ON rc."applicationId" = s."applicationId" WHERE s."scoreVersionId" = ${scoreVersionId}`;
  const expected = await db.score.count({ where: { scoreVersionId, applicationId: { not: null } } });
  if (rows.length !== expected) throw new Error(`${expected - rows.length} scored candidates have no candidate record yet; cannot build results`);
  const withNorm = rows.map((r) => {
    const st = shiftStats.get(r.shiftId);
    if (!st) throw new Error(`no statistics for shift ${r.shiftId}`);
    return { ...r, normalised: normalise(r.raw, st, overall).value };
  });
  const ranked = buildMeritList(withNorm.map((r) => ({ applicationId: r.applicationId, normalisedMarks: r.normalised, wrongAnswers: r.wrong, dateOfBirth: r.dateOfBirth })));
  const byApp = new Map(withNorm.map((r) => [r.applicationId, r]));
  return ranked.map((m) => ({ ...byApp.get(m.applicationId)!, ...m }));
}

export const fingerprintRanked = (rows: Array<{ applicationId: string; rank: number; normalised: string }>): string =>
  sha256Hex(canonicalJson(rows.map((r) => [r.rank, r.applicationId, r.normalised])));

function explain(prev: { raw: string; norm: string; rank: number } | undefined, cur: { raw: string; norm: string; rank: number }, keyDiff: { changed: number[]; dropped: number[] } | undefined): string | null {
  if (!prev) return null;
  const parts: string[] = [];
  if (!new Decimal(prev.raw).eq(cur.raw)) {
    let why = '';
    if (keyDiff && (keyDiff.changed.length || keyDiff.dropped.length)) {
      const bits: string[] = [];
      if (keyDiff.changed.length) bits.push(`the accepted answers for question(s) ${keyDiff.changed.join(', ')} were revised`);
      if (keyDiff.dropped.length) bits.push(`question(s) ${keyDiff.dropped.join(', ')} were dropped (everyone is credited +1 for a dropped question)`);
      why = ` because ${bits.join(' and ')} in the answer key for your shift`;
    }
    parts.push(`Raw marks changed from ${prev.raw} to ${cur.raw}${why}.`);
  }
  if (!new Decimal(prev.norm).eq(cur.norm)) parts.push(`Normalised marks changed from ${prev.norm} to ${cur.norm} because shift statistics were recomputed.`);
  if (prev.rank !== cur.rank) parts.push(`Your rank changed from ${prev.rank} to ${cur.rank}.`);
  return parts.length ? parts.join(' ') : 'Your marks and rank are unchanged in this revision.';
}

/**
 * BUILD A NEW RESULT REVISION (BUILDING_RESULTS -> READY_TO_PUBLISH). Always INSERTS a new numbered revision; previous
 * revisions and their candidate rows are never touched (DB triggers also forbid it). Visibility is a separate step.
 */
export async function buildRevision(deps: Deps, workflowId: string): Promise<void> {
  await deps.db.$transaction(async (tx) => {
    const wfRows = await tx.$queryRaw<Array<{ state: string; scoreVersionId: string }>>`SELECT state::text AS state, "scoreVersionId" FROM eval."RescoringWorkflow" WHERE id = ${workflowId} FOR UPDATE`;
    const wf = wfRows[0];
    if (!wf || wf.state !== 'BUILDING_RESULTS') return; // someone else already did it
    const sv = await tx.scoreVersion.findUniqueOrThrow({ where: { id: wf.scoreVersionId } });
    const norm = await tx.normalisationVersion.findFirstOrThrow({ where: { scoreVersionId: sv.id }, orderBy: { version: 'desc' } });
    const ranked = await computeRanked(tx, sv.id, norm.id);

    const list = await tx.meritList.upsert({ where: { examId: sv.examId }, create: { examId: sv.examId }, update: {} });
    const last = await tx.resultRevision.findFirst({ where: { meritListId: list.id }, orderBy: { revisionNumber: 'desc' } });
    const prevPublished = await tx.resultRevision.findFirst({ where: { meritListId: list.id, status: { in: ['PUBLISHED', 'SUPERSEDED'] } }, orderBy: { revisionNumber: 'desc' } });
    const keyVersionIds = Object.values(sv.keyVersions as Record<string, string>);
    const finals = await tx.answerKeyVersion.count({ where: { id: { in: keyVersionIds }, status: 'FINAL' } });
    const hadFinal = await tx.resultRevision.count({ where: { meritListId: list.id, kind: 'FINAL' } });
    const kind = hadFinal ? 'CORRECTION' : finals === keyVersionIds.length ? 'FINAL' : prevPublished ? 'CORRECTION' : 'PROVISIONAL';

    // Explain what changed relative to what candidates last SAW (the latest published revision).
    let prevRows = new Map<string, { raw: string; norm: string; rank: number }>();
    const keyDiffs = new Map<string, { changed: number[]; dropped: number[] }>();
    if (prevPublished) {
      const pr = await tx.$queryRaw<Array<{ applicationId: string; raw: string; norm: string; rank: number }>>`SELECT "applicationId", "rawMarks"::text AS raw, "normalisedMarks"::text AS norm, rank FROM eval."CandidateResult" WHERE "revisionId" = ${prevPublished.id}`;
      prevRows = new Map(pr.map((r) => [r.applicationId, r]));
      const prevSv = await tx.scoreVersion.findUniqueOrThrow({ where: { id: prevPublished.scoreVersionId } });
      for (const [shiftId, newKey] of Object.entries(sv.keyVersions as Record<string, string>)) {
        const oldKey = (prevSv.keyVersions as Record<string, string>)[shiftId];
        if (oldKey && oldKey !== newKey) keyDiffs.set(shiftId, await diffKeyVersions(tx as unknown as Db, oldKey, newKey));
      }
    }

    const rev = await tx.resultRevision.create({ data: { meritListId: list.id, examId: sv.examId, revisionNumber: (last?.revisionNumber ?? 0) + 1, kind, status: 'BUILDING', reason: sv.label, scoreVersionId: sv.id, normalisationId: norm.id, candidateCount: ranked.length, createdBy: 'system' } });
    for (let i = 0; i < ranked.length; i += 2000) {
      await tx.candidateResult.createMany({
        data: ranked.slice(i, i + 2000).map((r) => {
          const prev = prevRows.get(r.applicationId);
          return {
            revisionId: rev.id, applicationId: r.applicationId, applicationNumber: r.applicationNumber, fullName: r.fullName, rank: r.rank, rawMarks: r.raw, normalisedMarks: r.normalised,
            correct: r.correct, wrong: r.wrong, blank: r.blank, dropped: r.dropped, dateOfBirth: r.dateOfBirth, scoreId: r.id, sheetChecksum: r.sheetChecksum,
            answerKeyVersionId: r.answerKeyVersionId, algorithmVersion: r.algorithmVersion, normalisationId: norm.id,
            changeExplanation: explain(prev, { raw: r.raw, norm: r.normalised, rank: r.rank }, keyDiffs.get(r.shiftId)),
            previousNormalised: prev ? prev.norm : null,
          };
        }),
      });
    }
    await tx.meritListRevision.create({ data: { revisionId: rev.id, fingerprint: fingerprintRanked(ranked) } });
    await tx.resultRevision.update({ where: { id: rev.id }, data: { status: 'READY' } });
    await tx.rescoringWorkflow.update({ where: { id: workflowId }, data: { state: 'READY_TO_PUBLISH' } });
    await writeAudit(tx, 'eval', { action: 'result.revision.built', entityType: 'ResultRevision', entityId: rev.id, metadata: { revisionNumber: rev.revisionNumber, kind, candidates: ranked.length } });
  }, { timeout: 600_000, maxWait: 30_000 });
}

/**
 * PUBLISH (or schedule) a built revision. INVARIANT 6: refuses unless every eligible sheet has been scored against the
 * LATEST key version of EVERY shift. INVARIANT 7: a live exam gets a numbered correction visible at once; the old
 * revision is kept (SUPERSEDED), never overwritten. The single ActiveResult row is the atomic visibility gate.
 */
export async function publishRevision(deps: Deps, actorId: string, input: { revisionId: string; scheduledFor: Date; reason?: string }) {
  const out = await deps.db.$transaction(async (tx) => {
    const rev = await tx.resultRevision.findUnique({ where: { id: input.revisionId } });
    if (!rev) throw AppError.notFound('Revision not found');
    if (rev.status === 'PUBLISHED') return { already: true as const, rev };
    if (rev.status !== 'READY') throw AppError.conflict(`Revision is ${rev.status}, not READY`);
    const sv = await tx.scoreVersion.findUniqueOrThrow({ where: { id: rev.scoreVersionId } });
    const latest = await latestKeyVersions(tx as unknown as Db, rev.examId);
    const stale = Object.entries(sv.keyVersions as Record<string, string>).filter(([shift, vid]) => latest[shift]?.versionId !== vid).map(([s]) => s);
    if (stale.length) throw AppError.conflict('A newer answer key exists for some shifts; re-score before publishing', { staleShifts: stale });
    const shiftIds = Object.keys(sv.keyVersions as Record<string, string>);
    const eligible = await tx.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM eval."ScannedSheet" s LEFT JOIN eval."AttendanceFlag" a ON a."applicationId" = s."applicationId"
      WHERE s."shiftId" = ANY(${shiftIds}::text[]) AND NOT s."flaggedAbsent" AND COALESCE(a.absent, false) = false`;
    const scored = await tx.score.count({ where: { scoreVersionId: sv.id } });
    if (Number(eligible[0]?.n ?? 0) !== scored) throw AppError.conflict('Not every sheet has been scored against the current key', { eligibleSheets: Number(eligible[0]?.n ?? 0), scored });

    const now = deps.clock.now();
    const active = await tx.activeResult.findUnique({ where: { examId: rev.examId } });
    const live = !!active && active.scheduledFor.getTime() <= now.getTime();
    const effective = live ? active!.scheduledFor : input.scheduledFor; // a correction to a LIVE result is visible immediately
    if (active && active.activeRevisionId !== rev.id) await tx.resultRevision.update({ where: { id: active.activeRevisionId }, data: { status: 'SUPERSEDED' } });
    await tx.resultRevision.update({ where: { id: rev.id }, data: { status: 'PUBLISHED', publishedAt: effective } });
    await tx.activeResult.upsert({ where: { examId: rev.examId }, create: { examId: rev.examId, activeRevisionId: rev.id, scheduledFor: effective }, update: { activeRevisionId: rev.id, scheduledFor: effective } });
    await tx.publicationSchedule.upsert({ where: { examId: rev.examId }, create: { examId: rev.examId, scheduledFor: effective, revisionId: rev.id, createdBy: actorId }, update: { scheduledFor: effective, revisionId: rev.id } });
    await tx.publicationRevision.create({ data: { examId: rev.examId, revisionId: rev.id, revisionNumber: rev.revisionNumber, reason: input.reason ?? rev.reason, publishedBy: actorId } });
    if (!active) await enqueueEvent(tx, 'eval', 'result.published.v1', { examId: rev.examId, revisionId: rev.id, revisionNumber: rev.revisionNumber, kind: rev.kind }, { producer: PRODUCER });
    else {
      const changed = await tx.candidateResult.count({ where: { revisionId: rev.id, changeExplanation: { not: null } } });
      await enqueueEvent(tx, 'eval', 'result.revised.v1', { examId: rev.examId, revisionId: rev.id, revisionNumber: rev.revisionNumber, reason: input.reason ?? rev.reason, changedCandidates: changed }, { producer: PRODUCER });
    }
    await writeAudit(tx, 'eval', { actorId, action: 'result.published', entityType: 'ResultRevision', entityId: rev.id, metadata: { revisionNumber: rev.revisionNumber, scheduledFor: effective.toISOString() } });
    return { already: false as const, rev, effective, live };
  }, { timeout: 60_000 });
  await bumpNamespace(deps.redis, deps.logger, `results:${out.rev.examId}`);
  return out;
}

/**
 * RESULT LOOKUP FOR A CANDIDATE - served ONLY from the evaluation read model (no scoring service involved).
 * The gate and the data come from the same revision pointer, so every request sees the same active revision; before the
 * announced minute nothing is returned at all (404, indistinguishable from "no result").
 */
export async function lookupResult(deps: Deps, candidateId: string) {
  const rc = await deps.db.resultCandidate.findFirst({ where: { candidateId } });
  if (!rc) throw AppError.notFound('Result not available');
  const gate = await deps.db.$queryRaw<Array<{ examId: string; activeRevisionId: string; scheduledFor: Date }>>`
    SELECT ar."examId", ar."activeRevisionId", ar."scheduledFor" FROM eval."ActiveResult" ar
    JOIN eval."CandidateResult" cr ON cr."revisionId" = ar."activeRevisionId" WHERE cr."applicationId" = ${rc.applicationId} LIMIT 1`; // the gate of THIS candidate's exam
  const g = gate[0];
  if (!g || g.scheduledFor.getTime() > deps.clock.now().getTime()) throw AppError.notFound('Results have not been published yet');
  const ver = await namespaceVersion(deps.redis, `results:${g.examId}`);
  return cached(deps.redis, deps.logger, `res:${ver}:${g.activeRevisionId}:${rc.applicationId}`, 60, async () => {
    const rows = await deps.db.$queryRaw<Array<Record<string, unknown>>>`
      SELECT cr.rank, cr."rawMarks"::text AS "rawMarks", cr."normalisedMarks"::text AS "normalisedMarks", cr.correct, cr.wrong, cr.blank, cr.dropped, cr."applicationNumber", cr."fullName",
             cr."sheetChecksum", cr."algorithmVersion", cr."normalisationId", cr."changeExplanation", cr."previousNormalised"::text AS "previousNormalised",
             rr."revisionNumber", rr.kind::text AS kind, rr.reason, rr."publishedAt", akv.version AS "answerKeyVersion"
      FROM eval."CandidateResult" cr JOIN eval."ResultRevision" rr ON rr.id = cr."revisionId" JOIN eval."AnswerKeyVersion" akv ON akv.id = cr."answerKeyVersionId"
      WHERE cr."revisionId" = ${g.activeRevisionId} AND cr."applicationId" = ${rc.applicationId}`;
    const r = rows[0];
    if (!r) throw AppError.notFound('No result for this candidate');
    const history = await deps.db.$queryRaw<Array<Record<string, unknown>>>`
      SELECT rr."revisionNumber", rr.kind::text AS kind, rr.reason, rr."publishedAt", cr.rank, cr."normalisedMarks"::text AS "normalisedMarks", cr."rawMarks"::text AS "rawMarks", cr."changeExplanation"
      FROM eval."CandidateResult" cr JOIN eval."ResultRevision" rr ON rr.id = cr."revisionId"
      WHERE cr."applicationId" = ${rc.applicationId} AND rr.status IN ('PUBLISHED','SUPERSEDED') ORDER BY rr."revisionNumber"`;
    return { published: true, ...r, history };
  });
}

/** Independent re-derivation of a stored revision from history; the scenario "merit list deleted and rebuilt" relies on this. */
export async function verifyRevision(db: Db, revisionId: string) {
  const rev = await db.resultRevision.findUnique({ where: { id: revisionId } });
  if (!rev) throw AppError.notFound('Revision not found');
  const ranked = await computeRanked(db, rev.scoreVersionId, rev.normalisationId);
  const stored = await db.meritListRevision.findUnique({ where: { revisionId } });
  const rebuilt = fingerprintRanked(ranked);
  const rows = await db.$queryRaw<Array<{ applicationId: string; rank: number; norm: string }>>`SELECT "applicationId", rank, "normalisedMarks"::text AS norm FROM eval."CandidateResult" WHERE "revisionId" = ${revisionId}`;
  const published = new Map(rows.map((r) => [r.applicationId, r]));
  const mismatches = ranked.filter((r) => { const p = published.get(r.applicationId); return !p || p.rank !== r.rank || p.norm !== r.normalised; }).length;
  return { revisionNumber: rev.revisionNumber, rebuiltFingerprint: rebuilt, storedFingerprint: stored?.fingerprint ?? null, matches: stored?.fingerprint === rebuilt && mismatches === 0 && rows.length === ranked.length, mismatches, candidates: ranked.length };
}

export async function evalInvariants(db: Db) {
  const scoresMissingTrace = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM eval."Score" WHERE "sheetChecksum" IS NULL OR "answerKeyVersionId" IS NULL OR "algorithmVersion" IS NULL`;
  const resultsMissingTrace = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM eval."CandidateResult" WHERE "sheetChecksum" IS NULL OR "answerKeyVersionId" IS NULL OR "normalisationId" IS NULL OR "algorithmVersion" IS NULL`;
  const duplicateScores = await db.$queryRaw<Array<{ sheetId: string }>>`SELECT "sheetId" FROM eval."Score" GROUP BY "scoreVersionId", "sheetId" HAVING count(*) > 1`;
  const activeNotPublished = await db.$queryRaw<Array<{ examId: string }>>`SELECT ar."examId" FROM eval."ActiveResult" ar JOIN eval."ResultRevision" rr ON rr.id = ar."activeRevisionId" WHERE rr.status <> 'PUBLISHED'`;
  const publishedWithoutReason = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM eval."ResultRevision" WHERE status IN ('PUBLISHED','SUPERSEDED') AND (reason IS NULL OR reason = '')`;
  const v = { scoresMissingTrace, resultsMissingTrace, duplicateScores, activeNotPublished, publishedWithoutReason };
  return { ok: Object.values(v).every((a) => a.length === 0), violations: v };
}
