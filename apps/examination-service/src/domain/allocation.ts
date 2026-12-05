import { randomUUID } from 'node:crypto';
import { Prisma, enqueueEvent, writeAudit, type Db, type Tx } from '@parikshahub/database';
import {
  allocateSeats, fingerprintAllocation, reallocateAfterCancellation,
  type AllocCandidate, type AllocSlot, type Allocation, type AllocationResult,
} from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import type { Deps } from '../container';

const PRODUCER = 'examination-service';
const CARD_STATUSES = `('PENDING','GENERATING','READY')`;

async function loadCandidates(db: Db | Tx, examId: string): Promise<AllocCandidate[]> {
  const rows = await db.candidateSnapshot.findMany({
    where: { examId, feeSettled: true },
    select: { applicationId: true, submittedAt: true, pref1DistrictId: true, pref2DistrictId: true, pref3DistrictId: true, needsScribe: true, needsGroundFloor: true },
  });
  return rows.map((r) => ({
    id: r.applicationId, submittedAt: r.submittedAt.toISOString(),
    preferences: [r.pref1DistrictId, r.pref2DistrictId, r.pref3DistrictId] as [string, string, string],
    needsAccessibleSeat: r.needsScribe || r.needsGroundFloor,
  }));
}

/** Only ACTIVE (not cancelled) centres can receive candidates. */
async function loadSlots(db: Db | Tx, examId: string): Promise<AllocSlot[]> {
  const rows = await db.$queryRaw<Array<{ centreId: string; shiftId: string; districtId: string; accessibleSeats: number; generalSeats: number }>>`
    SELECT cs."centreId", cs."shiftId", c."districtId", cs."accessibleSeats", cs."generalSeats"
    FROM exam."CentreShiftCapacity" cs
    JOIN exam."Centre" c ON c.id = cs."centreId" JOIN exam."Shift" sh ON sh.id = cs."shiftId"
    WHERE sh."examId" = ${examId}::uuid AND c.status = 'ACTIVE'`;
  return rows;
}

async function loadCurrent(db: Db | Tx): Promise<Array<Allocation & { rowId: string }>> {
  const rows = await db.$queryRaw<Array<{ id: string; applicationId: string; centreId: string; shiftId: string; seatNumber: number; preferenceRank: number }>>`
    SELECT id, "applicationId", "centreId", "shiftId", "seatNumber", "preferenceRank" FROM exam."SeatAllocation" WHERE status = 'ACTIVE'`;
  return rows.map((r) => ({ rowId: r.id, candidateId: r.applicationId, centreId: r.centreId, shiftId: r.shiftId, seatNumber: r.seatNumber, preferenceRank: r.preferenceRank as 1 | 2 | 3 }));
}

const sameSeat = (a: Allocation, b: Allocation) => a.centreId === b.centreId && a.shiftId === b.shiftId && a.seatNumber === b.seatNumber;
const chunk = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Persists an allocation result atomically and with MINIMAL CHURN: unchanged seats keep their row (and therefore their
 * admit card); only changed/new seats are superseded/inserted and only THEIR cards are invalidated and re-queued.
 * Safety nets, in order: advisory lock (one allocator at a time) -> partial unique indexes (one active seat per
 * candidate, one candidate per seat) -> CHECK constraint (allocatedSeats <= seats).
 */
