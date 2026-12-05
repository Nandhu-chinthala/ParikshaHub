import Decimal from 'decimal.js';

/** Bump when the formula/rounding/zero-SD policy changes. */
export const NORMALISATION_FORMULA_VERSION = 'norm-v1';

export interface Stats {
  count: number;
  mean: Decimal;
  /** POPULATION standard deviation (divide by N): the whole shift is the population, not a sample. */
  stdDev: Decimal;
}

export function computeStats(values: Array<string | Decimal>): Stats {
  if (values.length === 0) throw new Error('Cannot compute statistics of an empty set');
  const xs = values.map((v) => new Decimal(v));
  const n = new Decimal(xs.length);
  const mean = xs.reduce((a, b) => a.plus(b), new Decimal(0)).div(n);
  const variance = xs.reduce((a, x) => a.plus(x.minus(mean).pow(2)), new Decimal(0)).div(n);
  return { count: xs.length, mean, stdDev: variance.sqrt() };
}

/**
 * normalised = (raw - shiftMean) / shiftSD * overallSD + overallMean, rounded HALF_UP to 2 d.p.
 *
 * ZERO / INVALID SD POLICY (documented decision): if the shift SD is 0 (everyone scored the same, or only
 * one candidate) the z-score is undefined. We define z = 0, i.e. normalised = overallMean, so the shift is
 * treated as exactly average rather than producing NaN/Infinity or a divide-by-zero. Same for overall SD = 0
 * (formula collapses to overallMean anyway). The policy used is recorded on ShiftStatistics.
 */
export function normalise(raw: string | Decimal, shift: Stats, overall: Stats): { value: string; zeroSdPolicyApplied: boolean } {
  if (shift.stdDev.isZero()) return { value: overall.mean.toFixed(2), zeroSdPolicyApplied: true };
  const z = new Decimal(raw).minus(shift.mean).div(shift.stdDev);
  return { value: z.times(overall.stdDev).plus(overall.mean).toFixed(2), zeroSdPolicyApplied: false };
}
