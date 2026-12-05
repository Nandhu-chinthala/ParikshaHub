import { z } from 'zod';
import { writeAudit, type Db } from '@parikshahub/database';
import { QUESTIONS_PER_SHIFT, type AnswerKeyMap } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';

export const keySchema = z.object({
  examId: z.string().uuid(),
  shiftId: z.string().uuid(),
  status: z.enum(['PROVISIONAL', 'FINAL']).default('PROVISIONAL'),
  reason: z.string().min(3).max(500),
  questions: z.array(z.object({
    number: z.number().int().min(1).max(QUESTIONS_PER_SHIFT),
    /** One or MORE accepted options (multiple correct answers). Empty only when `dropped`. */
    accepted: z.array(z.enum(['A', 'B', 'C', 'D', 'E'])).max(5),
    dropped: z.boolean().default(false),
  })).length(QUESTIONS_PER_SHIFT),
}).superRefine((v, ctx) => {
  const nums = new Set(v.questions.map((q) => q.number));
  if (nums.size !== QUESTIONS_PER_SHIFT) ctx.addIssue({ code: 'custom', message: 'questions must be numbered 1..150 exactly once' });
  v.questions.forEach((q, i) => { if (!q.dropped && q.accepted.length === 0) ctx.addIssue({ code: 'custom', path: ['questions', i], message: 'a non-dropped question needs at least one accepted answer' }); });
});

/**
 * Publishes a NEW immutable key version (versions are rows, not code; a DB trigger forbids UPDATE/DELETE on them).
 * The version number is assigned under a row lock on AnswerKey so concurrent publishes get distinct, gapless numbers.
 */
export async function publishAnswerKeyVersion(deps: Deps, actorId: string, input: z.infer<typeof keySchema>) {
  const shift = await deps.db.shiftCatalog.findUnique({ where: { shiftId: input.shiftId } });
  if (!shift || shift.examId !== input.examId) throw AppError.validation('Unknown shift for this exam');
  return deps.db.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO eval."AnswerKey" (id, "examId", "shiftId") VALUES (gen_random_uuid(), ${input.examId}::uuid, ${input.shiftId}::uuid) ON CONFLICT ("examId", "shiftId") DO NOTHING`;
    const key = (await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM eval."AnswerKey" WHERE "examId" = ${input.examId}::uuid AND "shiftId" = ${input.shiftId}::uuid FOR UPDATE`)[0]!;
    const last = await tx.answerKeyVersion.findFirst({ where: { answerKeyId: key.id }, orderBy: { version: 'desc' } });
    const version = (last?.version ?? 0) + 1;
    const v = await tx.answerKeyVersion.create({ data: { answerKeyId: key.id, version, status: input.status, reason: input.reason, createdBy: actorId } });
    await tx.answerKeyQuestion.createMany({ data: input.questions.map((q) => ({ versionId: v.id, questionNumber: q.number, acceptedAnswers: q.dropped ? [] : q.accepted, dropped: q.dropped })) });
    await writeAudit(tx, 'eval', { actorId, action: 'answerkey.version.published', entityType: 'AnswerKeyVersion', entityId: v.id, metadata: { shiftId: input.shiftId, version, status: input.status, reason: input.reason } });
    return { versionId: v.id, version, shiftId: input.shiftId, status: input.status };
  }, { timeout: 30_000 });
}

export async function loadKeyMap(db: Db, versionId: string): Promise<AnswerKeyMap> {
  const rows = await db.answerKeyQuestion.findMany({ where: { versionId } });
  const map: AnswerKeyMap = {};
  for (const r of rows) map[r.questionNumber] = { accepted: r.acceptedAnswers, dropped: r.dropped };
  return map;
}

/** Latest version per shift of an exam. */
export async function latestKeyVersions(db: Db, examId: string): Promise<Record<string, { versionId: string; version: number; status: string }>> {
  const rows = await db.$queryRaw<Array<{ shiftId: string; id: string; version: number; status: string }>>`
    SELECT DISTINCT ON (k."shiftId") k."shiftId", v.id, v.version, v.status::text AS status
    FROM eval."AnswerKey" k JOIN eval."AnswerKeyVersion" v ON v."answerKeyId" = k.id WHERE k."examId" = ${examId}::uuid ORDER BY k."shiftId", v.version DESC`;
  return Object.fromEntries(rows.map((r) => [r.shiftId, { versionId: r.id, version: r.version, status: r.status }]));
}

/** Which questions differ between two key versions (changed accepted answers, or newly dropped). Used to EXPLAIN mark changes. */
export async function diffKeyVersions(db: Db, oldVersionId: string, newVersionId: string): Promise<{ changed: number[]; dropped: number[] }> {
  const [a, b] = await Promise.all([loadKeyMap(db, oldVersionId), loadKeyMap(db, newVersionId)]);
  const changed: number[] = [], dropped: number[] = [];
  for (let q = 1; q <= QUESTIONS_PER_SHIFT; q++) {
    const x = a[q], y = b[q];
    if (!x || !y) continue;
    if (!x.dropped && y.dropped) dropped.push(q);
    else if (x.dropped !== y.dropped || [...x.accepted].sort().join() !== [...y.accepted].sort().join()) changed.push(q);
  }
  return { changed, dropped };
}
