import { randomUUID } from 'node:crypto';
import { enqueueEvent, writeAudit, type Tx } from '@parikshahub/database';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';

const PRODUCER = 'examination-service';

/**
 * Publishes the exam + district + shift reference data as ONE snapshot event. Other services keep a local copy
 * (event-carried state transfer) instead of reading this schema. The snapshot is idempotent: consumers upsert.
 */
export async function publishCatalog(tx: Tx, examId: string): Promise<void> {
  const exam = await tx.exam.findUnique({ where: { id: examId }, include: { shifts: true } });
  if (!exam) throw AppError.notFound('Exam not found');
  const districts = await tx.district.findMany();
  await enqueueEvent(tx, 'exam', 'exam.catalog.updated.v1', {
    exam: { id: exam.id, name: exam.name, examDate: exam.examDate.toISOString().slice(0, 10), feePaise: exam.feePaise },
    districts: districts.map((d) => ({ id: d.id, code: d.code, name: d.name })),
    shifts: exam.shifts.map((s) => ({ id: s.id, code: s.code, startsAt: s.startsAt.toISOString() })),
  }, { producer: PRODUCER });
}

export interface BulkSetupInput {
  examName: string;
  examDate: string;
  districts: number;
  centresPerDistrict: number;
  shifts: number;
  /** seats per centre per shift; accessibleShare = fraction reserved as ground-floor/scribe seats */
  seatsPerCentreShift: number;
  accessibleShare: number;
}

/**
 * Creates a whole fictional examination (districts, centres, shifts, capacities) in one transaction - used by the
 * demo seed and the scenario runner. Codes are deterministic so repeated setups are easy to recognise.
 */
export async function bulkSetup(deps: Deps, actorId: string, input: BulkSetupInput) {
  return deps.db.$transaction(async (tx) => {
    const exam = await tx.exam.create({ data: { name: input.examName, examDate: new Date(`${input.examDate}T00:00:00Z`) } });
    const tag = exam.id.slice(0, 6);
    const districts = Array.from({ length: input.districts }, (_, i) => ({ id: randomUUID(), code: `D${String(i + 1).padStart(2, '0')}-${tag}`, name: `District ${i + 1}` }));
    await tx.district.createMany({ data: districts });
    const centres = districts.flatMap((d, di) => Array.from({ length: input.centresPerDistrict }, (_, ci) => ({
      id: randomUUID(), code: `C${di + 1}-${ci + 1}-${tag}`, districtId: d.id, name: `Centre ${di + 1}.${ci + 1}`, address: `${ci + 1} Exam Road, District ${di + 1}`,
    })));
    await tx.centre.createMany({ data: centres });
    const shifts = Array.from({ length: input.shifts }, (_, i) => ({ id: randomUUID(), examId: exam.id, code: `S${i + 1}`, startsAt: new Date(Date.UTC(2026, 7, 15 + Math.floor(i / 2), i % 2 === 0 ? 4 : 9, 0, 0)) }));
    await tx.shift.createMany({ data: shifts });
    const accessible = Math.floor(input.seatsPerCentreShift * input.accessibleShare);
    await tx.centreShiftCapacity.createMany({
      data: centres.flatMap((c) => shifts.map((s) => ({ centreId: c.id, shiftId: s.id, accessibleSeats: accessible, generalSeats: input.seatsPerCentreShift - accessible }))),
    });
    await publishCatalog(tx, exam.id);
    await writeAudit(tx, 'exam', { actorId, action: 'exam.bulk_setup', entityType: 'Exam', entityId: exam.id, metadata: { ...input } });
    return { examId: exam.id, districts: districts.map((d) => d.id), centres: centres.length, shifts: shifts.map((s) => s.id), totalSeats: centres.length * shifts.length * input.seatsPerCentreShift };
  }, { timeout: 120_000 });
}

/**
 * DEV/SCENARIO ONLY: fabricates fictional paid candidates directly in the examination read model so allocation can be
 * exercised at scale without registering 9 lakh users. Deterministic from `seed` (mulberry32). Disabled unless
 * ENABLE_DEV_ENDPOINTS=true.
 */
