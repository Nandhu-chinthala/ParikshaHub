import { canonicalJson, sha256Hex } from './hash';

/**
 * DETERMINISTIC SEAT ALLOCATION (pure function; the worker persists its output transactionally).
 *
 * Rules
 *  - Candidates are processed in rounds r = 1..3 (their 1st, 2nd, 3rd district preference).
 *    Within a round, order is submittedAt ascending, then candidateId ascending (total order, no randomness).
 *  - Each slot (centre x shift) has two seat pools:
 *      ACCESSIBLE seats (ground floor / scribe room) and GENERAL seats.
 *  - ACCESSIBILITY / FAIRNESS: candidates needing a scribe or ground-floor seat can ONLY use accessible seats.
 *    They are allocated FIRST (phase A) so general candidates cannot consume the scarce accessible seats.
 *    General candidates (phase B) use general seats first, then any accessible seats left over, so no seat is wasted.
 *    Cost: an accessible candidate may beat an earlier-submitted general candidate to an accessible seat. That is intentional.
 *  - Slots inside a district are tried in (centreId, shiftId) order, so the result is stable across runs.
 *  - A candidate with no feasible seat is returned in `unallocated` with a reason; nothing is silently dropped.
 *  - Seat numbers: accessible seats are 1..A, general seats A+1..A+G; lowest free number is always chosen.
 */
export interface AllocCandidate {
  id: string;
  submittedAt: string; // ISO
  preferences: [string, string, string]; // district ids, in order
  needsAccessibleSeat: boolean; // scribe OR ground-floor
}
export interface AllocSlot {
  centreId: string;
  shiftId: string;
  districtId: string;
  accessibleSeats: number;
  generalSeats: number;
  cancelled?: boolean;
}
export interface Allocation {
  candidateId: string;
  centreId: string;
  shiftId: string;
  seatNumber: number;
  preferenceRank: 1 | 2 | 3;
}
export type UnallocatedReason = 'NO_ACCESSIBLE_SEAT_IN_PREFERRED_DISTRICTS' | 'NO_CAPACITY_IN_PREFERRED_DISTRICTS';
export interface AllocationResult {
  allocations: Allocation[];
  unallocated: Array<{ candidateId: string; reason: UnallocatedReason }>;
}

