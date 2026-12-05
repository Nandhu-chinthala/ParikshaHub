import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  allocateSeats, reallocateAfterCancellation, checkAllocationInvariants, fingerprintAllocation,
  scoreSheet, computeStats, normalise, buildMeritList, decideGatewayEvent, canStartNewPayment,
  isPublished, FakeClock, formatRupees, deterministicSheetId,
  type AllocCandidate, type AllocSlot, type AnswerKeyMap, type PaymentState,
} from '../src';

// ---------- scoring ----------
const fullKey = (override: AnswerKeyMap = {}): AnswerKeyMap => {
  const k: AnswerKeyMap = {};
  for (let q = 1; q <= 150; q++) k[q] = { accepted: ['A'], dropped: false };
  return { ...k, ...override };
};

describe('scoring', () => {
  it('+1 correct, -0.25 wrong, 0 blank (exact decimals)', () => {
    const r = scoreSheet({ 1: 'A', 2: 'B', 3: null }, fullKey());
    expect(r).toMatchObject({ correct: 1, wrong: 1, blank: 148, rawMarks: '0.75' });
  });
  it('dropped question gives +1 to everyone including blanks and wrong answers', () => {
    const key = fullKey({ 5: { accepted: ['A'], dropped: true } });
    expect(scoreSheet({ 5: 'D' }, key).rawMarks).toBe('1.00');
    expect(scoreSheet({}, key).dropped).toBe(1);
  });
  it('multiple accepted answers all earn full credit', () => {
    const key = fullKey({ 1: { accepted: ['A', 'C'], dropped: false } });
    expect(scoreSheet({ 1: 'C' }, key).correct).toBe(1);
  });
  it('is exact: 0.25 steps never drift (float would give 0.7999...)', () => {
    const answers: Record<number, string> = {};
    for (let q = 1; q <= 3; q++) answers[q] = 'B'; // 3 wrong => -0.75
    answers[4] = 'A'; answers[5] = 'A';
    expect(scoreSheet(answers, fullKey()).rawMarks).toBe('1.25');
  });
  it('rejects an incomplete key instead of mis-scoring', () => {
    expect(() => scoreSheet({}, { 1: { accepted: ['A'], dropped: false } })).toThrow(/missing question 2/);
  });
  it('is deterministic (idempotent) for the same inputs', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom('A', 'B', 'C', 'D', null), { minLength: 150, maxLength: 150 }), (opts) => {
      const resp: Record<number, string | null> = {};
      opts.forEach((o, i) => (resp[i + 1] = o));
      expect(scoreSheet(resp, fullKey())).toEqual(scoreSheet(resp, fullKey()));
    }));
  });
  it('invariant: correct+wrong+blank+dropped = 150 and marks = c + d - w/4', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('A', 'B', null), { minLength: 150, maxLength: 150 }),
      fc.array(fc.integer({ min: 1, max: 150 }), { maxLength: 5 }),
      (opts, dropped) => {
        const key = fullKey();
        for (const q of dropped) key[q] = { accepted: ['A'], dropped: true };
        const resp: Record<number, string | null> = {};
        opts.forEach((o, i) => (resp[i + 1] = o));
        const r = scoreSheet(resp, key);
        expect(r.correct + r.wrong + r.blank + r.dropped).toBe(150);
        expect(Number(r.rawMarks)).toBeCloseTo(r.correct + r.dropped - r.wrong / 4, 10);
      }));
  });
});

// ---------- normalisation ----------
describe('normalisation', () => {
  it('applies the formula and rounds to 2 d.p.', () => {
    const shift = computeStats(['10', '20', '30']); // mean 20, sd 8.1649...
    const overall = computeStats(['10', '20', '30', '40', '50', '60']); // mean 35, sd 17.07...
    const n = normalise('30', shift, overall);
    expect(n.value).toMatch(/^\d+\.\d{2}$/);
    expect(n.zeroSdPolicyApplied).toBe(false);
    // z = 10/8.1649658 = 1.2247449; * 17.0782513 + 35 = 55.92
    expect(n.value).toBe('55.92');
  });
  it('zero shift SD => overall mean (documented policy), never NaN', () => {
    const n = normalise('42', computeStats(['42', '42']), computeStats(['10', '20', '42']));
    expect(n).toEqual({ value: '24.00', zeroSdPolicyApplied: true });
  });
  it('normalised mean of the whole population equals the overall mean (property)', () => {
    fc.assert(fc.property(
      fc.array(fc.array(fc.integer({ min: -30, max: 150 }), { minLength: 2, maxLength: 20 }), { minLength: 2, maxLength: 4 }),
      (shifts) => {
        const all = shifts.flat().map(String);
        const overall = computeStats(all);
        const sum = shifts.reduce((acc, s) => {
          const st = computeStats(s.map(String));
          return acc + s.reduce((a, v) => a + Number(normalise(String(v), st, overall).value), 0);
        }, 0);
        // each value is rounded to 2 d.p. so allow 0.005 per candidate
        expect(Math.abs(sum / all.length - Number(overall.mean))).toBeLessThan(0.006);
      }));
  });
});

