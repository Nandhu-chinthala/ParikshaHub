import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '@parikshahub/shared';
import { authenticate, rateLimit, requireRole, type AuthUser } from '@parikshahub/platform';
import type { Deps } from '../container';
import { keySchema, latestKeyVersions, publishAnswerKeyVersion } from '../domain/keys';
import { createObjection, decideObjection, departmentSelection, objectionSchema, revisionList } from '../domain/objections';
import { evalInvariants, lookupResult, publishRevision, verifyRevision } from '../domain/results';
import { startScoring, workflowStatus } from '../domain/scoring';

const user = (req: Request): AuthUser => { if (!req.user) throw AppError.unauthenticated(); return req.user; };
const uuid = z.string().uuid();

export function registerRoutes(deps: Deps) {
  return (r: Router): void => {
    const auth = authenticate(deps.config.JWT_SECRET);
    const evaluator = [auth, requireRole('EVALUATOR', 'EXAM_ADMIN', 'CONTROLLER', 'SYSTEM_ADMIN')];
    const publisher = [auth, requireRole('CONTROLLER', 'EXAM_ADMIN', 'SYSTEM_ADMIN')];
    const lim = (name: string, max: number, windowMs: number) => (deps.redis ? [rateLimit(deps.redis, deps.logger, { name, max, windowMs, key: (req) => req.user?.userId ?? req.ip ?? 'unknown' })] : []);

    // ---------- public: only whether/when results go live (the announced time is public by definition) ----------
    r.get('/results/status', asyncHandler(async (req, res) => {
      const examId = uuid.optional().parse(req.query.examId); // results are per exam
      const g = await deps.db.activeResult.findFirst({ where: examId ? { examId } : {}, orderBy: { updatedAt: 'desc' } });
      const now = deps.clock.now();
      res.json({ now: now.toISOString(), scheduled: !!g, scheduledFor: g?.scheduledFor ?? null, live: !!g && g.scheduledFor.getTime() <= now.getTime() });
    }));

    // ---------- candidate ----------
    r.get('/me/result', auth, requireRole('CANDIDATE'), ...lim('result', deps.config.RESULT_RATE_LIMIT_PER_MIN ?? 60, 60_000), asyncHandler(async (req, res) => {
      res.json(await lookupResult(deps, user(req).candidateId ?? ''));
    }));
    r.post('/objections', auth, requireRole('CANDIDATE'), ...lim('objection', 30, 3_600_000), asyncHandler(async (req, res) => {
      res.status(201).json(await createObjection(deps, user(req), objectionSchema.parse(req.body)));
    }));
    r.get('/objections/mine', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      res.json({ items: await deps.db.objection.findMany({ where: { candidateId: user(req).candidateId ?? '' }, include: { decision: { select: { upheld: true, reason: true, decidedAt: true } } }, orderBy: { createdAt: 'desc' } }) });
    }));

    // ---------- evaluators / admins ----------
    r.get('/admin/shifts', ...evaluator, asyncHandler(async (req, res) => {
      const examId = uuid.optional().parse(req.query.examId);
      res.json({ items: await deps.db.shiftCatalog.findMany({ where: examId ? { examId } : {}, orderBy: { code: 'asc' } }) });
    }));
    r.post('/admin/answer-keys', ...evaluator, asyncHandler(async (req, res) => {
      res.status(201).json(await publishAnswerKeyVersion(deps, user(req).userId, keySchema.parse(req.body)));
    }));
    r.get('/admin/answer-keys', ...evaluator, asyncHandler(async (req, res) => {
      const examId = uuid.parse(req.query.examId);
      const versions = await deps.db.answerKeyVersion.findMany({ where: { answerKey: { examId } }, include: { answerKey: { select: { shiftId: true } } }, orderBy: [{ answerKeyId: 'asc' }, { version: 'desc' }] });
      res.json({ latest: await latestKeyVersions(deps.db, examId), versions: versions.map((v) => ({ id: v.id, shiftId: v.answerKey.shiftId, version: v.version, status: v.status, reason: v.reason, createdAt: v.createdAt })) });
    }));
    r.post('/admin/scoring/start', ...evaluator, asyncHandler(async (req, res) => {
      const b = z.object({ examId: uuid, label: z.string().min(3).max(300) }).parse(req.body);
      res.status(202).json(await startScoring(deps, user(req).userId, b));
    }));
    r.get('/admin/scoring/workflows', ...evaluator, asyncHandler(async (_q, res) => {
      res.json({ items: await deps.db.rescoringWorkflow.findMany({ orderBy: { createdAt: 'desc' }, take: 20, include: { scoreVersion: { select: { label: true, examId: true } } } }) });
    }));
    r.get('/admin/scoring/workflows/:id', ...evaluator, asyncHandler(async (req, res) => { res.json(await workflowStatus(deps.db, req.params.id!)); }));

    r.get('/admin/results/revisions', ...evaluator, asyncHandler(async (req, res) => { res.json({ items: await revisionList(deps.db, uuid.parse(req.query.examId)) }); }));
    r.post('/admin/results/publish', ...publisher, asyncHandler(async (req, res) => {
      const b = z.object({ revisionId: uuid, scheduledFor: z.string().datetime(), reason: z.string().min(3).optional() }).parse(req.body);
      const out = await publishRevision(deps, user(req).userId, { revisionId: b.revisionId, scheduledFor: new Date(b.scheduledFor), reason: b.reason });
      res.json({ revisionNumber: out.rev.revisionNumber, alreadyPublished: out.already, ...(out.already ? {} : { visibleFrom: out.effective, immediate: out.live }) });
    }));
    r.get('/admin/sheets/count', ...evaluator, asyncHandler(async (req, res) => {
      const examId = uuid.parse(req.query.examId);
      const shifts = await deps.db.shiftCatalog.findMany({ where: { examId }, select: { shiftId: true } });
      const n = await deps.db.scannedSheet.count({ where: { shiftId: { in: shifts.map((x) => x.shiftId) } } });
      res.json({ sheets: n, shifts: shifts.length, candidates: await deps.db.resultCandidate.count() });
    }));
    r.get('/admin/results/revisions/:id/results', ...evaluator, asyncHandler(async (req, res) => {
      const limit = z.coerce.number().int().min(1).max(5000).default(200).parse(req.query.limit ?? 200);
      const rows = await deps.db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT cr."applicationNumber", cr.rank, cr."rawMarks"::text AS "rawMarks", cr."normalisedMarks"::text AS "normalisedMarks", cr."sheetChecksum",
               cr."answerKeyVersionId"::text AS "answerKeyVersionId", cr."algorithmVersion", cr."normalisationId"::text AS "normalisationId", cr."changeExplanation"
        FROM eval."CandidateResult" cr WHERE cr."revisionId" = ${req.params.id} ORDER BY cr.rank LIMIT ${limit}`;
      res.json({ items: rows });
    }));
    r.post('/admin/results/revisions/:id/verify', ...evaluator, asyncHandler(async (req, res) => { res.json(await verifyRevision(deps.db, req.params.id!)); }));

    r.get('/admin/objections', ...evaluator, asyncHandler(async (req, res) => {
      const status = z.enum(['PENDING_PAYMENT', 'PAID', 'UPHELD', 'REJECTED']).default('PAID').parse(req.query.status ?? 'PAID');
      res.json({ items: await deps.db.objection.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: 500 }) });
    }));
    r.post('/admin/objections/:id/decide', ...evaluator, asyncHandler(async (req, res) => {
      res.json(await decideObjection(deps, user(req).userId, req.params.id!, z.object({ upheld: z.boolean(), reason: z.string().min(3) }).parse(req.body)));
    }));
    /**
     * Ask the notification worker to tell every candidate something (e.g. "your result is published").
     * One `notification.requested` event per candidate is created with ONE set-based INSERT into the outbox. The businessKey
     * (broadcastKey + candidate) is what makes it exactly-once per channel: repeating the broadcast creates no second notification.
     */
    r.post('/admin/notifications/broadcast', ...publisher, asyncHandler(async (req, res) => {
      const b = z.object({ broadcastKey: z.string().min(3).max(80), kind: z.string().min(2).max(40).default('RESULT'), message: z.string().min(3).max(300), applicationNumberPrefix: z.string().max(40).optional() }).parse(req.body);
      const corr = randomUUID();
      const prefix = b.applicationNumberPrefix ?? '';
      const queued = await deps.db.$executeRaw`
        INSERT INTO eval."OutboxEvent" (id, "eventType", envelope, "createdAt", attempts)
        SELECT g.id, 'notification.requested.v1',
               jsonb_build_object('eventId', g.id, 'type', 'notification.requested', 'version', 1, 'occurredAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 'producer', 'evaluation-service', 'correlationId', ${corr}::text, 'causationId', NULL, 'traceId', ${corr}::text,
                 'payload', jsonb_build_object('candidateId', g."candidateId", 'kind', ${b.kind}::text, 'businessKey', ${b.broadcastKey + ':'}::text || g."candidateId", 'message', ${b.message}::text)),
               now(), 0
        FROM (SELECT gen_random_uuid() AS id, rc."candidateId" FROM eval."ResultCandidate" rc WHERE rc."applicationNumber" LIKE ${prefix} || '%') g`;
      res.status(202).json({ queued, broadcastKey: b.broadcastKey });
    }));
    r.get('/admin/invariants', ...evaluator, asyncHandler(async (_q, res) => { res.json(await evalInvariants(deps.db)); }));
    r.post('/admin/department-vacancies', auth, requireRole('SYSTEM_ADMIN', 'EXAM_ADMIN'), asyncHandler(async (req, res) => {
      const b = z.object({ departmentId: uuid, examId: uuid, postName: z.string().min(2), vacancies: z.number().int().min(1) }).parse(req.body);
      res.status(201).json(await deps.db.departmentVacancy.upsert({ where: { departmentId_examId_postName: { departmentId: b.departmentId, examId: b.examId, postName: b.postName } }, create: b, update: { vacancies: b.vacancies } }));
    }));

    // ---------- departments (each sees ONLY its own posts) ----------
    r.get('/department/selected', auth, requireRole('DEPARTMENT_OFFICER'), asyncHandler(async (req, res) => {
      const dep = user(req).departmentId;
      if (!dep) throw AppError.forbidden('No department assigned to this account');
      res.json(await departmentSelection(deps, dep));
    }));
  };
}
