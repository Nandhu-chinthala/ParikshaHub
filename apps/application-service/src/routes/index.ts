import { Router, raw, type Request } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '@parikshahub/shared';
import { authenticate, rateLimit, requireRole, verifySignature, hashPassword, rawUpload, type AuthUser } from '@parikshahub/platform';
import { writeAudit } from '@parikshahub/database';
import type { Deps } from '../container';
import { applicationSchema, login, loginSchema, registerCandidate, registerSchema, submitApplication, updatePhoto } from '../domain/candidates';
import { applyGatewayEvent, initiatePayment, reconcilePayment, reconcileStale } from '../domain/payments';

const staff = ['FINANCE_ADMIN', 'EXAM_ADMIN', 'CONTROLLER', 'SYSTEM_ADMIN'] as const;

const user = (req: Request): AuthUser => {
  if (!req.user) throw AppError.unauthenticated();
  return req.user;
};

export function registerRoutes(deps: Deps) {
  return (r: Router): void => {
    const auth = authenticate(deps.config.JWT_SECRET);
    const limiter = (name: string, max: number, windowMs: number, closed = false) =>
      // Authenticated routes are limited PER USER (fair, and one noisy user cannot lock out others behind the same NAT);
      // anonymous routes (login/register) per client IP.
      deps.redis ? [rateLimit(deps.redis, deps.logger, { name, max, windowMs, onRedisFailure: closed ? 'closed' : 'open', key: (req) => req.user?.userId ?? req.ip ?? 'unknown' })] : [];

    // ---------- public / auth ----------
    r.post('/auth/register', ...limiter('register', deps.config.REGISTER_RATE_LIMIT_PER_HOUR ?? 20, 3_600_000, true), asyncHandler(async (req, res) => {
      const input = registerSchema.parse(req.body);
      const { user: u, profile } = await registerCandidate(deps, input);
      res.status(201).json({ userId: u.id, candidateId: profile.id, feeWaiverEligible: profile.feeWaiverEligible });
    }));

    r.post('/auth/login', ...limiter('login', deps.config.LOGIN_RATE_LIMIT_PER_MIN ?? 10, 60_000, true), asyncHandler(async (req, res) => {
      const { email, password } = loginSchema.parse(req.body);
      const out = await login(deps, email, password);
      res.json({ token: out.token, role: out.user.role, candidateId: out.user.candidateId ?? null, departmentId: out.user.departmentId ?? null });
    }));

    // ---------- candidate ----------
    r.get('/me', auth, asyncHandler(async (req, res) => {
      const u = user(req);
      const dbUser = await deps.db.user.findUnique({ where: { id: u.userId }, include: { candidate: true } });
      if (!dbUser) throw AppError.notFound();
      res.json({ userId: dbUser.id, email: dbUser.email, role: dbUser.role, profile: dbUser.candidate && { id: dbUser.candidate.id, fullName: dbUser.candidate.fullName, dateOfBirth: dbUser.candidate.dateOfBirth.toISOString().slice(0, 10), phone: dbUser.candidate.phone, category: dbUser.candidate.category, feeWaiverEligible: dbUser.candidate.feeWaiverEligible, photoVersion: dbUser.candidate.photoVersion } });
    }));

    r.put('/me/photo', auth, requireRole('CANDIDATE'), ...limiter('photo', 10, 3_600_000), rawUpload(2 * 1024 * 1024), asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw AppError.validation('Send the image as the raw request body');
      res.json(await updatePhoto(deps, user(req), req.body));
    }));

    r.get('/me/photo-url', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const p = await deps.db.candidateProfile.findUnique({ where: { id: user(req).candidateId ?? '' } });
      if (!p?.photoKey) throw AppError.notFound('No photo uploaded');
      res.json({ url: await deps.storage.presignGet(p.photoKey, 120), expiresInSeconds: 120 }); // private bucket: short-lived signed URL
    }));

    r.post('/applications', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const out = await submitApplication(deps, user(req), applicationSchema.parse(req.body));
      res.status(201).json({ applicationId: out.application.id, applicationNumber: out.application.applicationNumber, status: out.application.status, feeDuePaise: out.feeDuePaise });
    }));

    r.get('/applications', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const apps = await deps.db.application.findMany({ where: { candidateId: user(req).candidateId ?? '' }, orderBy: { submittedAt: 'desc' }, include: { payments: { orderBy: { initiatedAt: 'desc' } }, history: { orderBy: { createdAt: 'asc' } } } });
      res.json({ items: apps });
    }));

    r.get('/applications/:id', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const a = await deps.db.application.findUnique({ where: { id: req.params.id }, include: { payments: true, history: { orderBy: { createdAt: 'asc' } } } });
      if (!a || a.candidateId !== user(req).candidateId) throw AppError.notFound('Application not found'); // isolation
      res.json(a);
    }));

    const idem = (req: Request): string => {
      const k = req.header('idempotency-key');
      if (!k || !/^[A-Za-z0-9._:-]{8,100}$/.test(k)) throw AppError.validation('Idempotency-Key header (8-100 safe characters) is required');
      return k;
    };

    r.post('/applications/:id/payments', auth, requireRole('CANDIDATE'), ...limiter('pay', 20, 60_000), asyncHandler(async (req, res) => {
      const out = await initiatePayment(deps, user(req), { kind: 'EXAM_FEE', applicationId: req.params.id!, idempotencyKey: idem(req) });
      res.status(out.httpStatus).json(out.payment);
    }));

    r.post('/objection-payments', auth, requireRole('CANDIDATE'), ...limiter('pay', 60, 60_000), asyncHandler(async (req, res) => {
      const b = z.object({ applicationId: z.string().uuid(), objectionId: z.string().min(1) }).parse(req.body);
      const out = await initiatePayment(deps, user(req), { kind: 'OBJECTION_FEE', applicationId: b.applicationId, objectionId: b.objectionId, idempotencyKey: idem(req) });
      res.status(out.httpStatus).json(out.payment);
    }));

    r.get('/payments/mine', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const apps = await deps.db.application.findMany({ where: { candidateId: user(req).candidateId ?? '' }, select: { id: true } });
      const payments = await deps.db.payment.findMany({ where: { applicationId: { in: apps.map((a) => a.id) } }, orderBy: { initiatedAt: 'desc' }, include: { refund: true, transactions: { orderBy: { receivedAt: 'asc' }, select: { source: true, outcome: true, decision: true, receivedAt: true } } } });
      res.json({ items: payments });
    }));

    // ---------- gateway webhook (signed) ----------
    r.post('/webhooks/payment', asyncHandler(async (req, res) => {
      const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody?.toString('utf8') ?? '';
      if (!verifySignature(deps.config.PAYMENT_WEBHOOK_SECRET, rawBody, req.header('x-signature') ?? undefined)) throw AppError.unauthenticated('Invalid webhook signature');
      const b = z.object({ eventId: z.string().min(1), orderId: z.string().min(1), status: z.enum(['SUCCEEDED', 'FAILED']), txnId: z.string().optional(), amountPaise: z.number().int().optional() }).parse(req.body);
      const out = await applyGatewayEvent(deps, { gatewayEventId: b.eventId, orderId: b.orderId, outcome: b.status, txnId: b.txnId, amountPaise: b.amountPaise, source: 'CALLBACK', raw: b });
      deps.metrics.inc(`webhook_${out.result}_total`);
      res.status(200).json(out); // 200 for duplicate/conflict too: the gateway must stop retrying; reconciliation handles conflicts
    }));

    // ---------- admin ----------
    const adminAuth = [auth, requireRole(...staff)];
    r.get('/admin/payments', ...adminAuth, asyncHandler(async (req, res) => {
      const q = z.object({ status: z.string().optional(), needsReconciliation: z.enum(['true', 'false']).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
      const where = { ...(q.status ? { status: q.status as 'SUCCEEDED' } : {}), ...(q.needsReconciliation ? { needsReconciliation: q.needsReconciliation === 'true' } : {}) };
      const [items, total] = await Promise.all([deps.db.payment.findMany({ where, orderBy: { initiatedAt: 'desc' }, take: 50, skip: (q.page - 1) * 50, include: { refund: true } }), deps.db.payment.count({ where })]);
      res.json({ items, total });
    }));
    r.get('/admin/payments/summary', ...adminAuth, asyncHandler(async (_req, res) => {
      const g = await deps.db.payment.groupBy({ by: ['status', 'kind'], _count: true, _sum: { amountPaise: true } });
      res.json({ groups: g.map((x) => ({ status: x.status, kind: x.kind, count: x._count, amountPaise: x._sum.amountPaise ?? 0 })) });
    }));
    r.post('/admin/payments/reconcile', auth, requireRole('FINANCE_ADMIN', 'SYSTEM_ADMIN'), asyncHandler(async (req, res) => {
      const id = z.object({ paymentId: z.string().uuid().optional() }).parse(req.body ?? {}).paymentId;
      const out = id ? { result: await reconcilePayment(deps, id) } : await reconcileStale(deps);
      await deps.db.$transaction((tx) => writeAudit(tx, 'app', { actorId: user(req).userId, actorRole: user(req).role, action: 'payments.reconcile', entityType: 'Payment', entityId: id ?? null, metadata: { out } }));
      res.json(out);
    }));
    r.get('/admin/invariants', ...adminAuth, asyncHandler(async (_req, res) => {
      const liveExamFees = await deps.db.$queryRaw<Array<{ applicationId: string }>>`SELECT "applicationId" FROM app."Payment" WHERE kind = 'EXAM_FEE' AND status IN ('INITIATED','PENDING','SUCCEEDED','WAIVED') GROUP BY 1 HAVING count(*) > 1`;
      const settledNoTxn = await deps.db.$queryRaw<Array<{ id: string }>>`SELECT id FROM app."Payment" WHERE status = 'SUCCEEDED' AND "gatewayTxnId" IS NULL`;
      const doubleRefunds = await deps.db.$queryRaw<Array<{ paymentId: string }>>`SELECT "paymentId" FROM app."Refund" GROUP BY 1 HAVING count(*) > 1`;
      const refundNotSucceeded = await deps.db.$queryRaw<Array<{ id: string }>>`SELECT r.id FROM app."Refund" r JOIN app."Payment" p ON p.id = r."paymentId" WHERE p.status <> 'SUCCEEDED'`;
      const v = { applicationsWithMultipleLiveFees: liveExamFees, succeededWithoutGatewayTxn: settledNoTxn, paymentsRefundedTwice: doubleRefunds, refundsOfUnpaidPayments: refundNotSucceeded };
      res.json({ ok: Object.values(v).every((a) => a.length === 0), violations: v });
    }));
    r.get('/admin/refunds', ...adminAuth, asyncHandler(async (_req, res) => {
      res.json({ items: await deps.db.refund.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }) });
    }));
    r.get('/admin/applications', ...adminAuth, asyncHandler(async (req, res) => {
      const q = z.object({ status: z.string().optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
      const where = q.status ? { status: q.status as 'PAID' } : {};
      const [items, total] = await Promise.all([deps.db.application.findMany({ where, orderBy: { submittedAt: 'desc' }, take: 50, skip: (q.page - 1) * 50, select: { id: true, applicationNumber: true, status: true, submittedAt: true, needsScribe: true, needsGroundFloor: true, candidate: { select: { fullName: true, category: true } } } }), deps.db.application.count({ where })]);
      res.json({ items, total });
    }));
    r.get('/admin/audit-logs', auth, requireRole('CONTROLLER', 'SYSTEM_ADMIN', 'FINANCE_ADMIN'), asyncHandler(async (_req, res) => {
      res.json({ items: await deps.db.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }) });
    }));
    r.get('/admin/catalog', ...adminAuth, asyncHandler(async (_req, res) => {
      res.json({ exams: await deps.db.examCatalog.findMany(), districts: await deps.db.districtCatalog.findMany({ orderBy: { name: 'asc' } }) });
    }));
    r.get('/catalog', asyncHandler(async (_req, res) => {
      // Public reference data for the application form (exam + districts). No personal data.
      res.json({ exams: await deps.db.examCatalog.findMany(), districts: await deps.db.districtCatalog.findMany({ orderBy: { name: 'asc' } }) });
    }));
    r.get('/admin/departments', ...adminAuth, asyncHandler(async (_req, res) => { res.json({ items: await deps.db.department.findMany() }); }));
    r.post('/admin/departments', auth, requireRole('SYSTEM_ADMIN'), asyncHandler(async (req, res) => {
      const b = z.object({ code: z.string().min(2).max(20), name: z.string().min(2) }).parse(req.body);
      res.status(201).json(await deps.db.department.create({ data: b }));
    }));
    r.post('/admin/users', auth, requireRole('SYSTEM_ADMIN'), asyncHandler(async (req, res) => {
      const b = z.object({ email: z.string().email(), password: z.string().min(12), role: z.enum(['EXAM_ADMIN', 'FINANCE_ADMIN', 'SCANNING_OPERATOR', 'EVALUATOR', 'CONTROLLER', 'DEPARTMENT_OFFICER', 'SYSTEM_ADMIN']), departmentId: z.string().uuid().optional() }).parse(req.body);
      const created = await deps.db.$transaction(async (tx) => {
        const u = await tx.user.create({ data: { email: b.email.toLowerCase(), passwordHash: await hashPassword(b.password), role: b.role, departmentId: b.departmentId ?? null } });
        await writeAudit(tx, 'app', { actorId: user(req).userId, actorRole: user(req).role, action: 'user.created', entityType: 'User', entityId: u.id, metadata: { role: b.role } });
        return u;
      });
      res.status(201).json({ id: created.id, email: created.email, role: created.role });
    }));

    void raw;
  };
}