// ---------- merit ----------
describe('merit list', () => {
  const base = { applicationId: 'x', normalisedMarks: '50.00', wrongAnswers: 5, dateOfBirth: '2000-01-01' };
  it('orders by marks desc, wrong asc, DOB asc, then id', () => {
    const list = buildMeritList([
      { ...base, applicationId: 'e', normalisedMarks: '49.99' },
      { ...base, applicationId: 'd', dateOfBirth: '2001-01-01' },
      { ...base, applicationId: 'c', dateOfBirth: '1999-01-01' },
      { ...base, applicationId: 'b', wrongAnswers: 2 },
      { ...base, applicationId: 'a', normalisedMarks: '60.00' },
    ]);
    expect(list.map((e) => e.applicationId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(list.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5]);
  });
  it('is independent of input order (property)', () => {
    const entry = fc.record({
      applicationId: fc.uuid(),
      normalisedMarks: fc.integer({ min: 0, max: 20 }).map((n) => n.toFixed(2)),
      wrongAnswers: fc.integer({ min: 0, max: 3 }),
      dateOfBirth: fc.constantFrom('1999-01-01', '2000-01-01', '2001-01-01'),
    });
    fc.assert(fc.property(fc.array(entry, { maxLength: 40 }), (xs) => {
      const a = buildMeritList(xs);
      const b = buildMeritList([...xs].reverse());
      expect(a).toEqual(b);
    }));
  });
});

// ---------- payment state machine ----------
describe('payment state machine', () => {
  it('duplicate success callbacks are no-ops after the first', () => {
    let state: PaymentState = 'PENDING'; // gateway timed out first
    const applied: number[] = [];
    for (let i = 0; i < 5; i++) {
      const d = decideGatewayEvent(state, 'SUCCEEDED');
      if (d.kind === 'APPLY') { state = d.next; applied.push(i); } else expect(d.kind).toBe('DUPLICATE');
    }
    expect(state).toBe('SUCCEEDED');
    expect(applied).toEqual([0]);
  });
  it('conflicting outcome never flips a terminal state', () => {
    expect(decideGatewayEvent('SUCCEEDED', 'FAILED')).toEqual({ kind: 'CONFLICT', keep: 'SUCCEEDED' });
    expect(decideGatewayEvent('FAILED', 'SUCCEEDED')).toEqual({ kind: 'CONFLICT', keep: 'FAILED' });
  });
  it('a timeout (PENDING) blocks a second attempt - cannot double charge', () => {
    expect(canStartNewPayment(['PENDING'])).toEqual({ allowed: false, reason: 'PAYMENT_IN_PROGRESS' });
    expect(canStartNewPayment(['SUCCEEDED'])).toEqual({ allowed: false, reason: 'ALREADY_PAID' });
    expect(canStartNewPayment(['FAILED']).allowed).toBe(true);
  });
  it('any event order ends with at most one SUCCEEDED outcome applied (property)', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom('SUCCEEDED' as const, 'FAILED' as const), { maxLength: 12 }), (events) => {
      let s: PaymentState = 'PENDING';
      let applies = 0;
      for (const e of events) { const d = decideGatewayEvent(s, e); if (d.kind === 'APPLY') { s = d.next; applies++; } }
      expect(applies).toBeLessThanOrEqual(1);
      if (events.length) expect(s).toBe(events[0]);
    }));
  });
});

