import { Router, type Request } from 'express';
import { z } from 'zod';
import { enqueueEvent, writeAudit } from '@parikshahub/database';
import { AppError, asyncHandler } from '@parikshahub/shared';
import { authenticate, makeQrToken, rateLimit, requireRole, type AuthUser } from '@parikshahub/platform';
import type { Deps } from '../container';
import { admitCardStatus, admitCardSummary, downloadUrl, requestRegeneration, verifyQr } from '../domain/admitcards';
import { cancelCentre, checkExamInvariants, requestAllocation } from '../domain/allocation';
import { bulkSetup, publishCatalog, seedSyntheticCandidates } from '../domain/catalog';
import { batchSchema, chunkSchema, completeBatch, openBatch, recordAttendance, scanSummary, storeChunk } from '../domain/scans';

const user = (req: Request): AuthUser => { if (!req.user) throw AppError.unauthenticated(); return req.user; };
const uuid = z.string().uuid();

export function registerRoutes(deps: Deps) {
  return (r: Router): void => {
    const auth = authenticate(deps.config.JWT_SECRET);
    const admin = [auth, requireRole('EXAM_ADMIN', 'CONTROLLER', 'SYSTEM_ADMIN')];
    const adminWrite = [auth, requireRole('EXAM_ADMIN', 'SYSTEM_ADMIN')];
    const scanner = [auth, requireRole('SCANNING_OPERATOR', 'EXAM_ADMIN', 'SYSTEM_ADMIN')];
    const lim = (name: string, max: number, windowMs: number) => (deps.redis ? [rateLimit(deps.redis, deps.logger, { name, max, windowMs, key: (req) => req.user?.userId ?? req.ip ?? 'unknown' })] : []);

    // ---------- public ----------
    r.get('/verify/:token', ...lim('verify', 600, 60_000), asyncHandler(async (req, res) => {
      res.json(await verifyQr(deps, req.params.token!)); // no personal data in the response
    }));

    // ---------- candidate ----------
    const myApplicationId = async (req: Request): Promise<string> => {
      const s = await deps.db.candidateSnapshot.findFirst({ where: { candidateId: user(req).candidateId ?? '' }, orderBy: { submittedAt: 'desc' }, select: { applicationId: true } });
      if (!s) throw AppError.notFound('No application found');
      return s.applicationId;
    };
    r.get('/me/seat', auth, requireRole('CANDIDATE'), asyncHandler(async (req, res) => {
      const id = await myApplicationId(req);
      const seat = await deps.db.seatAllocation.findFirst({ where: { applicationId: id, status: 'ACTIVE' } });
      if (!seat) return void res.json({ allocated: false });
      const [centre, shift] = await Promise.all([deps.db.centre.findUnique({ where: { id: seat.centreId }, include: { district: true } }), deps.db.shift.findUnique({ where: { id: seat.shiftId }, include: { exam: true } })]);
      res.json({ allocated: true, seatNumber: seat.seatNumber, preferenceRank: seat.preferenceRank, centre: { name: centre?.name, address: centre?.address, district: centre?.district.name }, shift: shift?.code, startsAt: shift?.startsAt, examDate: shift?.exam.examDate });
    }));
    r.get('/me/admit-card', auth, requireRole('CANDIDATE'), ...lim('card-status', 120, 60_000), asyncHandler(async (req, res) => {
      const id = await myApplicationId(req);
      const st = await admitCardStatus(deps.db, id);
      // When the card is ready, also hand the candidate its QR token (ids only, no personal data) so the UI can run the public check.
      res.json(st.status === 'READY' && st.version ? { ...st, qrToken: makeQrToken(deps.config.QR_SECRET, id, st.version) } : st);
    }));
    r.get('/me/admit-card/download', auth, requireRole('CANDIDATE'), ...lim('card-dl', 30, 60_000), asyncHandler(async (req, res) => {
      const id = await myApplicationId(req); // authorisation = the card belongs to the caller's own application
      try { res.json(await downloadUrl(deps, id)); }
      catch (e) { if (e instanceof AppError && e.httpStatus === 404) return void res.status(202).json({ ready: false, ...(await admitCardStatus(deps.db, id)) }); throw e; }
    }));

    // ---------- admin: reference data ----------
    r.post('/admin/bulk-setup', ...adminWrite, asyncHandler(async (req, res) => {
      const b = z.object({
        examName: z.string().min(3), examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), districts: z.number().int().min(1).max(100), centresPerDistrict: z.number().int().min(1).max(100),
        shifts: z.number().int().min(1).max(6), seatsPerCentreShift: z.number().int().min(1).max(5000), accessibleShare: z.number().min(0).max(0.5).default(0.1),
      }).parse(req.body);
      res.status(201).json(await bulkSetup(deps, user(req).userId, b));
    }));
    r.get('/admin/exams', ...admin, asyncHandler(async (_q, res) => { res.json({ items: await deps.db.exam.findMany({ include: { shifts: true } }) }); }));
    r.get('/admin/districts', ...admin, asyncHandler(async (_q, res) => { res.json({ items: await deps.db.district.findMany({ orderBy: { code: 'asc' } }) }); }));
    r.post('/admin/districts', ...adminWrite, asyncHandler(async (req, res) => {
      const b = z.object({ code: z.string().min(2).max(20), name: z.string().min(2), examId: uuid.optional() }).parse(req.body);
      const d = await deps.db.$transaction(async (tx) => {
        const created = await tx.district.create({ data: { code: b.code, name: b.name } });
        if (b.examId) await publishCatalog(tx, b.examId);
        return created;
      });
      res.status(201).json(d);
    }));
    r.get('/admin/centres', ...admin, asyncHandler(async (_q, res) => {
      res.json({ items: await deps.db.centre.findMany({ include: { district: true, capacities: true }, orderBy: { code: 'asc' }, take: 500 }) });
    }));
    r.post('/admin/centres', ...adminWrite, asyncHandler(async (req, res) => {
      const b = z.object({ code: z.string().min(2), districtId: uuid, name: z.string().min(2), address: z.string().min(5) }).parse(req.body);
      res.status(201).json(await deps.db.centre.create({ data: b }));
    }));
    r.put('/admin/capacity', ...adminWrite, asyncHandler(async (req, res) => {
      const b = z.object({ centreId: uuid, shiftId: uuid, generalSeats: z.number().int().min(0), accessibleSeats: z.number().int().min(0) }).parse(req.body);
      const cap = await deps.db.$transaction(async (tx) => {
        const c = await tx.centreShiftCapacity.upsert({ where: { centreId_shiftId: { centreId: b.centreId, shiftId: b.shiftId } }, create: b, update: { generalSeats: b.generalSeats, accessibleSeats: b.accessibleSeats } });
        await writeAudit(tx, 'exam', { actorId: user(req).userId, action: 'capacity.set', entityType: 'CentreShiftCapacity', entityId: c.id, metadata: b });
        return c;
      }).catch((e) => { if ((e as { code?: string }).code === 'P2010' || /Capacity_not_exceeded/.test(String(e))) throw AppError.conflict('Capacity cannot go below seats already allocated'); throw e; });
      res.json(cap);
    }));

    // ---------- admin: allocation & cards ----------
    r.post('/admin/allocation/run', ...adminWrite, asyncHandler(async (req, res) => {
      const { examId } = z.object({ examId: uuid }).parse(req.body);
      res.status(202).json(await requestAllocation(deps, user(req).userId, examId)); // work happens in the allocation worker
    }));
    r.get('/admin/allocation/runs', ...admin, asyncHandler(async (_q, res) => { res.json({ items: await deps.db.allocationRun.findMany({ orderBy: { startedAt: 'desc' }, take: 20 }) }); }));
    r.get('/admin/allocation/runs/:id', ...admin, asyncHandler(async (req, res) => {
      const run = await deps.db.allocationRun.findUnique({ where: { id: req.params.id } });
      if (!run) throw AppError.notFound();
      res.json(run);
    }));
    r.get('/admin/allocation/summary', ...admin, asyncHandler(async (_q, res) => {
      const rows = await deps.db.$queryRaw<Array<{ centre: string; shift: string; seats: number; used: bigint; status: string }>>`
        SELECT c.name AS centre, sh.code AS shift, cs."generalSeats" + cs."accessibleSeats" AS seats, cs."allocatedSeats" AS used, c.status::text AS status
        FROM exam."CentreShiftCapacity" cs JOIN exam."Centre" c ON c.id = cs."centreId" JOIN exam."Shift" sh ON sh.id = cs."shiftId" ORDER BY c.code, sh.code LIMIT 1000`;
      const unalloc = await deps.db.unallocatedCandidate.count();
      res.json({ unallocated: unalloc, slots: rows.map((x) => ({ ...x, used: Number(x.used) })) });
    }));
    r.post('/admin/centres/:id/cancel', ...adminWrite, asyncHandler(async (req, res) => {
      const { reason } = z.object({ reason: z.string().min(3) }).parse(req.body);
      res.status(202).json(await cancelCentre(deps, user(req).userId, req.params.id!, reason));
    }));
    r.get('/admin/admit-cards/summary', ...admin, asyncHandler(async (req, res) => { res.json(await admitCardSummary(deps.db, req.query.examId ? uuid.parse(req.query.examId) : undefined)); }));
    r.post('/admin/admit-cards/:applicationId/regenerate', ...adminWrite, asyncHandler(async (req, res) => {
      const out = await deps.db.$transaction(async (tx) => {
        const o = await requestRegeneration(tx, req.params.applicationId!, 'manual reissue');
        await writeAudit(tx, 'exam', { actorId: user(req).userId, action: 'admitcard.reissue', entityType: 'AdmitCard', entityId: req.params.applicationId });
        return o;
      });
      res.status(out ? 202 : 404).json(out ?? { error: 'no allocated seat' });
    }));
    r.get('/admin/invariants', ...admin, asyncHandler(async (_q, res) => { res.json(await checkExamInvariants(deps.db)); }));

    // ---------- scenario / demo helpers (disabled by default) ----------
    r.post('/admin/dev/seed-candidates', ...adminWrite, asyncHandler(async (req, res) => {
      if (!deps.config.ENABLE_DEV_ENDPOINTS) throw AppError.notFound();
      const b = z.object({ examId: uuid, count: z.number().int().min(1).max(1_000_000), seed: z.number().int(), accessibleShare: z.number().min(0).max(1).default(0.03), districtIds: z.array(uuid).min(3) }).parse(req.body);
      res.status(201).json(await seedSyntheticCandidates(deps, b));
    }));

    // ---------- scanning ----------
    r.post('/scan/batches', ...scanner, asyncHandler(async (req, res) => {
      const out = await openBatch(deps, user(req).userId, batchSchema.parse(req.body));
      res.status(out.created ? 201 : 200).json(out);
    }));
    r.put('/scan/batches/:id/chunks/:index', ...scanner, asyncHandler(async (req, res) => {
      res.json(await storeChunk(deps, req.params.id!, Number(req.params.index), chunkSchema.parse(req.body)));
    }));
    r.post('/scan/batches/:id/complete', ...scanner, asyncHandler(async (req, res) => { res.json(await completeBatch(deps, user(req).userId, req.params.id!)); }));
    r.get('/scan/batches/:id', ...scanner, asyncHandler(async (req, res) => {
      const s = await scanSummary(deps.db, req.params.id!);
      if (!s) throw AppError.notFound();
      res.json(s);
    }));
    r.get('/scan/reviews', ...scanner, asyncHandler(async (req, res) => {
      const status = z.enum(['OPEN', 'RESOLVED', 'REJECTED']).default('OPEN').parse(req.query.status ?? 'OPEN');
      res.json({ items: await deps.db.sheetReview.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: 200 }) });
    }));
    r.post('/scan/reviews/:id/resolve', ...scanner, asyncHandler(async (req, res) => {
      const b = z.object({ action: z.enum(['ACCEPT', 'REJECT']), resolution: z.string().min(3) }).parse(req.body);
      const out = await deps.db.$transaction(async (tx) => {
        const rev = await tx.sheetReview.findUnique({ where: { id: req.params.id }, include: { sheet: true } });
        if (!rev) throw AppError.notFound();
        if (rev.status !== 'OPEN') return { alreadyResolved: true };
        await tx.sheetReview.update({ where: { id: rev.id }, data: { status: b.action === 'ACCEPT' ? 'RESOLVED' : 'REJECTED', resolution: b.resolution, reviewerId: user(req).userId, resolvedAt: new Date() } });
        if (b.action === 'ACCEPT' && rev.sheet.applicationId && rev.reason !== 'CORRUPT_IMAGE') {
          await tx.answerSheet.update({ where: { id: rev.sheetId }, data: { status: 'ACCEPTED' } });
          await enqueueEvent(tx, 'exam', 'sheet.accepted.v1', { sheetId: rev.sheetId, applicationId: rev.sheet.applicationId, shiftId: rev.sheet.shiftId, checksum: rev.sheet.checksum, responses: (rev.sheet.responses ?? {}) as Record<string, string | null>, flaggedAbsent: rev.reason === 'ABSENT_CANDIDATE' }, { producer: 'examination-service' });
        } else await tx.answerSheet.update({ where: { id: rev.sheetId }, data: { status: 'REVIEWED' } });
        await writeAudit(tx, 'exam', { actorId: user(req).userId, action: 'sheet.review.resolved', entityType: 'SheetReview', entityId: rev.id, metadata: b });
        return { alreadyResolved: false };
      });
      res.json(out);
    }));

    // ---------- attendance (may arrive late and out of order) ----------
    r.post('/attendance', ...scanner, asyncHandler(async (req, res) => {
      const b = z.object({ items: z.array(z.object({ applicationId: z.string().min(1), shiftId: uuid, centreId: uuid, status: z.enum(['PRESENT', 'ABSENT']), recordedAt: z.string().datetime() })).min(1).max(5000) }).parse(req.body);
      res.json(await recordAttendance(deps, b.items));
    }));
  };
}
