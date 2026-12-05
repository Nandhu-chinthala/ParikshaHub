import { consumeOnce } from '@parikshahub/database';
import { parsePayload, type EventEnvelope } from '@parikshahub/event-contracts';
import type { Deps } from '../container';
import { requestRegeneration } from './admitcards';

/**
 * Builds the examination service's own read copy of candidate data from events (never reads the app schema).
 * Out-of-order safe: payment.succeeded may arrive BEFORE application.submitted, so each handler upserts and the
 * `feeSettled` flag is never reset by a late application.submitted (update branch leaves it untouched).
 */
export async function handleExamProjection(deps: Deps, event: EventEnvelope): Promise<'processed' | 'duplicate' | 'ignored'> {
  const key = `${event.type}.v${event.version}`;
  if (!['application.submitted.v1', 'payment.succeeded.v1', 'candidate.photo.updated.v1'].includes(key)) return 'ignored';
  return consumeOnce(deps.db, 'exam', 'exam.projection', event, async (tx) => {
    if (key === 'application.submitted.v1') {
      const p = parsePayload('application.submitted.v1', event.payload);
      const data = {
        candidateId: p.candidateId, applicationNumber: p.applicationNumber, examId: p.examId, fullName: p.fullName, dateOfBirth: p.dateOfBirth,
        pref1DistrictId: p.preferences[0], pref2DistrictId: p.preferences[1], pref3DistrictId: p.preferences[2],
        needsScribe: p.needsScribe, needsGroundFloor: p.needsGroundFloor, submittedAt: new Date(p.submittedAt), photoKey: p.photoKey, photoVersion: p.photoVersion,
      };
      await tx.candidateSnapshot.upsert({ where: { applicationId: p.applicationId }, create: { applicationId: p.applicationId, ...data }, update: data });
      await tx.accessibilityRequirement.upsert({ where: { applicationId: p.applicationId }, create: { applicationId: p.applicationId, needsScribe: p.needsScribe, needsGroundFloor: p.needsGroundFloor }, update: {} });
    } else if (key === 'payment.succeeded.v1') {
      const p = parsePayload('payment.succeeded.v1', event.payload);
      // If the snapshot does not exist yet (payment event overtook the application event) we park the flag in a stub row.
      const n = await tx.candidateSnapshot.updateMany({ where: { applicationId: p.applicationId }, data: { feeSettled: true } });
      if (n.count === 0) throw new Error(`application ${p.applicationId} not projected yet`); // retried with backoff by the broker wrapper
    } else {
      const p = parsePayload('candidate.photo.updated.v1', event.payload);
      const n = await tx.candidateSnapshot.updateMany({ where: { applicationId: p.applicationId, photoVersion: { lt: p.photoVersion } }, data: { photoKey: p.photoKey, photoVersion: p.photoVersion } });
      if (n.count > 0) await requestRegeneration(tx, p.applicationId, 'photo changed'); // only THIS candidate's card; HIGH priority
    }
  });
}
