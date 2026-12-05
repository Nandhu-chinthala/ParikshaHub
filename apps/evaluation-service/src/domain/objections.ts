import { z } from 'zod';
import { enqueueEvent, writeAudit, type Db } from '@parikshahub/database';
import { QUESTIONS_PER_SHIFT } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import type { AuthUser } from '@parikshahub/platform';
import type { Deps } from '../container';
import { latestKeyVersions } from './keys';

const PRODUCER = 'evaluation-service';

export const objectionSchema = z.object({
  questionNumber: z.number().int().min(1).max(QUESTIONS_PER_SHIFT),
  claimedAnswer: z.enum(['A', 'B', 'C', 'D', 'E']),
  justification: z.string().min(10).max(2000),
});

/**
 * Candidate files an objection against the key version CURRENT at filing time. It starts as PENDING_PAYMENT; the ₹100 fee is
 * paid through the application service, whose `objection.paid` event moves it to PAID. Only PAID objections reach reviewers.
 */
export async function createObjection(deps: Deps, user: AuthUser, input: z.infer<typeof objectionSchema>) {
  const rc = await deps.db.resultCandidate.findFirst({ where: { candidateId: user.candidateId ?? '' } });
  if (!rc) throw AppError.notFound('No application found');
  const sheet = await deps.db.scannedSheet.findFirst({ where: { applicationId: rc.applicationId } });
  if (!sheet) throw AppError.conflict('Your answer sheet has not been processed yet');
  const shift = await deps.db.shiftCatalog.findUniqueOrThrow({ where: { shiftId: sheet.shiftId } });
  const key = (await latestKeyVersions(deps.db, shift.examId))[sheet.shiftId];
  if (!key) throw AppError.conflict('No answer key has been published for your shift yet');
  try {
    return await deps.db.$transaction(async (tx) => {
      const o = await tx.objection.create({ data: { applicationId: rc.applicationId, candidateId: rc.candidateId, shiftId: sheet.shiftId, questionNumber: input.questionNumber, answerKeyVersionId: key.versionId, claimedAnswer: input.claimedAnswer, justification: input.justification } });
      await enqueueEvent(tx, 'eval', 'objection.created.v1', { objectionId: o.id, applicationId: o.applicationId, candidateId: o.candidateId }, { producer: PRODUCER });
      return { objectionId: o.id, applicationId: o.applicationId, status: o.status, feePaise: 10_000, keyVersion: key.version };
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002') throw AppError.conflict('You have already objected to this question for this answer key version');
    throw e;
  }
}

/**
 * Expert decision. Idempotent: ObjectionDecision.objectionId is UNIQUE, so a second decision (double click, retry) is
 * rejected. Upholding emits `objection.upheld` ONCE; the application service turns it into exactly one ₹100 refund
 * (UNIQUE on Refund.paymentId). Rejected objections are not refunded.
 */
export async function decideObjection(deps: Deps, actorId: string, objectionId: string, input: { upheld: boolean; reason: string }) {
  return deps.db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ status: string; feePaymentId: string | null; applicationId: string }>>`SELECT status::text AS status, "feePaymentId", "applicationId" FROM eval."Objection" WHERE id = ${objectionId}::uuid FOR UPDATE`;
    const o = rows[0];
    if (!o) throw AppError.notFound('Objection not found');
    if (o.status === 'UPHELD' || o.status === 'REJECTED') throw AppError.conflict('Objection already decided');
    if (o.status !== 'PAID' || !o.feePaymentId) throw AppError.conflict('Objection fee has not been paid');
    await tx.objectionDecision.create({ data: { objectionId, upheld: input.upheld, decidedBy: actorId, reason: input.reason } });
    await tx.objection.update({ where: { id: objectionId }, data: { status: input.upheld ? 'UPHELD' : 'REJECTED' } });
    if (input.upheld) await enqueueEvent(tx, 'eval', 'objection.upheld.v1', { objectionId, applicationId: o.applicationId, paymentId: o.feePaymentId }, { producer: PRODUCER });
    await writeAudit(tx, 'eval', { actorId, action: 'objection.decided', entityType: 'Objection', entityId: objectionId, metadata: input });
    return { objectionId, decision: input.upheld ? 'UPHELD' : 'REJECTED' };
  });
}

/**
 * Department view: the selected candidates for ITS vacancies from the ACTIVE published revision, plus how the selection
 * changed versus the previous published revision. Gate-checked like candidate lookups. Departments only ever see their own.
 */
export async function departmentSelection(deps: Deps, departmentId: string) {
  const vac = await deps.db.departmentVacancy.findMany({ where: { departmentId } });
  if (!vac.length) return { published: false, posts: [] as unknown[] };
  const gate = await deps.db.activeResult.findUnique({ where: { examId: vac[0]!.examId } });
  if (!gate || gate.scheduledFor.getTime() > deps.clock.now().getTime()) return { published: false, posts: [] };
  const rev = await deps.db.resultRevision.findUniqueOrThrow({ where: { id: gate.activeRevisionId } });
  const prev = await deps.db.resultRevision.findFirst({ where: { meritListId: rev.meritListId, revisionNumber: { lt: rev.revisionNumber }, status: { in: ['PUBLISHED', 'SUPERSEDED'] } }, orderBy: { revisionNumber: 'desc' } });
  const posts = [];
  for (const v of vac) {
    const cur = await deps.db.candidateResult.findMany({ where: { revisionId: rev.id, rank: { lte: v.vacancies } }, orderBy: { rank: 'asc' }, select: { applicationNumber: true, fullName: true, rank: true, normalisedMarks: true } });
    let changes: { added: string[]; withdrawn: string[] } = { added: [], withdrawn: [] };
    if (prev) {
      const before = await deps.db.candidateResult.findMany({ where: { revisionId: prev.id, rank: { lte: v.vacancies } }, select: { applicationNumber: true } });
      const b = new Set(before.map((x) => x.applicationNumber)), c = new Set(cur.map((x) => x.applicationNumber));
      changes = { added: [...c].filter((x) => !b.has(x)), withdrawn: [...b].filter((x) => !c.has(x)) };
    }
    posts.push({ postName: v.postName, vacancies: v.vacancies, selected: cur.map((x) => ({ ...x, normalisedMarks: x.normalisedMarks.toString() })), changesSincePreviousRevision: changes });
  }
  return { published: true, revisionNumber: rev.revisionNumber, kind: rev.kind, reason: rev.reason, posts };
}

export async function revisionList(db: Db, examId: string) {
  return db.resultRevision.findMany({ where: { examId }, orderBy: { revisionNumber: 'desc' }, select: { id: true, revisionNumber: true, kind: true, status: true, reason: true, candidateCount: true, createdAt: true, publishedAt: true } });
}