// ---------- allocation ----------
const mkSlots = (districts: number, centresPer: number, shifts: number, acc: number, gen: number): AllocSlot[] => {
  const out: AllocSlot[] = [];
  for (let d = 0; d < districts; d++) for (let c = 0; c < centresPer; c++) for (let s = 0; s < shifts; s++)
    out.push({ districtId: `D${d}`, centreId: `D${d}-C${c}`, shiftId: `S${s}`, accessibleSeats: acc, generalSeats: gen });
  return out;
};
const mkCandidates = (n: number, districts: number, accEvery = 20): AllocCandidate[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `cand-${String(i).padStart(6, '0')}`,
    submittedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 3))).toISOString(), // ties on purpose
    preferences: [`D${i % districts}`, `D${(i * 7 + 1) % districts}`, `D${(i * 13 + 2) % districts}`] as [string, string, string],
    needsAccessibleSeat: i % accEvery === 0,
  }));

describe('allocation', () => {
  const slots = mkSlots(5, 3, 2, 3, 20);
  it('respects capacity, one seat per candidate, accessibility, preferences', () => {
    const cands = mkCandidates(1500, 5);
    const r = allocateSeats(cands, slots);
    expect(checkAllocationInvariants(cands, slots, r)).toEqual([]);
    expect(r.allocations.length + r.unallocated.length).toBe(1500);
  });
  it('identical input gives identical output regardless of input order', () => {
    const cands = mkCandidates(800, 5);
    const a = allocateSeats(cands, slots);
    const b = allocateSeats([...cands].reverse(), [...slots].reverse());
    expect(fingerprintAllocation(a)).toBe(fingerprintAllocation(b));
  });
  it('earlier submission wins within the same preference', () => {
    const s: AllocSlot[] = [{ districtId: 'D', centreId: 'C', shiftId: 'S', accessibleSeats: 0, generalSeats: 1 }];
    const mk = (id: string, t: string): AllocCandidate => ({ id, submittedAt: t, preferences: ['D', 'D', 'D'], needsAccessibleSeat: false });
    const r = allocateSeats([mk('late', '2026-01-02T00:00:00Z'), mk('early', '2026-01-01T00:00:00Z')], s);
    expect(r.allocations.map((a) => a.candidateId)).toEqual(['early']);
    expect(r.unallocated).toEqual([{ candidateId: 'late', reason: 'NO_CAPACITY_IN_PREFERRED_DISTRICTS' }]);
  });
  it('1st preference of a later candidate beats 2nd preference of an earlier one (round order)', () => {
    const s: AllocSlot[] = [
      { districtId: 'A', centreId: 'CA', shiftId: 'S', accessibleSeats: 0, generalSeats: 1 },
      { districtId: 'B', centreId: 'CB', shiftId: 'S', accessibleSeats: 0, generalSeats: 5 },
    ];
    const early: AllocCandidate = { id: 'early', submittedAt: '2026-01-01T00:00:00Z', preferences: ['B', 'A', 'A'], needsAccessibleSeat: false };
    const late: AllocCandidate = { id: 'late', submittedAt: '2026-01-05T00:00:00Z', preferences: ['A', 'B', 'B'], needsAccessibleSeat: false };
    const r = allocateSeats([early, late], s);
    expect(r.allocations.find((a) => a.candidateId === 'late')?.centreId).toBe('CA');
  });
  it('accessible candidates only get accessible seats; general ones cannot starve them', () => {
    const s: AllocSlot[] = [{ districtId: 'D', centreId: 'C', shiftId: 'S', accessibleSeats: 1, generalSeats: 1 }];
    const gen: AllocCandidate = { id: 'g', submittedAt: '2026-01-01T00:00:00Z', preferences: ['D', 'D', 'D'], needsAccessibleSeat: false };
    const acc: AllocCandidate = { id: 'a', submittedAt: '2026-02-01T00:00:00Z', preferences: ['D', 'D', 'D'], needsAccessibleSeat: true };
    const r = allocateSeats([gen, acc], s);
    expect(r.allocations.find((x) => x.candidateId === 'a')?.seatNumber).toBe(1);
    expect(r.allocations.find((x) => x.candidateId === 'g')?.seatNumber).toBe(2);
  });
  it('reports no feasible accessible seat explicitly', () => {
    const s: AllocSlot[] = [{ districtId: 'D', centreId: 'C', shiftId: 'S', accessibleSeats: 0, generalSeats: 5 }];
    const acc: AllocCandidate = { id: 'a', submittedAt: '2026-01-01T00:00:00Z', preferences: ['D', 'D', 'D'], needsAccessibleSeat: true };
    expect(allocateSeats([acc], s).unallocated).toEqual([{ candidateId: 'a', reason: 'NO_ACCESSIBLE_SEAT_IN_PREFERRED_DISTRICTS' }]);
  });
  it('property: invariants hold for random inputs and results are order independent', () => {
    const cand = fc.record({
      id: fc.uuid(),
      submittedAt: fc.integer({ min: 0, max: 50 }).map((s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()),
      preferences: fc.tuple(fc.constantFrom('D0', 'D1', 'D2'), fc.constantFrom('D0', 'D1', 'D2'), fc.constantFrom('D0', 'D1', 'D2')),
      needsAccessibleSeat: fc.boolean(),
    });
    const slot = fc.record({ accessibleSeats: fc.integer({ min: 0, max: 4 }), generalSeats: fc.integer({ min: 0, max: 6 }) });
    fc.assert(fc.property(fc.uniqueArray(cand, { selector: (c) => c.id, maxLength: 80 }), fc.array(slot, { minLength: 3, maxLength: 6 }), (cands, caps) => {
      const slotsP: AllocSlot[] = caps.map((c, i) => ({ ...c, districtId: `D${i % 3}`, centreId: `C${i}`, shiftId: 'S0' }));
      const r = allocateSeats(cands, slotsP);
      expect(checkAllocationInvariants(cands, slotsP, r)).toEqual([]);
      expect(fingerprintAllocation(allocateSeats([...cands].reverse(), slotsP))).toBe(fingerprintAllocation(r));
    }), { numRuns: 200 });
  });
  it('handles 100,000 candidates quickly and within capacity', () => {
    const big = mkSlots(20, 10, 3, 30, 200); // 20*10*3 slots, 230 seats each = 138,000
    const cands = mkCandidates(100_000, 20, 50);
    const t = Date.now();
    const r = allocateSeats(cands, big);
    expect(checkAllocationInvariants(cands, big, r)).toEqual([]);
    expect(Date.now() - t).toBeLessThan(10_000);
  });
});

describe('reallocation after centre cancellation', () => {
  it('moves only displaced candidates; everyone else keeps the identical seat', () => {
    const slots = mkSlots(3, 3, 1, 2, 30);
    const cands = mkCandidates(600, 3, 25);
    const before = allocateSeats(cands, slots);
    const cancel = 'D0-C0';
    const affected = before.allocations.filter((a) => a.centreId === cancel).map((a) => a.candidateId);
    expect(affected.length).toBeGreaterThan(0);
    const after = reallocateAfterCancellation(cands, slots, before.allocations, [cancel]);
    const live = slots.map((s) => (s.centreId === cancel ? { ...s, cancelled: true } : s));
    expect(checkAllocationInvariants(cands, live, { allocations: after.allocations, unallocated: after.unallocated })).toEqual([]);
    expect(after.moved.every((id) => affected.includes(id))).toBe(true);
    const beforeMap = new Map(before.allocations.map((a) => [a.candidateId, a]));
    for (const a of after.allocations) if (!affected.includes(a.candidateId)) expect(a).toEqual(beforeMap.get(a.candidateId));
  });
});

describe('misc', () => {
  it('publication gate requires active revision AND scheduled time (injectable clock)', () => {
    const clock = new FakeClock(new Date('2026-06-01T09:59:59Z'));
    const input = { scheduledFor: new Date('2026-06-01T10:00:00Z'), activeRevisionId: 'r1', revisionId: 'r1' };
    expect(isPublished(input, clock.now())).toBe(false);
    clock.advanceMs(1000);
    expect(isPublished(input, clock.now())).toBe(true);
    expect(isPublished({ ...input, revisionId: 'r0' }, clock.now())).toBe(false);
  });
  it('formats rupees from integer paise', () => {
    expect(formatRupees(50000)).toBe('₹500.00');
    expect(() => formatRupees(1.5)).toThrow();
  });
  it('deterministic sheet ids', () => {
    expect(deterministicSheetId('C1', 'S1', '1001')).toBe(deterministicSheetId('C1', 'S1', '1001'));
    expect(deterministicSheetId('C1', 'S1', '1001')).not.toBe(deterministicSheetId('C1', 'S1', '1002'));
  });
});
