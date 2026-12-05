import { z } from 'zod';

const id = z.string().min(1);
const iso = z.string().datetime();

/**
 * EVENT CATALOGUE. Each entry = (type, version) -> payload schema.
 * Compatibility rules (docs/events.md):
 *  - Adding an OPTIONAL field is backward compatible and stays in the same version.
 *  - Removing/renaming/retyping a field, or making one required, requires a NEW version.
 *  - Producers may publish old and new versions side by side; consumers declare which versions they accept
 *    and use `upcast` to lift old payloads.
 * Payloads carry IDs and only the personal data a consumer genuinely needs.
 */
export const eventSchemas = {
  'application.submitted.v1': z.object({
    applicationId: id, candidateId: id, applicationNumber: id, examId: id,
    preferences: z.tuple([id, id, id]),
    needsScribe: z.boolean(), needsGroundFloor: z.boolean(),
    submittedAt: iso, fullName: z.string(), dateOfBirth: z.string(), photoKey: z.string().nullable(), photoVersion: z.number().int(),
  }),
  'exam.catalog.updated.v1': z.object({
    exam: z.object({ id, name: z.string(), examDate: z.string(), feePaise: z.number().int() }),
    districts: z.array(z.object({ id, code: z.string(), name: z.string() })),
    shifts: z.array(z.object({ id, code: z.string(), startsAt: iso })),
  }),
  'payment.succeeded.v1': z.object({ applicationId: id, paymentId: id, amountPaise: z.number().int().nonnegative(), waived: z.boolean() }),
  'payment.refund.requested.v1': z.object({ objectionId: id, paymentId: id, amountPaise: z.number().int().positive() }),
  'payment.refunded.v1': z.object({ objectionId: id, refundId: id, amountPaise: z.number().int().positive() }),
  'candidate.photo.updated.v1': z.object({ applicationId: id, candidateId: id, photoKey: z.string(), photoVersion: z.number().int() }),
  'candidate.contact.registered.v1': z.object({ candidateId: id, phone: z.string(), fullName: z.string() }),

  'allocation.requested.v1': z.object({ examId: id, runId: id }),
  'allocation.completed.v1': z.object({ examId: id, runId: id, allocated: z.number().int(), unallocated: z.number().int(), fingerprint: z.string() }),
  'seat.allocated.v1': z.object({ applicationId: id, candidateId: id, allocationId: id, centreId: id, shiftId: id, seatNumber: z.number().int() }),
  'centre.cancelled.v1': z.object({ examId: id, centreId: id, reason: z.string() }),

  'admitcard.requested.v1': z.object({ applicationId: id, allocationId: id, priority: z.enum(['NORMAL', 'HIGH']), reason: z.string() }),
  'admitcard.ready.v1': z.object({ applicationId: id, version: z.number().int(), objectKey: z.string() }),
  'admitcard.invalidated.v1': z.object({ applicationId: id, version: z.number().int(), reason: z.string() }),

  'attendance.recorded.v1': z.object({ applicationId: id, shiftId: id, centreId: id, status: z.enum(['PRESENT', 'ABSENT']), recordedAt: iso }),
  'sheet.accepted.v1': z.object({ sheetId: id, applicationId: z.string().nullable(), shiftId: id, checksum: z.string(), responses: z.record(z.string(), z.string().nullable()), flaggedAbsent: z.boolean() }),
  'sheet.quarantined.v1': z.object({ sheetId: id, batchId: id, reason: z.string() }),

  // answer key: v1 -> v2 demonstrates schema evolution (v2 makes `reason` required and adds `changedQuestions`).
  'answerkey.published.v1': z.object({ examId: id, shiftId: id, answerKeyVersionId: id, version: z.number().int() }),
  'answerkey.published.v2': z.object({ examId: id, shiftId: id, answerKeyVersionId: id, version: z.number().int(), reason: z.string(), changedQuestions: z.array(z.number().int()) }),
  'objection.created.v1': z.object({ objectionId: id, applicationId: id, candidateId: id }),
  'objection.paid.v1': z.object({ objectionId: id, applicationId: id, paymentId: id }),
  'objection.upheld.v1': z.object({ objectionId: id, applicationId: id, paymentId: id }),

  'rescoring.requested.v1': z.object({ workflowId: id, sheetId: id, answerKeyVersionId: id }),
  'rescoring.sheet.done.v1': z.object({ workflowId: id, sheetId: id, scoreId: id }),

  'result.published.v1': z.object({ examId: id, revisionId: id, revisionNumber: z.number().int(), kind: z.enum(['PROVISIONAL', 'FINAL', 'CORRECTION']) }),
  'result.revised.v1': z.object({ examId: id, revisionId: id, revisionNumber: z.number().int(), reason: z.string(), changedCandidates: z.number().int() }),

  'notification.requested.v1': z.object({ candidateId: id, kind: z.string(), businessKey: z.string(), message: z.string() }),
  'department.notification.requested.v1': z.object({ examId: id, revisionId: id, revisionNumber: z.number().int(), reason: z.string() }),
} as const;

export type EventKey = keyof typeof eventSchemas;
export type EventPayload<K extends EventKey> = z.infer<(typeof eventSchemas)[K]>;

export function parsePayload<K extends EventKey>(key: K, payload: unknown): EventPayload<K> {
  return eventSchemas[key].parse(payload) as EventPayload<K>;
}

export const isKnownEvent = (key: string): key is EventKey => key in eventSchemas;

/** Lifts an old payload to the latest shape so consumers only need ONE code path. */
export function upcastAnswerKeyPublished(version: 1 | 2, payload: unknown): EventPayload<'answerkey.published.v2'> {
  if (version === 2) return parsePayload('answerkey.published.v2', payload);
  const v1 = parsePayload('answerkey.published.v1', payload);
  return { ...v1, reason: 'unspecified (v1 event)', changedQuestions: [] };
}
