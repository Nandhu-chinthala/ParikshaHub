import { createHash } from 'node:crypto';
import { z } from 'zod';
import { enqueueEvent, writeAudit, type Db } from '@parikshahub/database';
import { canonicalJson, deterministicSheetId } from '@parikshahub/domain';
import { sniffImage } from '@parikshahub/platform';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';

const PRODUCER = 'examination-service';

export const batchSchema = z.object({
  /** Client-chosen identity of the WHOLE batch (e.g. hash of the manifest). Same key => same batch => duplicate upload detected. */
  batchKey: z.string().min(8).max(128),
  centreId: z.string().uuid(),
  shiftId: z.string().uuid(),
  expectedChunks: z.number().int().min(1).max(10_000),
  expectedSheets: z.number().int().min(1).max(1_000_000),
});

export const chunkSchema = z.object({
  /** sha256 over canonicalJson(sheets) - detects corruption in transit; mismatch => 422 and the hub simply re-sends. */
  checksum: z.string().length(64),
  sheets: z.array(z.object({
    rollNumber: z.string().min(1).max(40),
    imageBase64: z.string().min(1),
    /** Machine-read (OMR) answers extracted by the hub: question number -> option or null for blank. */
    responses: z.record(z.string(), z.string().nullable()),
  })).min(1).max(100),
});

/**
 * Create-or-resume a batch. Idempotent on batchKey: a hub that lost its connection calls this again and learns which
 * chunks the server already has (resume), and a hub that uploads the SAME batch twice learns it is already complete.
 */
export async function openBatch(deps: Deps, userId: string, input: z.infer<typeof batchSchema>) {
  const inserted = await deps.db.$executeRaw`
    INSERT INTO exam."ScanBatch" (id, "batchKey", "centreId", "shiftId", status, "expectedChunks", "expectedSheets", "createdBy", "createdAt")
    VALUES (gen_random_uuid(), ${input.batchKey}, ${input.centreId}::uuid, ${input.shiftId}::uuid, 'UPLOADING', ${input.expectedChunks}, ${input.expectedSheets}, ${userId}, now())
    ON CONFLICT ("batchKey") DO NOTHING`;
  const batch = await deps.db.scanBatch.findUniqueOrThrow({ where: { batchKey: input.batchKey }, include: { chunks: { select: { chunkIndex: true } } } });
  if (batch.centreId !== input.centreId || batch.shiftId !== input.shiftId) throw AppError.conflict('batchKey already used for a different centre/shift');
  if (inserted === 0) deps.metrics.inc('scan_batch_reopened_total');
  return {
    batchId: batch.id, status: batch.status, created: inserted > 0,
    duplicateOfCompletedBatch: batch.status !== 'UPLOADING',
    receivedChunks: batch.chunks.map((c) => c.chunkIndex).sort((a, b) => a - b),
    expectedChunks: batch.expectedChunks,
  };
}

/**
 * Store one chunk. Safe to retry any number of times:
 *  - images go to object storage under a DETERMINISTIC key (sha256(centre|shift|roll)) => re-upload overwrites itself;
 *  - AnswerSheet rows INSERT ... ON CONFLICT DO NOTHING on the same deterministic id => a sheet exists once;
 *  - the chunk row is UNIQUE(batchId, chunkIndex) => a re-sent chunk is acknowledged as duplicate.
 * A corrupt/unreadable image becomes a QUARANTINED sheet + a review ticket; it never fails the chunk, so sheets behind it
 * in the same batch are not blocked.
 */