interface SlotState {
  slot: AllocSlot;
  freeAccessible: number[];
  freeGeneral: number[];
  ia: number; // read index into freeAccessible
  ig: number;
}
interface DistrictState {
  slots: SlotState[];
  pa: number; // pointer: first slot that may still have accessible seats
  pany: number; // pointer: first slot that may still have any seat
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function allocateSeats(
  candidates: AllocCandidate[],
  slots: AllocSlot[],
  /** Seats already held (kept as-is) - used by reallocation to avoid moving unaffected candidates. */
  fixed: Allocation[] = [],
): AllocationResult {
  const occupied = new Map<string, Set<number>>();
  for (const f of fixed) {
    const k = `${f.centreId}|${f.shiftId}`;
    (occupied.get(k) ?? occupied.set(k, new Set()).get(k)!).add(f.seatNumber);
  }

  const districts = new Map<string, DistrictState>();
  const ordered = slots.filter((s) => !s.cancelled).sort((a, b) => cmpStr(a.centreId, b.centreId) || cmpStr(a.shiftId, b.shiftId));
  for (const slot of ordered) {
    const occ = occupied.get(`${slot.centreId}|${slot.shiftId}`);
    const freeAccessible: number[] = [];
    const freeGeneral: number[] = [];
    for (let n = 1; n <= slot.accessibleSeats; n++) if (!occ?.has(n)) freeAccessible.push(n);
    for (let n = slot.accessibleSeats + 1; n <= slot.accessibleSeats + slot.generalSeats; n++) if (!occ?.has(n)) freeGeneral.push(n);
    const d = districts.get(slot.districtId) ?? { slots: [], pa: 0, pany: 0 };
    d.slots.push({ slot, freeAccessible, freeGeneral, ia: 0, ig: 0 });
    districts.set(slot.districtId, d);
  }

  const hasAccessible = (s: SlotState) => s.ia < s.freeAccessible.length;
  const hasAny = (s: SlotState) => hasAccessible(s) || s.ig < s.freeGeneral.length;

  const takeAccessible = (district: string): { s: SlotState; seat: number } | null => {
    const d = districts.get(district);
    if (!d) return null;
    while (d.pa < d.slots.length && !hasAccessible(d.slots[d.pa]!)) d.pa++;
    const s = d.slots[d.pa];
    return s ? { s, seat: s.freeAccessible[s.ia++]! } : null;
  };
  const takeAny = (district: string): { s: SlotState; seat: number } | null => {
    const d = districts.get(district);
    if (!d) return null;
    while (d.pany < d.slots.length && !hasAny(d.slots[d.pany]!)) d.pany++;
    const s = d.slots[d.pany];
    if (!s) return null;
    // General candidates prefer general seats; spill into leftover accessible seats only when none remain.
    return { s, seat: s.ig < s.freeGeneral.length ? s.freeGeneral[s.ig++]! : s.freeAccessible[s.ia++]! };
  };

  const byPriority = (a: AllocCandidate, b: AllocCandidate) =>
    cmpStr(a.submittedAt, b.submittedAt) || cmpStr(a.id, b.id);

  const allocations: Allocation[] = [];
  const done = new Set<string>();

  const runPhase = (group: AllocCandidate[], take: (d: string) => { s: SlotState; seat: number } | null) => {
    const sorted = [...group].sort(byPriority);
    for (let r = 0; r < 3; r++) {
      for (const c of sorted) {
        if (done.has(c.id)) continue;
        const got = take(c.preferences[r]!);
        if (!got) continue;
        done.add(c.id);
        allocations.push({
          candidateId: c.id,
          centreId: got.s.slot.centreId,
          shiftId: got.s.slot.shiftId,
          seatNumber: got.seat,
          preferenceRank: (r + 1) as 1 | 2 | 3,
        });
      }
    }
  };

  runPhase(candidates.filter((c) => c.needsAccessibleSeat), takeAccessible); // phase A
  runPhase(candidates.filter((c) => !c.needsAccessibleSeat), takeAny); // phase B

  allocations.sort((a, b) => cmpStr(a.candidateId, b.candidateId));
  const unallocated = candidates
    .filter((c) => !done.has(c.id))
    .sort((a, b) => cmpStr(a.id, b.id))
    .map((c) => ({
      candidateId: c.id,
      reason: (c.needsAccessibleSeat ? 'NO_ACCESSIBLE_SEAT_IN_PREFERRED_DISTRICTS' : 'NO_CAPACITY_IN_PREFERRED_DISTRICTS') as UnallocatedReason,
    }));
  return { allocations, unallocated };
}

/**
 * Centre cancellation with MINIMAL DISRUPTION: everyone whose seat is NOT in a cancelled centre keeps
 * exactly the same seat; only displaced candidates are re-run through the algorithm (same priority rules,
 * starting again from their first preference) against the remaining free seats.
 */
export function reallocateAfterCancellation(
  candidates: AllocCandidate[],
  slots: AllocSlot[],
  current: Allocation[],
  cancelledCentreIds: string[],
): AllocationResult & { moved: string[]; kept: number } {
  const cancelled = new Set(cancelledCentreIds);
  const liveSlots = slots.map((s) => (cancelled.has(s.centreId) ? { ...s, cancelled: true } : s));
  const kept = current.filter((a) => !cancelled.has(a.centreId));
  const keptIds = new Set(kept.map((a) => a.candidateId));
  const displaced = candidates.filter((c) => !keptIds.has(c.id) && current.some((a) => a.candidateId === c.id));
  const res = allocateSeats(displaced, liveSlots, kept);
  const allocations = [...kept, ...res.allocations].sort((a, b) => cmpStr(a.candidateId, b.candidateId));
  return { allocations, unallocated: res.unallocated, moved: res.allocations.map((a) => a.candidateId).sort(), kept: kept.length };
}

/** Stable fingerprint of a result - identical input must always give an identical fingerprint. */
export const fingerprintAllocation = (r: AllocationResult): string => sha256Hex(canonicalJson(r));

/** Deterministic checker used by tests/scenarios: returns a list of violated invariants (empty = OK). */
export function checkAllocationInvariants(candidates: AllocCandidate[], slots: AllocSlot[], r: AllocationResult): string[] {
  const errors: string[] = [];
  const slotMap = new Map(slots.map((s) => [`${s.centreId}|${s.shiftId}`, s]));
  const seatsUsed = new Set<string>();
  const perCandidate = new Set<string>();
  const cand = new Map(candidates.map((c) => [c.id, c]));
  for (const a of r.allocations) {
    if (perCandidate.has(a.candidateId)) errors.push(`candidate ${a.candidateId} allocated twice`);
    perCandidate.add(a.candidateId);
    const slot = slotMap.get(`${a.centreId}|${a.shiftId}`);
    if (!slot || slot.cancelled) { errors.push(`allocation to missing/cancelled slot ${a.centreId}|${a.shiftId}`); continue; }
    if (a.seatNumber < 1 || a.seatNumber > slot.accessibleSeats + slot.generalSeats) errors.push(`seat ${a.seatNumber} outside capacity`);
    const key = `${a.centreId}|${a.shiftId}|${a.seatNumber}`;
    if (seatsUsed.has(key)) errors.push(`seat ${key} double-booked`);
    seatsUsed.add(key);
    const c = cand.get(a.candidateId);
    if (c?.needsAccessibleSeat && a.seatNumber > slot.accessibleSeats) errors.push(`accessibility violated for ${a.candidateId}`);
    if (c && !c.preferences.includes(slot.districtId)) errors.push(`candidate ${a.candidateId} placed outside preferences`);
  }
  return errors;
}
