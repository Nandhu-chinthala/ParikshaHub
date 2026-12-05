import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Prisma, enqueueEvent, writeAudit } from '@parikshahub/database';
import { EXAM_FEE_PAISE } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import { hashPassword, signToken, validateImageUpload, verifyPassword, type AuthUser } from '@parikshahub/platform';
import type { Deps } from '../container';

const PRODUCER = 'application-service';
/** Categories that qualify for a full fee waiver. Decided HERE, never from the client. */
const WAIVER_CATEGORIES = new Set(['SC', 'ST', 'PWD']);

export const registerSchema = z.object({
  email: z.string().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(10).max(128),
  fullName: z.string().trim().min(2).max(120),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().regex(/^\+?\d{10,13}$/),
  category: z.enum(['GENERAL', 'OBC', 'SC', 'ST', 'PWD']).default('GENERAL'),
});
export const loginSchema = z.object({ email: z.string().email().transform((s) => s.toLowerCase()), password: z.string().min(1).max(128) });

export async function registerCandidate(deps: Deps, input: z.infer<typeof registerSchema>) {
  const passwordHash = await hashPassword(input.password);
  try {
    return await deps.db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: input.email, passwordHash, role: 'CANDIDATE' } });
      const profile = await tx.candidateProfile.create({
        data: { userId: user.id, fullName: input.fullName, dateOfBirth: new Date(`${input.dateOfBirth}T00:00:00Z`), phone: input.phone, category: input.category, feeWaiverEligible: WAIVER_CATEGORIES.has(input.category) },
      });
      await enqueueEvent(tx, 'app', 'candidate.contact.registered.v1', { candidateId: profile.id, phone: profile.phone, fullName: profile.fullName }, { producer: PRODUCER });
      await writeAudit(tx, 'app', { actorId: user.id, actorRole: 'CANDIDATE', action: 'candidate.registered', entityType: 'CandidateProfile', entityId: profile.id });
      return { user, profile };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw AppError.conflict('An account with this email already exists');
    throw e;
  }
}

/** Constant-ish behaviour for unknown email vs wrong password (same error, still hashes) to avoid user enumeration. */
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
export async function login(deps: Deps, email: string, password: string): Promise<{ token: string; user: AuthUser }> {
  const user = await deps.db.user.findUnique({ where: { email }, include: { candidate: true } });
  const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok || !user.isActive) throw AppError.unauthenticated('Invalid email or password');
  const auth: AuthUser = { userId: user.id, role: user.role, candidateId: user.candidate?.id, departmentId: user.departmentId ?? undefined };
  await deps.db.$transaction((tx) => writeAudit(tx, 'app', { actorId: user.id, actorRole: user.role, action: 'auth.login', entityType: 'User', entityId: user.id }));
  return { token: signToken(auth, deps.config.JWT_SECRET), user: auth };
}

export const applicationSchema = z.object({
  examId: z.string().uuid(),
  preferences: z.array(z.string().uuid()).length(3).refine((a) => new Set(a).size === 3, 'Preferences must be three DIFFERENT districts'),
  needsScribe: z.boolean().default(false),
  needsGroundFloor: z.boolean().default(false),
  accessibilityNote: z.string().max(500).optional(),
});

/**
 * Submit the application. One per candidate per exam (UNIQUE). Exam and districts are validated against the
 * local catalogue projection (kept up to date by `exam.catalog.updated` events) - we never read the exam schema.
 * Fee waiver => a WAIVED zero-amount payment is created in the SAME transaction, so waived candidates become eligible at once.
 */