async function applyAllocation(tx: Tx, runId: string, examId: string, next: AllocationResult): Promise<{ changed: number; unchanged: number }> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'allocation:' + examId}))`;
  const current = await loadCurrent(tx);
  const curByCand = new Map(current.map((c) => [c.candidateId, c]));
  const nextByCand = new Map(next.allocations.map((a) => [a.candidateId, a]));

  const supersede: string[] = [];
  const touchedApps: string[] = [];
  for (const c of current) {
    const n = nextByCand.get(c.candidateId);
    if (!n || !sameSeat(c, n)) { supersede.push(c.rowId); touchedApps.push(c.candidateId); }
  }
  const insert = next.allocations.filter((a) => { const c = curByCand.get(a.candidateId); return !c || !sameSeat(c, a); });

  for (const ids of chunk(supersede, 10_000)) await tx.$executeRaw`UPDATE exam."SeatAllocation" SET status = 'SUPERSEDED' WHERE id = ANY(${ids}::uuid[])`;
  // Cards of candidates who lost/changed their seat become invalid IMMEDIATELY (before any new version exists).
  for (const apps of chunk(touchedApps, 10_000)) {
    await tx.$executeRaw`
      UPDATE exam."AdmitCardVersion" v SET status = 'INVALIDATED', "invalidatedReason" = 'seat changed'
      FROM exam."AdmitCard" c WHERE v."admitCardId" = c.id AND c."applicationId" = ANY(${apps}::text[]) AND v.status IN ('PENDING','GENERATING','READY')`;
  }
  for (const rows of chunk(insert, 5000)) {
    await tx.seatAllocation.createMany({ data: rows.map((a) => ({ id: randomUUID(), applicationId: a.candidateId, runId, centreId: a.centreId, shiftId: a.shiftId, seatNumber: a.seatNumber, preferenceRank: a.preferenceRank, status: 'ACTIVE' as const })) });
  }
  await tx.$executeRaw`
    UPDATE exam."CentreShiftCapacity" c SET "allocatedSeats" = COALESCE((
      SELECT count(*) FROM exam."SeatAllocation" s WHERE s."centreId" = c."centreId" AND s."shiftId" = c."shiftId" AND s.status = 'ACTIVE'), 0)`;

  await tx.unallocatedCandidate.deleteMany({});
  for (const rows of chunk(next.unallocated, 5000)) await tx.unallocatedCandidate.createMany({ data: rows.map((u) => ({ applicationId: u.candidateId, runId, reason: u.reason })) });

  // Admit cards for new/changed seats (set-based SQL: one statement per step, regardless of volume).
  if (insert.length) {
    await tx.$executeRaw`INSERT INTO exam."AdmitCard" (id, "applicationId", "latestVersion", "createdAt")
      SELECT gen_random_uuid(), s."applicationId", 0, now() FROM exam."SeatAllocation" s WHERE s."runId" = ${runId}::uuid AND s.status = 'ACTIVE' ON CONFLICT ("applicationId") DO NOTHING`;
    await tx.$executeRaw`INSERT INTO exam."AdmitCardVersion" (id, "admitCardId", version, status, priority, "allocationId", "photoVersion", "createdAt")
      SELECT gen_random_uuid(), c.id, c."latestVersion" + 1, 'PENDING'::exam."AdmitCardVersionStatus", 0, s.id::text, COALESCE(sn."photoVersion", 0), now()
      FROM exam."SeatAllocation" s JOIN exam."AdmitCard" c ON c."applicationId" = s."applicationId"
      LEFT JOIN exam."CandidateSnapshot" sn ON sn."applicationId" = s."applicationId"
      WHERE s."runId" = ${runId}::uuid AND s.status = 'ACTIVE'`;
    await tx.$executeRaw`UPDATE exam."AdmitCard" c SET "latestVersion" = v.mx
      FROM (SELECT "admitCardId", max(version) AS mx FROM exam."AdmitCardVersion" GROUP BY 1) v
      WHERE v."admitCardId" = c.id AND c."latestVersion" <> v.mx AND c."applicationId" IN (SELECT "applicationId" FROM exam."SeatAllocation" WHERE "runId" = ${runId}::uuid)`;
  }
  return { changed: insert.length, unchanged: next.allocations.length - insert.length };
}

export async function requestAllocation(deps: Deps, actorId: string, examId: string) {
  return deps.db.$transaction(async (tx) => {
    const run = await tx.allocationRun.create({ data: { examId, status: 'QUEUED' } });
    await enqueueEvent(tx, 'exam', 'allocation.requested.v1', { examId, runId: run.id }, { producer: PRODUCER });
    await writeAudit(tx, 'exam', { actorId, action: 'allocation.requested', entityType: 'AllocationRun', entityId: run.id });
    return run;
  });
}

/**
 * ALLOCATION WORKER LOGIC. Idempotent by run status: a redelivered message for a COMPLETED run does nothing;
 * a run interrupted by a crash is simply recomputed (pure, deterministic) and applied in one transaction, so
 * partial results are never visible. If the output is identical to what is already stored, nothing is written.
 */
export async function runAllocation(deps: Deps, examId: string, runId: string): Promise<{ status: string; allocated: number; unallocated: number; fingerprint: string; changed: number }> {
  const run = await deps.db.allocationRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error(`allocation run ${runId} not found`);
  if (run.status === 'COMPLETED') return { status: 'COMPLETED', allocated: run.allocated, unallocated: run.unallocated, fingerprint: run.fingerprint ?? '', changed: 0 };
  await deps.db.allocationRun.update({ where: { id: runId }, data: { status: 'RUNNING' } });

  const [candidates, slots] = await Promise.all([loadCandidates(deps.db, examId), loadSlots(deps.db, examId)]);
  const result = allocateSeats(candidates, slots);
  const fingerprint = fingerprintAllocation(result);
  const out = await deps.db.$transaction(async (tx) => {
    const applied = await applyAllocation(tx, runId, examId, result);
    await tx.allocationRun.update({ where: { id: runId }, data: { status: 'COMPLETED', allocated: result.allocations.length, unallocated: result.unallocated.length, fingerprint, finishedAt: new Date() } });
    await enqueueEvent(tx, 'exam', 'allocation.completed.v1', { examId, runId, allocated: result.allocations.length, unallocated: result.unallocated.length, fingerprint }, { producer: PRODUCER });
    return applied;
  }, { timeout: 600_000, maxWait: 30_000 }).catch(async (err) => {
    await deps.db.allocationRun.update({ where: { id: runId }, data: { status: 'FAILED' } }).catch(() => undefined);
    throw err;
  });
  deps.metrics.inc('allocation_runs_total');
  return { status: 'COMPLETED', allocated: result.allocations.length, unallocated: result.unallocated.length, fingerprint, changed: out.changed };
}

/** Marks the centre cancelled and announces it; the allocation worker performs the re-allocation. */
export async function cancelCentre(deps: Deps, actorId: string, centreId: string, reason: string) {
  return deps.db.$transaction(async (tx) => {
    const centre = await tx.centre.findUnique({ where: { id: centreId }, include: { capacities: { include: { shift: true }, take: 1 } } });
    if (!centre) throw AppError.notFound('Centre not found');
    const examId = centre.capacities[0]?.shift.examId;
    if (!examId) throw AppError.validation('Centre has no shift capacity; nothing to cancel');
    if (centre.status === 'CANCELLED') return { examId, alreadyCancelled: true };
    await tx.centre.update({ where: { id: centreId }, data: { status: 'CANCELLED', cancelledAt: deps.clock.now() } });
    await enqueueEvent(tx, 'exam', 'centre.cancelled.v1', { examId, centreId, reason }, { producer: PRODUCER });
    await writeAudit(tx, 'exam', { actorId, action: 'centre.cancelled', entityType: 'Centre', entityId: centreId, metadata: { reason } });
    return { examId, alreadyCancelled: false };
  });
}

/** Reaction to centre.cancelled: only displaced candidates move (see reallocateAfterCancellation). Idempotent. */
export async function handleCentreCancelled(deps: Deps, examId: string, centreId: string) {
  const [candidates, slots, current] = await Promise.all([loadCandidates(deps.db, examId), loadSlots(deps.db, examId), loadCurrent(deps.db)]);
  const res = reallocateAfterCancellation(candidates, slots, current, [centreId]);
  const run = await deps.db.allocationRun.create({ data: { examId, status: 'RUNNING' } });
  const out = await deps.db.$transaction(async (tx) => {
    const applied = await applyAllocation(tx, run.id, examId, { allocations: res.allocations, unallocated: res.unallocated });
    await tx.allocationRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', allocated: res.allocations.length, unallocated: res.unallocated.length, fingerprint: fingerprintAllocation(res), finishedAt: new Date() } });
    await enqueueEvent(tx, 'exam', 'allocation.completed.v1', { examId, runId: run.id, allocated: res.allocations.length, unallocated: res.unallocated.length, fingerprint: fingerprintAllocation(res) }, { producer: PRODUCER });
    return applied;
  }, { timeout: 600_000, maxWait: 30_000 });
  return { moved: res.moved.length, kept: res.kept, changed: out.changed };
}

/** Server-side invariant check used by the scenario runner and /admin/invariants. Empty arrays = healthy. */
export async function checkExamInvariants(db: Db) {
  const overCapacity = await db.$queryRaw<Array<{ centreId: string; shiftId: string; seats: number; used: bigint }>>`
    SELECT cs."centreId", cs."shiftId", cs."generalSeats" + cs."accessibleSeats" AS seats, count(s.id) AS used
    FROM exam."CentreShiftCapacity" cs LEFT JOIN exam."SeatAllocation" s ON s."centreId" = cs."centreId" AND s."shiftId" = cs."shiftId" AND s.status = 'ACTIVE'
    GROUP BY cs."centreId", cs."shiftId", cs."generalSeats", cs."accessibleSeats" HAVING count(s.id) > cs."generalSeats" + cs."accessibleSeats"`;
  const multiSeat = await db.$queryRaw<Array<{ applicationId: string; n: bigint }>>`SELECT "applicationId", count(*) n FROM exam."SeatAllocation" WHERE status = 'ACTIVE' GROUP BY 1 HAVING count(*) > 1`;
  const sharedSeat = await db.$queryRaw<Array<{ centreId: string; seatNumber: number }>>`SELECT "centreId", "seatNumber" FROM exam."SeatAllocation" WHERE status = 'ACTIVE' GROUP BY "centreId", "shiftId", "seatNumber" HAVING count(*) > 1`;
  const accessibilityViolations = await db.$queryRaw<Array<{ applicationId: string }>>`
    SELECT s."applicationId" FROM exam."SeatAllocation" s JOIN exam."CandidateSnapshot" sn ON sn."applicationId" = s."applicationId"
    JOIN exam."CentreShiftCapacity" cs ON cs."centreId" = s."centreId" AND cs."shiftId" = s."shiftId"
    WHERE s.status = 'ACTIVE' AND (sn."needsScribe" OR sn."needsGroundFloor") AND s."seatNumber" > cs."accessibleSeats"`;
  const cancelledCentreSeats = await db.$queryRaw<Array<{ applicationId: string }>>`
    SELECT s."applicationId" FROM exam."SeatAllocation" s JOIN exam."Centre" c ON c.id = s."centreId" WHERE s.status = 'ACTIVE' AND c.status = 'CANCELLED'`;
  const multiCurrentCards = await db.$queryRaw<Array<{ admitCardId: string }>>`SELECT "admitCardId" FROM exam."AdmitCardVersion" WHERE status IN ('PENDING','GENERATING','READY') GROUP BY 1 HAVING count(*) > 1`;
  const cardsForCancelled = await db.$queryRaw<Array<{ applicationId: string }>>`
    SELECT c."applicationId" FROM exam."AdmitCardVersion" v JOIN exam."AdmitCard" c ON c.id = v."admitCardId"
    LEFT JOIN exam."SeatAllocation" s ON s."applicationId" = c."applicationId" AND s.status = 'ACTIVE' AND s.id::text = v."allocationId"
    WHERE v.status IN ('PENDING','GENERATING','READY') AND s.id IS NULL`;
  const v = { overCapacity, multiSeat, sharedSeat, accessibilityViolations, cancelledCentreSeats, multiCurrentCards, cardsNotMatchingActiveSeat: cardsForCancelled };
  const normalised = JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x)));
  return { ok: Object.values(normalised).every((a) => (a as unknown[]).length === 0), violations: normalised };
}

export { Prisma };
