import { createHash } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { enqueueEvent, type Db, type Tx } from '@parikshahub/database';
import { makeQrToken, parseQrToken } from '@parikshahub/platform';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';

const PRODUCER = 'examination-service';
const MAX_ATTEMPTS = 5;
const HIGH = 10;

interface Claimed { id: string; admitCardId: string; version: number; photoVersion: number; allocationId: string; applicationId: string }

/**
 * DURABLE, RESUMABLE JOB QUEUE IN POSTGRES (decision record 0003).
 * 9 lakh cards = 9 lakh jobs. Each job is a row; a worker CLAIMS a batch with FOR UPDATE SKIP LOCKED and a time-limited
 * LEASE (lockedUntil). Properties:
 *  - no duplicates : two workers can never claim the same row (SKIP LOCKED), and the final write is a compare-and-set.
 *  - no gaps       : if a worker is killed, its rows stay GENERATING with an expiring lease; the next claim picks them up
 *                    (status = GENERATING AND lockedUntil < now()). Nothing is "lost in flight".
 *  - priorities    : ORDER BY priority DESC, so a reissued card (priority 10) overtakes the bulk run (priority 0).
 *  - back-pressure : workers pull only as much as they can process (batch size x concurrency).
 */
export async function claimBatch(db: Db, workerId: string, limit: number, leaseSeconds: number): Promise<Claimed[]> {
  return db.$queryRaw<Claimed[]>`
    WITH picked AS (
      SELECT v.id FROM exam."AdmitCardVersion" v
      WHERE v.status = 'PENDING' OR (v.status = 'GENERATING' AND v."lockedUntil" < now())
      ORDER BY v.priority DESC, v."createdAt", v.id
      LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE exam."AdmitCardVersion" v
       SET status = 'GENERATING', "lockedBy" = ${workerId}, "lockedUntil" = now() + make_interval(secs => ${leaseSeconds}), attempts = v.attempts + 1
      FROM picked, exam."AdmitCard" c
     WHERE v.id = picked.id AND c.id = v."admitCardId"
    RETURNING v.id, v."admitCardId", v.version, v."photoVersion", v."allocationId", c."applicationId"`;
}

const pdfToBuffer = (doc: PDFKit.PDFDocument): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    doc.on('data', (d: Buffer) => parts.push(d));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
    doc.end();
  });

