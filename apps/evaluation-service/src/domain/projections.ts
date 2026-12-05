import { consumeOnce } from '@parikshahub/database';
import { parsePayload, type EventEnvelope } from '@parikshahub/event-contracts';
import type { Deps } from '../container';

/**
 * Evaluation's local read copies, fed by events. Every handler is an UPSERT (or a "newest wins" write), so duplicates,
 * late deliveries and out-of-order deliveries all converge to the same state.
 */
export async function handleEvalProjection(deps: Deps, event: EventEnvelope): Promise<'processed' | 'duplicate' | 'ignored'> {
  const key = `${event.type}.v${event.version}`;
  const known = ['exam.catalog.updated.v1', 'application.submitted.v1', 'sheet.accepted.v1', 'attendance.recorded.v1', 'objection.paid.v1'];
  if (!known.includes(key)) return 'ignored';
  return consumeOnce(deps.db, 'eval', 'eval.projection', event, async (tx) => {
    if (key === 'exam.catalog.updated.v1') {
      const p = parsePayload(key, event.payload);
      for (const s of p.shifts) await tx.shiftCatalog.upsert({ where: { shiftId: s.id }, create: { shiftId: s.id, examId: p.exam.id, code: s.code }, update: { code: s.code } });
    } else if (key === 'application.submitted.v1') {
      const p = parsePayload(key, event.payload);
      const d = { candidateId: p.candidateId, applicationNumber: p.applicationNumber, fullName: p.fullName, dateOfBirth: p.dateOfBirth };
      await tx.resultCandidate.upsert({ where: { applicationId: p.applicationId }, create: { applicationId: p.applicationId, ...d }, update: d });
    } else if (key === 'sheet.accepted.v1') {
      const p = parsePayload(key, event.payload);
      // sheetId is deterministic: a re-delivered or re-uploaded sheet maps onto the same row => never two sheets to score.
      await tx.scannedSheet.upsert({ where: { sheetId: p.sheetId }, create: { sheetId: p.sheetId, applicationId: p.applicationId, shiftId: p.shiftId, checksum: p.checksum, responses: p.responses, flaggedAbsent: p.flaggedAbsent }, update: {} });
    } else if (key === 'attendance.recorded.v1') {
      const p = parsePayload(key, event.payload);
      const when = new Date(p.recordedAt);
      await tx.$executeRaw`INSERT INTO eval."AttendanceFlag" ("applicationId", absent, "recordedAt") VALUES (${p.applicationId}, ${p.status === 'ABSENT'}, ${when})
        ON CONFLICT ("applicationId") DO UPDATE SET absent = EXCLUDED.absent, "recordedAt" = EXCLUDED."recordedAt" WHERE eval."AttendanceFlag"."recordedAt" < EXCLUDED."recordedAt"`;
    } else {
      const p = parsePayload('objection.paid.v1', event.payload);
      const n = await tx.objection.updateMany({ where: { id: p.objectionId, status: 'PENDING_PAYMENT' }, data: { status: 'PAID', feePaymentId: p.paymentId } });
      if (n.count === 0 && !(await tx.objection.findUnique({ where: { id: p.objectionId } }))) throw new Error(`objection ${p.objectionId} not found yet`); // retry: event overtook creation
    }
  });
}