export async function seedSyntheticCandidates(deps: Deps, input: { examId: string; count: number; seed: number; accessibleShare: number; districtIds: string[] }) {
  let a = input.seed >>> 0;
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (): [string, string, string] => {
    const d = input.districtIds; const first = Math.floor(rnd() * d.length); let second = Math.floor(rnd() * d.length); while (second === first && d.length > 1) second = Math.floor(rnd() * d.length);
    let third = Math.floor(rnd() * d.length); while ((third === first || third === second) && d.length > 2) third = Math.floor(rnd() * d.length);
    return [d[first]!, d[second]!, d[third]!];
  };
  const base = Date.UTC(2026, 0, 1);
  const tag = input.seed.toString(36) + input.examId.slice(0, 4); // unique per exam, so reruns with the same seed never collide
  const rows = Array.from({ length: input.count }, (_, i) => {
    const prefs = pick();
    const acc = rnd() < input.accessibleShare;
    const id = randomUUID();
    return {
      applicationId: id, candidateId: randomUUID(), applicationNumber: `SYN-${tag}-${String(i).padStart(7, '0')}`, examId: input.examId, fullName: `Candidate ${i}`,
      dateOfBirth: `${1990 + Math.floor(rnd() * 15)}-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}`,
      pref1DistrictId: prefs[0], pref2DistrictId: prefs[1], pref3DistrictId: prefs[2],
      needsScribe: acc && rnd() < 0.5, needsGroundFloor: acc, submittedAt: new Date(base + Math.floor(rnd() * 86_400_000 * 20)), feeSettled: true,
    };
  });
  for (let i = 0; i < rows.length; i += 5000) await deps.db.candidateSnapshot.createMany({ data: rows.slice(i, i + 5000), skipDuplicates: true });
  await deps.db.$executeRaw`
    INSERT INTO exam."OutboxEvent" (id, "eventType", envelope, "createdAt", attempts)
    SELECT g.id, 'application.submitted.v1', jsonb_build_object('eventId', g.id, 'type', 'application.submitted', 'version', 1,
      'occurredAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'producer', 'examination-service', 'correlationId', ${'seed-' + tag}::text,
      'causationId', NULL, 'traceId', ${'seed-' + tag}::text,
      'payload', jsonb_build_object('applicationId', g."applicationId", 'candidateId', g."candidateId", 'applicationNumber', g."applicationNumber", 'examId', g."examId",
        'preferences', jsonb_build_array(g."pref1DistrictId", g."pref2DistrictId", g."pref3DistrictId"), 'needsScribe', g."needsScribe", 'needsGroundFloor', g."needsGroundFloor",
        'submittedAt', to_char(g."submittedAt" AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'fullName', g."fullName", 'dateOfBirth', g."dateOfBirth", 'photoKey', NULL, 'photoVersion', 0)),
      now(), 0
    FROM (SELECT gen_random_uuid() AS id, s.* FROM exam."CandidateSnapshot" s WHERE s."applicationNumber" LIKE ${'SYN-' + tag + '-%'}) g`;
  await deps.db.$executeRaw`
    INSERT INTO exam."OutboxEvent" (id, "eventType", envelope, "createdAt", attempts)
    SELECT g.id, 'candidate.contact.registered.v1', jsonb_build_object('eventId', g.id, 'type', 'candidate.contact.registered', 'version', 1,
      'occurredAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'producer', 'examination-service', 'correlationId', ${'seed-' + tag}::text,
      'causationId', NULL, 'traceId', ${'seed-' + tag}::text,
      'payload', jsonb_build_object('candidateId', g."candidateId", 'phone', '+91' || lpad((abs(hashtext(g."applicationNumber")) % 10000000000)::text, 10, '0'), 'fullName', g."fullName")),
      now(), 0
    FROM (SELECT gen_random_uuid() AS id, s.* FROM exam."CandidateSnapshot" s WHERE s."applicationNumber" LIKE ${'SYN-' + tag + '-%'}) g`;
  return { created: rows.length };
}