/** Renders one admit card PDF (candidate, photo, centre, shift, date, QR, version). Pure given its inputs. */
async function renderPdf(deps: Deps, job: Claimed): Promise<{ pdf: Buffer; qrToken: string }> {
  const { db, storage, config } = deps;
  const snap = await db.candidateSnapshot.findUniqueOrThrow({ where: { applicationId: job.applicationId } });
  const seat = await db.seatAllocation.findUniqueOrThrow({ where: { id: job.allocationId } });
  const [centre, shift] = await Promise.all([
    db.centre.findUniqueOrThrow({ where: { id: seat.centreId }, include: { district: true } }),
    db.shift.findUniqueOrThrow({ where: { id: seat.shiftId }, include: { exam: true } }),
  ]);
  const qrToken = makeQrToken(config.QR_SECRET, job.applicationId, job.version);
  const qrPng = await QRCode.toBuffer(`PH:${qrToken}`, { margin: 1, width: 180 });
  let photo: Buffer | null = null;
  if (snap.photoKey) photo = await storage.get(snap.photoKey).catch(() => null); // missing photo must not block the card

  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Admit Card ${snap.applicationNumber}` } });
  doc.fontSize(20).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(14).text(`Admit Card - ${shift.exam.name}`, { align: 'center' }).moveDown();
  doc.fontSize(11).text(`Admit card version: ${job.version}`, { align: 'right' });
  const top = doc.y;
  doc.fontSize(12);
  doc.text(`Application number: ${snap.applicationNumber}`);
  doc.text(`Candidate: ${snap.fullName}`);
  doc.text(`Exam date: ${shift.exam.examDate.toISOString().slice(0, 10)}`);
  doc.text(`Shift: ${shift.code}   Reporting: ${shift.startsAt.toISOString().slice(11, 16)} UTC`);
  doc.text(`Centre: ${centre.name} (${centre.code})`);
  doc.text(`Address: ${centre.address}, ${centre.district.name}`);
  doc.text(`Seat number: ${seat.seatNumber}`);
  if (snap.needsScribe) doc.text('Scribe assistance: approved');
  if (snap.needsGroundFloor) doc.text('Ground-floor seating: approved');
  if (photo) { try { doc.image(photo, 400, top, { fit: [120, 150] }); } catch { doc.text('(photo could not be rendered)', 400, top); } }
  else doc.rect(400, top, 120, 150).stroke().fontSize(9).text('photo pending', 430, top + 70);
  doc.image(qrPng, 50, 420, { width: 140 });
  doc.fontSize(9).text('Scan the QR code to verify this admit card. An outdated or replaced card shows as INVALID.', 200, 460, { width: 300 });
  return { pdf: await pdfToBuffer(doc), qrToken };
}

/** Processes ONE claimed job. Writes the object first (deterministic key => retry overwrites, never duplicates), then a CAS. */
async function processJob(deps: Deps, workerId: string, job: Claimed): Promise<'ready' | 'stale' | 'failed'> {
  const { db, storage } = deps;
  try {
    const { pdf, qrToken } = await renderPdf(deps, job);
    const key = `admitcards/${job.applicationId}/v${job.version}.pdf`;
    await storage.put(key, pdf, 'application/pdf');
    const qrHash = createHash('sha256').update(qrToken).digest('hex');
    return await db.$transaction(async (tx) => {
      // Compare-and-set: only the worker that still owns the lease, and only if the version was not invalidated meanwhile.
      const n = await tx.$executeRaw`
        UPDATE exam."AdmitCardVersion" SET status = 'READY', "objectKey" = ${key}, "qrTokenHash" = ${qrHash}, "generatedAt" = now(), "lockedBy" = NULL, "lockedUntil" = NULL
        WHERE id = ${job.id} AND status = 'GENERATING' AND "lockedBy" = ${workerId}`;
      if (n === 0) return 'stale' as const;
      await enqueueEvent(tx, 'exam', 'admitcard.ready.v1', { applicationId: job.applicationId, version: job.version, objectKey: key }, { producer: PRODUCER });
      return 'ready' as const;
    });
  } catch (err) {
    deps.logger.error({ err, jobId: job.id, applicationId: job.applicationId }, 'admit card generation failed');
    // Give it back (or park it after MAX_ATTEMPTS so one poison card can never block the run).
    await db.$executeRaw`
      UPDATE exam."AdmitCardVersion"
         SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'FAILED'::exam."AdmitCardVersionStatus" ELSE 'PENDING'::exam."AdmitCardVersionStatus" END, "lockedBy" = NULL, "lockedUntil" = NULL
       WHERE id = ${job.id} AND status = 'GENERATING' AND "lockedBy" = ${workerId}`;
    return 'failed';
  }
}

/** One worker iteration: claim a batch, process with bounded concurrency. Returns how many jobs were handled. */
export async function processAdmitCardBatch(deps: Deps, workerId: string): Promise<number> {
  const jobs = await claimBatch(deps.db, workerId, deps.config.ADMIT_BATCH_SIZE, deps.config.ADMIT_LEASE_SECONDS);
  let next = 0;
  const lanes = Array.from({ length: Math.min(deps.config.ADMIT_CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      const r = await processJob(deps, workerId, job);
      deps.metrics.inc(`admitcards_${r}_total`);
    }
  });
  await Promise.all(lanes);
  return jobs.length;
}

/**
 * Invalidate the candidate's current card and queue a new HIGH-priority version (photo change, manual reissue).
 * Row-locks the AdmitCard so concurrent requests serialise; only THIS candidate is touched.
 */
export async function requestRegeneration(tx: Tx, applicationId: string, reason: string): Promise<{ version: number } | null> {
  const locked = await tx.$queryRaw<Array<{ id: string; latestVersion: number }>>`SELECT id, "latestVersion" FROM exam."AdmitCard" WHERE "applicationId" = ${applicationId} FOR UPDATE`;
  const card = locked[0];
  if (!card) return null; // no seat yet: the allocation run will create the card with the current photo
  const cur = await tx.$queryRaw<Array<{ allocationId: string; photoVersion: number }>>`
    SELECT "allocationId", "photoVersion" FROM exam."AdmitCardVersion" WHERE "admitCardId" = ${card.id} AND status IN ('PENDING','GENERATING','READY') LIMIT 1`;
  const snap = await tx.candidateSnapshot.findUniqueOrThrow({ where: { applicationId } });
  if (cur[0] && cur[0].photoVersion >= snap.photoVersion && reason === 'photo changed') return null; // already current: idempotent
  const seat = await tx.seatAllocation.findFirst({ where: { applicationId, status: 'ACTIVE' } });
  if (!seat) return null;
  await tx.$executeRaw`UPDATE exam."AdmitCardVersion" SET status = 'INVALIDATED', "invalidatedReason" = ${reason} WHERE "admitCardId" = ${card.id} AND status IN ('PENDING','GENERATING','READY')`;
  const version = card.latestVersion + 1;
  await tx.admitCardVersion.create({ data: { admitCardId: card.id, version, status: 'PENDING', priority: HIGH, allocationId: seat.id, photoVersion: snap.photoVersion } });
  await tx.admitCard.update({ where: { id: card.id }, data: { latestVersion: version } });
  await enqueueEvent(tx, 'exam', 'admitcard.invalidated.v1', { applicationId, version: version - 1, reason }, { producer: PRODUCER });
  return { version };
}

export interface CardStatus {
  status: 'NOT_ALLOCATED' | 'PENDING' | 'GENERATING' | 'READY' | 'FAILED';
  version?: number;
  /** Position in the generation queue (1 = next). Only for PENDING. */
  queuePosition?: number;
  queueLength?: number;
}

/** Candidate-facing status. Cheap indexed reads only, so thousands of candidates can poll while generation runs. */
export async function admitCardStatus(db: Db, applicationId: string): Promise<CardStatus> {
  const rows = await db.$queryRaw<Array<{ status: string; version: number; priority: number; createdAt: Date }>>`
    SELECT v.status::text AS status, v.version, v.priority, v."createdAt" FROM exam."AdmitCardVersion" v JOIN exam."AdmitCard" c ON c.id = v."admitCardId"
    WHERE c."applicationId" = ${applicationId} AND v.status IN ('PENDING','GENERATING','READY','FAILED') ORDER BY v.version DESC LIMIT 1`;
  const v = rows[0];
  if (!v) return { status: 'NOT_ALLOCATED' };
  if (v.status !== 'PENDING') return { status: v.status as CardStatus['status'], version: v.version };
  const ahead = await db.$queryRaw<Array<{ ahead: bigint; total: bigint }>>`
    SELECT count(*) FILTER (WHERE priority > ${v.priority} OR (priority = ${v.priority} AND "createdAt" < ${v.createdAt})) AS ahead, count(*) AS total
    FROM exam."AdmitCardVersion" WHERE status = 'PENDING'`;
  return { status: 'PENDING', version: v.version, queuePosition: Number(ahead[0]?.ahead ?? 0) + 1, queueLength: Number(ahead[0]?.total ?? 0) };
}

/**
 * QR verification. Public, returns NO personal data. A card is valid only if its signature is genuine AND it is still the
 * READY current version - so an invalidated/replaced card fails even though its signature is mathematically fine.
 */
export async function verifyQr(deps: Deps, token: string): Promise<{ valid: boolean; reason?: string; version?: number; exam?: string; centre?: string; shift?: string }> {
  const parsed = parseQrToken(deps.config.QR_SECRET, token.replace(/^PH:/, ''));
  if (!parsed) return { valid: false, reason: 'MALFORMED_OR_FORGED' };
  const row = await deps.db.$queryRaw<Array<{ status: string; latest: number; centre: string; shift: string; exam: string }>>`
    SELECT v.status::text AS status, c."latestVersion" AS latest, ce.name AS centre, sh.code AS shift, ex.name AS exam
    FROM exam."AdmitCardVersion" v JOIN exam."AdmitCard" c ON c.id = v."admitCardId"
    JOIN exam."SeatAllocation" s ON s.id::text = v."allocationId" JOIN exam."Centre" ce ON ce.id = s."centreId"
    JOIN exam."Shift" sh ON sh.id = s."shiftId" JOIN exam."Exam" ex ON ex.id = sh."examId"
    WHERE c."applicationId" = ${parsed.applicationId} AND v.version = ${parsed.version}`;
  const r = row[0];
  if (!r) return { valid: false, reason: 'UNKNOWN_CARD' };
  if (r.status !== 'READY' || r.latest !== parsed.version) return { valid: false, reason: 'INVALIDATED_OR_REPLACED', version: parsed.version };
  return { valid: true, version: parsed.version, exam: r.exam, centre: r.centre, shift: r.shift };
}

export async function downloadUrl(deps: Deps, applicationId: string): Promise<{ url: string; version: number }> {
  const rows = await deps.db.$queryRaw<Array<{ objectKey: string; version: number }>>`
    SELECT v."objectKey", v.version FROM exam."AdmitCardVersion" v JOIN exam."AdmitCard" c ON c.id = v."admitCardId"
    WHERE c."applicationId" = ${applicationId} AND v.status = 'READY' LIMIT 1`;
  const r = rows[0];
  if (!r) throw AppError.notFound('Admit card is not ready');
  return { url: await deps.storage.presignGet(r.objectKey, 120, `admit-card-v${r.version}.pdf`), version: r.version };
}

/** Cards per status, optionally for ONE exam (via the card's seat -> shift -> exam). */
export async function admitCardSummary(db: Db, examId?: string) {
  const rows = examId
    ? await db.$queryRaw<Array<{ status: string; n: bigint }>>`
        SELECT v.status::text AS status, count(*) AS n FROM exam."AdmitCardVersion" v
        JOIN exam."SeatAllocation" s ON s.id::text = v."allocationId" JOIN exam."Shift" sh ON sh.id = s."shiftId"
        WHERE sh."examId" = ${examId} GROUP BY 1`
    : await db.$queryRaw<Array<{ status: string; n: bigint }>>`SELECT status::text AS status, count(*) AS n FROM exam."AdmitCardVersion" GROUP BY 1`;
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