export async function storeChunk(deps: Deps, batchId: string, index: number, body: z.infer<typeof chunkSchema>) {
  const batch = await deps.db.scanBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw AppError.notFound('Batch not found');
  if (batch.status !== 'UPLOADING') return { duplicate: true, accepted: 0, quarantined: 0 };
  if (index < 0 || index >= batch.expectedChunks) throw AppError.validation('chunk index out of range');
  const actual = createHash('sha256').update(canonicalJson(body.sheets)).digest('hex');
  if (actual !== body.checksum) throw new AppError('VALIDATION_ERROR', 422, 'Chunk checksum mismatch - please re-send this chunk');
  if (await deps.db.scanUploadChunk.findUnique({ where: { batchId_chunkIndex: { batchId, chunkIndex: index } } })) return { duplicate: true, accepted: 0, quarantined: 0 };

  const centre = batch.centreId;
  const prepared = [] as Array<{ id: string; roll: string; key: string; checksum: string; ok: boolean; responses: Record<string, string | null> }>;
  for (const s of body.sheets) {
    const bytes = Buffer.from(s.imageBase64, 'base64');
    const id = deterministicSheetId(centre, batch.shiftId, s.rollNumber);
    const type = sniffImage(bytes);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const key = `sheets/${id}.${type?.ext ?? 'bin'}`;
    await deps.storage.put(key, bytes, type?.mime ?? 'application/octet-stream'); // quarantined files are kept for the reviewer
    prepared.push({ id, roll: s.rollNumber, key, checksum, ok: type !== null, responses: s.responses });
  }

  let accepted = 0, quarantined = 0;
  await deps.db.$transaction(async (tx) => {
    for (const p of prepared) {
      const status = p.ok ? 'RECEIVED' : 'QUARANTINED';
      const n = await tx.$executeRaw`
        INSERT INTO exam."AnswerSheet" (id, "batchId", "centreId", "shiftId", "rollNumber", status, "imageKey", checksum, responses, "createdAt")
        VALUES (${p.id}, ${batchId}::uuid, ${centre}::uuid, ${batch.shiftId}::uuid, ${p.roll}, ${status}::exam."SheetStatus", ${p.key}, ${p.checksum}, ${JSON.stringify(p.responses)}::jsonb, now())
        ON CONFLICT (id) DO NOTHING`;
      if (n === 0) continue; // same sheet already stored (earlier chunk/batch): collapsed, not duplicated
      if (p.ok) accepted++;
      else {
        quarantined++;
        await tx.sheetReview.create({ data: { sheetId: p.id, reason: 'CORRUPT_IMAGE' } });
        await enqueueEvent(tx, 'exam', 'sheet.quarantined.v1', { sheetId: p.id, batchId, reason: 'CORRUPT_IMAGE' }, { producer: PRODUCER }); // alert/notification hook
      }
    }
    await tx.$executeRaw`INSERT INTO exam."ScanUploadChunk" (id, "batchId", "chunkIndex", checksum, "objectKey", "sheetCount", "receivedAt")
      VALUES (gen_random_uuid(), ${batchId}::uuid, ${index}, ${body.checksum}, ${'inline'}, ${body.sheets.length}, now()) ON CONFLICT ("batchId", "chunkIndex") DO NOTHING`;
  });
  deps.metrics.inc('scan_sheets_accepted_total', accepted);
  deps.metrics.inc('scan_sheets_quarantined_total', quarantined);
  return { duplicate: false, accepted, quarantined };
}

/**
 * Finish a batch: all chunks must be present (else 409 with the missing indexes so the hub can resume). Then every
 * RECEIVED sheet is routed exactly once:
 *   unknown roll number         -> NEEDS_REVIEW (UNKNOWN_ROLL)
 *   candidate marked ABSENT     -> NEEDS_REVIEW (ABSENT_CANDIDATE): flagged, NOT scored
 *   otherwise                   -> ACCEPTED + `sheet.accepted` event (carries checksum + responses to the evaluation service)
 * Only sheets still in RECEIVED are touched, so completing twice is harmless.
 */
