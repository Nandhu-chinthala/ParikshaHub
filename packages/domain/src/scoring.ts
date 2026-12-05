import Decimal from 'decimal.js';

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

/** Bump when the scoring formula changes; stored on every Score so old scores stay explainable. */
export const SCORING_ALGORITHM_VERSION = 'score-v1';
export const QUESTIONS_PER_SHIFT = 150;
const CORRECT = new Decimal(1);
const WRONG = new Decimal('-0.25');

export interface KeyEntry {
  /** All accepted options (multiple correct answers => any one earns full credit). */
  accepted: string[];
  /** Dropped question: +1 for everyone, whatever they marked. */
  dropped: boolean;
}
export type AnswerKeyMap = Record<number, KeyEntry>;
/** question number -> chosen option, or null/absent for blank. */
export type Responses = Record<number, string | null | undefined>;

export interface ScoreBreakdown {
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  /** Exact decimal string, 2 d.p. Money-like exactness: -0.25 steps never accumulate float error. */
  rawMarks: string;
  /** Per-question outcome so a candidate can see why they got their mark. */
  perQuestion: Record<number, 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED'>;
}

export function scoreSheet(responses: Responses, key: AnswerKeyMap, questionCount = QUESTIONS_PER_SHIFT): ScoreBreakdown {
  let correct = 0, wrong = 0, blank = 0, dropped = 0;
  const perQuestion: ScoreBreakdown['perQuestion'] = {};
  for (let q = 1; q <= questionCount; q++) {
    const entry = key[q];
    if (!entry) throw new Error(`Answer key is missing question ${q}`);
    if (entry.dropped) {
      dropped++;
      perQuestion[q] = 'DROPPED';
      continue;
    }
    const given = responses[q];
    if (given === null || given === undefined || given === '') {
      blank++;
      perQuestion[q] = 'BLANK';
    } else if (entry.accepted.includes(given)) {
      correct++;
      perQuestion[q] = 'CORRECT';
    } else {
      wrong++;
      perQuestion[q] = 'WRONG';
    }
  }
  const raw = CORRECT.times(correct + dropped).plus(WRONG.times(wrong));
  return { correct, wrong, blank, dropped, rawMarks: raw.toFixed(2), perQuestion };
}
