/**
 * All money is stored and computed as INTEGER PAISE (1 rupee = 100 paise).
 * Floating point can't represent 0.1 exactly, so rupee floats would eventually mis-add.
 */
export const EXAM_FEE_PAISE = 50_000; // ₹500
export const OBJECTION_FEE_PAISE = 10_000; // ₹100 per question
export const OBJECTION_REFUND_PAISE = OBJECTION_FEE_PAISE; // upheld objection -> exactly one ₹100 refund

export function assertPaise(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid paise amount: ${value}`);
  return value;
}

/** Display helper only - never feed the result back into arithmetic. */
export function formatRupees(paise: number): string {
  assertPaise(paise);
  const rupees = Math.floor(paise / 100);
  const rem = String(paise % 100).padStart(2, '0');
  return `₹${rupees.toLocaleString('en-IN')}.${rem}`;
}
