/**
 * Payment state machine. Pure function so every callback/timeout ordering can be tested exhaustively.
 *
 * States
 *  INITIATED  - row created, gateway not yet contacted
 *  PENDING    - gateway call timed out / outcome UNKNOWN. A timeout is NOT a failure: money may have moved.
 *  SUCCEEDED  - gateway confirmed capture
 *  FAILED     - gateway definitively declined
 *  WAIVED     - fee waiver, no gateway involved
 *
 * Gateway events are at-least-once and unordered, so transitions must be idempotent and order tolerant.
 */
export const PAYMENT_STATES = ['INITIATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'WAIVED'] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];
export type GatewayOutcome = 'SUCCEEDED' | 'FAILED';

export type Decision =
  | { kind: 'APPLY'; next: PaymentState }
  /** Same outcome already recorded: acknowledge with 200, change nothing. */
  | { kind: 'DUPLICATE' }
  /**
   * Contradicts what we recorded (SUCCEEDED vs FAILED). Never silently flip a terminal state:
   * record the event, flag for reconciliation which asks the gateway for the authoritative status.
   */
  | { kind: 'CONFLICT'; keep: PaymentState };

export function decideGatewayEvent(current: PaymentState, outcome: GatewayOutcome): Decision {
  switch (current) {
    case 'INITIATED':
    case 'PENDING':
      return { kind: 'APPLY', next: outcome };
    case 'SUCCEEDED':
      return outcome === 'SUCCEEDED' ? { kind: 'DUPLICATE' } : { kind: 'CONFLICT', keep: 'SUCCEEDED' };
    case 'FAILED':
      // A "late success" after a recorded failure means money moved: surface it, don't ignore it.
      return outcome === 'FAILED' ? { kind: 'DUPLICATE' } : { kind: 'CONFLICT', keep: 'FAILED' };
    case 'WAIVED':
      return { kind: 'CONFLICT', keep: 'WAIVED' };
  }
}

/** A candidate may start a NEW exam-fee payment only if no earlier attempt could still end up charged. */
export function canStartNewPayment(existing: PaymentState[]): { allowed: boolean; reason?: string } {
  if (existing.includes('SUCCEEDED') || existing.includes('WAIVED')) return { allowed: false, reason: 'ALREADY_PAID' };
  if (existing.includes('PENDING') || existing.includes('INITIATED')) return { allowed: false, reason: 'PAYMENT_IN_PROGRESS' };
  return { allowed: true };
}