export async function submitApplication(deps: Deps, user: AuthUser, input: z.infer<typeof applicationSchema>) {
  const profile = await deps.db.candidateProfile.findUnique({ where: { id: user.candidateId ?? '' } });
  if (!profile) throw AppError.notFound('Candidate profile not found');
  const exam = await deps.db.examCatalog.findUnique({ where: { examId: input.examId } });
  if (!exam) throw AppError.validation('Unknown examination');
  const districts = await deps.db.districtCatalog.count({ where: { districtId: { in: input.preferences } } });
  if (districts !== 3) throw AppError.validation('One or more districts are unknown');

  const applicationNumber = `PH-${new Date().getUTCFullYear()}-${randomBytes(5).toString('hex').toUpperCase()}`;
  try {
    return await deps.db.$transaction(async (tx) => {
      const waived = profile.feeWaiverEligible;
      const app = await tx.application.create({
        data: {
          applicationNumber, candidateId: profile.id, examId: input.examId, status: waived ? 'PAID' : 'SUBMITTED',
          pref1DistrictId: input.preferences[0]!, pref2DistrictId: input.preferences[1]!, pref3DistrictId: input.preferences[2]!,
          needsScribe: input.needsScribe, needsGroundFloor: input.needsGroundFloor, accessibilityNote: input.accessibilityNote ?? null,
          submittedAt: deps.clock.now(),
        },
      });
      await tx.applicationStatusHistory.create({ data: { applicationId: app.id, status: app.status, note: waived ? 'fee waived' : 'submitted' } });
      await enqueueEvent(tx, 'app', 'application.submitted.v1', {
        applicationId: app.id, candidateId: profile.id, applicationNumber, examId: input.examId, preferences: input.preferences as [string, string, string],
        needsScribe: app.needsScribe, needsGroundFloor: app.needsGroundFloor, submittedAt: app.submittedAt.toISOString(),
        fullName: profile.fullName, dateOfBirth: profile.dateOfBirth.toISOString().slice(0, 10), photoKey: profile.photoKey, photoVersion: profile.photoVersion,
      }, { producer: PRODUCER });
      if (waived) {
        const pay = await tx.payment.create({ data: { applicationId: app.id, kind: 'EXAM_FEE', amountPaise: 0, status: 'WAIVED', idempotencyKey: `waiver:${app.id}`, settledAt: deps.clock.now() } });
        await enqueueEvent(tx, 'app', 'payment.succeeded.v1', { applicationId: app.id, paymentId: pay.id, amountPaise: 0, waived: true }, { producer: PRODUCER });
      }
      await writeAudit(tx, 'app', { actorId: user.userId, actorRole: user.role, action: 'application.submitted', entityType: 'Application', entityId: app.id });
      return { application: app, feeDuePaise: waived ? 0 : exam.feePaise || EXAM_FEE_PAISE };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw AppError.conflict('You have already applied for this examination');
    throw e;
  }
}

/**
 * Photo upload: validates real image bytes, stores under a server-generated key, bumps photoVersion and emits an event
 * so ONLY this candidate's admit card is invalidated and regenerated (never the whole batch).
 */
export async function updatePhoto(deps: Deps, user: AuthUser, body: Buffer) {
  const img = validateImageUpload(body, { maxBytes: 2 * 1024 * 1024, minWidth: 100, minHeight: 100, maxWidth: 6000, maxHeight: 6000 });
  const profile = await deps.db.candidateProfile.findUnique({ where: { id: user.candidateId ?? '' }, include: { applications: true } });
  if (!profile) throw AppError.notFound();
  const version = profile.photoVersion + 1;
  const key = `photos/${profile.id}/v${version}.${img.ext}`;
  await deps.storage.put(key, body, img.mime); // object first: an orphan object is harmless; a row without an object is not
  return deps.db.$transaction(async (tx) => {
    const upd = await tx.candidateProfile.updateMany({ where: { id: profile.id, photoVersion: profile.photoVersion }, data: { photoKey: key, photoChecksum: img.checksum, photoVersion: version } });
    if (upd.count === 0) throw AppError.conflict('Photo was changed concurrently, please retry'); // optimistic lock
    await tx.candidatePhoto.create({ data: { candidateId: profile.id, version, objectKey: key, checksum: img.checksum, contentType: img.mime, sizeBytes: body.length } });
    for (const a of profile.applications) {
      await enqueueEvent(tx, 'app', 'candidate.photo.updated.v1', { applicationId: a.id, candidateId: profile.id, photoKey: key, photoVersion: version }, { producer: PRODUCER });
    }
    await writeAudit(tx, 'app', { actorId: user.userId, actorRole: user.role, action: 'candidate.photo.updated', entityType: 'CandidateProfile', entityId: profile.id, metadata: { version } });
    return { photoVersion: version, checksum: img.checksum };
  });
}