export async function completeBatch(deps: Deps, userId: string, batchId: string) {
  const batch = await deps.db.scanBatch.findUnique({ where: { id: batchId }, include: { chunks: { select: { chunkIndex: true } } } });
  if (!batch) throw AppError.notFound('Batch not found');
  const have = new Set(batch.chunks.map((c) => c.chunkIndex));
  const missing = Array.from({ length: batch.expectedChunks }, (_, i) => i).filter((i) => !have.has(i));
  if (missing.length && batch.status === 'UPLOADING') throw AppError.conflict('Batch is incomplete', { missingChunks: missing });

  return deps.db.$transaction(async (tx) => {
    await tx.$executeRaw`UPDATE exam."ScanBatch" SET status = 'COMPLETE', "completedAt" = COALESCE("completedAt", now()) WHERE id = ${batchId}::uuid AND status = 'UPLOADING'`;
    const sheets = await tx.$queryRaw<Array<{ id: string; rollNumber: string; shiftId: string; checksum: string; responses: Record<string, string | null> }>>`
      SELECT id, "rollNumber", "shiftId", checksum, responses FROM exam."AnswerSheet" WHERE "batchId" = ${batchId}::uuid AND status = 'RECEIVED' FOR UPDATE`;
    let accepted = 0, review = 0;
    for (const s of sheets) {
      const snap = await tx.candidateSnapshot.findUnique({ where: { applicationNumber: s.rollNumber }, select: { applicationId: true } });
      const att = snap ? await tx.attendance.findUnique({ where: { applicationId_shiftId: { applicationId: snap.applicationId, shiftId: s.shiftId } } }) : null;
      if (!snap || att?.status === 'ABSENT') {
        const reason = !snap ? 'UNKNOWN_ROLL' : 'ABSENT_CANDIDATE';
        await tx.$executeRaw`UPDATE exam."AnswerSheet" SET status = 'NEEDS_REVIEW', "applicationId" = ${snap?.applicationId ?? null} WHERE id = ${s.id}`;
        await tx.sheetReview.upsert({ where: { sheetId_reason: { sheetId: s.id, reason } }, create: { sheetId: s.id, reason }, update: {} });
        review++;
        continue;
      }
      await tx.$executeRaw`UPDATE exam."AnswerSheet" SET status = 'ACCEPTED', "applicationId" = ${snap.applicationId} WHERE id = ${s.id}`;
      await enqueueEvent(tx, 'exam', 'sheet.accepted.v1', { sheetId: s.id, applicationId: snap.applicationId, shiftId: s.shiftId, checksum: s.checksum, responses: s.responses, flaggedAbsent: false }, { producer: PRODUCER });
      accepted++;
    }
    const total = await tx.answerSheet.count({ where: { batchId } });
    await tx.processingStatus.upsert({ where: { subject: `scan-batch:${batchId}` }, create: { subject: `scan-batch:${batchId}`, state: 'COMPLETE', detail: { expectedSheets: batch.expectedSheets, storedSheets: total, missingSheets: Math.max(0, batch.expectedSheets - total) } }, update: { state: 'COMPLETE', detail: { expectedSheets: batch.expectedSheets, storedSheets: total, missingSheets: Math.max(0, batch.expectedSheets - total) } } });
    await writeAudit(tx, 'exam', { actorId: userId, action: 'scan.batch.completed', entityType: 'ScanBatch', entityId: batchId, metadata: { accepted, review, expectedSheets: batch.expectedSheets, storedSheets: total } });
    return { batchId, status: 'COMPLETE', routedToScoring: accepted, routedToReview: review, expectedSheets: batch.expectedSheets, storedSheets: total, missingSheets: Math.max(0, batch.expectedSheets - total) };
  }, { timeout: 120_000 });
}

/** Late attendance (offline centre): newest `recordedAt` wins, regardless of arrival order. Idempotent. */
export async function recordAttendance(deps: Deps, items: Array<{ applicationId: string; shiftId: string; centreId: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }>) {
  return deps.db.$transaction(async (tx) => {
    let applied = 0;
    for (const i of items) {
      const n = await tx.$executeRaw`
        INSERT INTO exam."Attendance" (id, "applicationId", "shiftId", "centreId", status, "recordedAt", "receivedAt")
        VALUES (gen_random_uuid(), ${i.applicationId}, ${i.shiftId}::uuid, ${i.centreId}::uuid, ${i.status}::exam."AttendanceStatus", ${new Date(i.recordedAt)}, now())
        ON CONFLICT ("applicationId", "shiftId") DO UPDATE SET status = EXCLUDED.status, "recordedAt" = EXCLUDED."recordedAt", "centreId" = EXCLUDED."centreId", "receivedAt" = now()
        WHERE exam."Attendance"."recordedAt" < EXCLUDED."recordedAt"`;
      if (n > 0) {
        applied++;
        await enqueueEvent(tx, 'exam', 'attendance.recorded.v1', { applicationId: i.applicationId, shiftId: i.shiftId, centreId: i.centreId, status: i.status, recordedAt: new Date(i.recordedAt).toISOString() }, { producer: PRODUCER });
      }
    }
    return { received: items.length, applied, ignoredAsStale: items.length - applied };
  });
}

export async function scanSummary(db: Db, batchId: string) {
  const sheets = await db.$queryRaw<Array<{ status: string; n: bigint }>>`SELECT status::text AS status, count(*) AS n FROM exam."AnswerSheet" WHERE "batchId" = ${batchId}::uuid GROUP BY 1`;
  const b = await db.scanBatch.findUnique({ where: { id: batchId }, include: { chunks: { select: { chunkIndex: true } } } });
  return b && { batchId, status: b.status, expectedChunks: b.expectedChunks, receivedChunks: b.chunks.length, expectedSheets: b.expectedSheets, sheets: Object.fromEntries(sheets.map((s) => [s.status, Number(s.n)])) };
}
