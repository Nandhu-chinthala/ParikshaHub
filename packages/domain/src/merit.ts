import Decimal from 'decimal.js';

export interface MeritInput {
  applicationId: string;
  normalisedMarks: string;
  wrongAnswers: number;
  /** ISO date YYYY-MM-DD; lexical order == chronological order. */
  dateOfBirth: string;
}
export interface MeritEntry extends MeritInput {
  rank: number;
}

/**
 * Order: 1) higher normalised marks, 2) fewer wrong answers, 3) earlier DOB (older candidate first),
 * 4) applicationId ascending - a purely technical final tie-break so ordering is a TOTAL order and
 * rebuilding the list from the same inputs always yields identical ranks.
 */
export function compareMerit(a: MeritInput, b: MeritInput): number {
  const byMarks = new Decimal(b.normalisedMarks).comparedTo(a.normalisedMarks);
  if (byMarks !== 0) return byMarks;
  if (a.wrongAnswers !== b.wrongAnswers) return a.wrongAnswers - b.wrongAnswers;
  if (a.dateOfBirth !== b.dateOfBirth) return a.dateOfBirth < b.dateOfBirth ? -1 : 1;
  return a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0;
}

export function buildMeritList(inputs: MeritInput[]): MeritEntry[] {
  return [...inputs].sort(compareMerit).map((e, i) => ({ ...e, rank: i + 1 }));
}
