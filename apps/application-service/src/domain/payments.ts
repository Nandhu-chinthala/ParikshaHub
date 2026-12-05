import { randomUUID } from 'node:crypto';
import { Prisma, enqueueEvent, writeAudit, type Db, type Tx } from '@parikshahub/database';
import { EXAM_FEE_PAISE, OBJECTION_FEE_PAISE, canStartNewPayment, decideGatewayEvent, type PaymentState } from '@parikshahub/domain';
import { AppError } from '@parikshahub/shared';
import type { AuthUser } from '@parikshahub/platform';
import type { Deps } from '../container';
import { GatewayTimeoutError } from '../gateway';

const PRODUCER = 'application-service';
const LIVE: PaymentState[] = ['INITIATED', 'PENDING', 'SUCCEEDED', 'WAIVED'];

export interface PaymentView {
  id: string;
  kind: 'EXAM_FEE' | 'OBJECTION_FEE';
  status: PaymentState;
  amountPaise: number;
  needsReconciliation: boolean;
  checkoutUrl?: string;
}
const view = (p: { id: string; kind: string; status: string; amountPaise: number; needsReconciliation: boolean }, checkoutUrl?: string): PaymentView => ({
  id: p.id, kind: p.kind as PaymentView['kind'], status: p.status as PaymentState, amountPaise: p.amountPaise, needsReconciliation: p.needsReconciliation, checkoutUrl,
});

const isUniqueViolation = (e: unknown): boolean => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/**
 * INITIATE PAYMENT (idempotent, double-charge safe).
 *  1. Same Idempotency-Key => same payment returned, gateway NOT called again.
 *  2. Existing attempts decide whether a new one may start (a PENDING/timed-out attempt blocks a new one).
 *  3. The partial unique index "Payment_one_live_exam_fee" is the final guard if two requests race.
 *  4. The gateway is called OUTSIDE the DB transaction. Timeout/5xx/network error => PENDING ("unknown"), never FAILED.
 */
export async function initiatePayment(
  deps: Deps,
  user: AuthUser,
  input: { kind: 'EXAM_FEE' | 'OBJECTION_FEE'; applicationId: string; objectionId?: string; idempotencyKey: string },
): Promise<{ httpStatus: number; payment: PaymentView }> {
  const { db, gateway, config } = deps;
  const app = await db.application.findUnique({ where: { id: input.applicationId } });
  if (!app || app.candidateId !== user.candidateId) throw AppError.notFound('Application not found'); // isolation: never reveal others' ids

  const prior = await db.payment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (prior) {
    if (prior.applicationId !== app.id || prior.kind !== input.kind) throw AppError.conflict('Idempotency-Key was already used for a different request');
    return { httpStatus: prior.status === 'PENDING' ? 202 : 200, payment: view(prior) };
  }

  let amountPaise = EXAM_FEE_PAISE;
  if (input.kind === 'OBJECTION_FEE') {
    amountPaise = OBJECTION_FEE_PAISE;
    if (!input.objectionId) throw AppError.validation('objectionId is required for objection fees');
    const ref = await db.objectionRef.findUnique({ where: { objectionId: input.objectionId } });
    if (!ref || ref.applicationId !== app.id) throw AppError.notFound('Objection not found');
  } else {
    const existing = await db.payment.findMany({ where: { applicationId: app.id, kind: 'EXAM_FEE' } });
    const verdict = canStartNewPayment(existing.map((p) => p.status as PaymentState));
    if (!verdict.allowed) {
      // Same Idempotency-Key as a payment that was created a moment ago by a concurrent identical request => this is a REPLAY,
      // not a second attempt: answer with that payment (idempotency), do not report a conflict.
      const replay = existing.find((p) => p.idempotencyKey === input.idempotencyKey);
      if (replay) return { httpStatus: replay.status === 'PENDING' ? 202 : 200, payment: view(replay) };
      const live = existing.find((p) => LIVE.includes(p.status as PaymentState));
      throw AppError.conflict(verdict.reason ?? 'PAYMENT_NOT_ALLOWED', live ? { paymentId: live.id, status: live.status } : undefined);
    }
  }

  let payment;
  try {
    payment = await db.$transaction(async (tx) => {
      const id = randomUUID();
      const p = await tx.payment.create({
        data: { id, applicationId: app.id, kind: input.kind, objectionId: input.objectionId ?? null, amountPaise, status: 'INITIATED', idempotencyKey: input.idempotencyKey, gatewayOrderId: `ord_${id}` },
      });
      if (input.kind === 'EXAM_FEE') {
        await tx.application.update({ where: { id: app.id }, data: { status: 'PAYMENT_PENDING', version: { increment: 1 } } });
        await tx.applicationStatusHistory.create({ data: { applicationId: app.id, status: 'PAYMENT_PENDING', note: `payment ${id} initiated` } });
      }
      return p;
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      // We lost a race. If the winner used the SAME Idempotency-Key this is a plain replay: return that payment (idempotency),
      // not an error. Otherwise another live attempt exists: the DB guard (partial unique index) refused a second charge.
      const winner = await db.payment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (winner && winner.applicationId === app.id && winner.kind === input.kind) return { httpStatus: winner.status === 'PENDING' ? 202 : 200, payment: view(winner) };
      throw AppError.conflict('A payment for this item is already in progress or completed');
    }
    throw e;
  }

  try {
    const order = await gateway.createOrder({ orderId: payment.gatewayOrderId!, amountPaise, callbackUrl: config.PAYMENT_CALLBACK_URL });
    return { httpStatus: 201, payment: view(payment, order.checkoutUrl) };
  } catch (err) {
    // Unknown outcome. Possibly the gateway DID create the order / take money. Keep the attempt alive as PENDING.
    deps.logger.warn({ err, paymentId: payment.id }, 'gateway call did not complete; marking PENDING (unknown outcome)');
    const timeout = err instanceof GatewayTimeoutError || !(err instanceof Error && /rejected order/.test(err.message));
    if (!timeout) {
      await markDefinitelyFailed(db, payment.id, 'gateway rejected order');
      throw AppError.validation('Payment gateway rejected the order');
    }
    const updated = await db.$transaction(async (tx) => {
      // The gateway's callback can overtake this timeout handler (found by scenario 1: success arrived 2 s before we gave up
      // waiting). So move INITIATED -> PENDING ONLY if the payment is still INITIATED (compare-and-set under a row lock);
      // never regress a payment that has already been settled by a callback.
      await tx.$queryRaw`SELECT id FROM app."Payment" WHERE id = ${payment.id} FOR UPDATE`;
      await tx.paymentTransaction.create({ data: { paymentId: payment.id, gatewayEventId: `timeout:${payment.id}:${randomUUID()}`, source: 'TIMEOUT', outcome: 'UNKNOWN', decision: 'APPLIED', rawPayload: { error: (err as Error).message } } });
      await tx.payment.updateMany({ where: { id: payment.id, status: 'INITIATED' }, data: { status: 'PENDING', version: { increment: 1 } } });
      return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
    });
    return { httpStatus: updated.status === 'PENDING' ? 202 : 200, payment: view(updated) };
  }
}

async function markDefinitelyFailed(db: Db, paymentId: string, note: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const p = await tx.payment.update({ where: { id: paymentId }, data: { status: 'FAILED', settledAt: new Date(), version: { increment: 1 } } });
    if (p.kind === 'EXAM_FEE') {
      await tx.application.update({ where: { id: p.applicationId }, data: { status: 'SUBMITTED', version: { increment: 1 } } });
      await tx.applicationStatusHistory.create({ data: { applicationId: p.applicationId, status: 'SUBMITTED', note } });
    }
  });
}

export interface GatewayEventInput {
  gatewayEventId: string;
  orderId: string;
  outcome: 'SUCCEEDED' | 'FAILED';
  txnId?: string;
  amountPaise?: number;
  source: 'CALLBACK' | 'STATUS_POLL';
  raw: unknown;
}
export type GatewayEventResult = { result: 'applied' | 'duplicate' | 'conflict'; paymentId: string; status: PaymentState };

/**
 * APPLY A GATEWAY EVENT (callback or status poll). Safe against duplicates, delays and reordering:
 *  - the payment row is locked (FOR UPDATE) so concurrent callbacks serialise;
 *  - the gateway's event id is UNIQUE in PaymentTransaction => a repeated callback inserts nothing => 'duplicate';
 *  - decideGatewayEvent (pure, tested) refuses to flip a terminal state => 'conflict', flagged for reconciliation;
 *  - state change, application status, audit trail and the outbox event commit in ONE transaction.
 */
export async function applyGatewayEvent(deps: Deps, ev: GatewayEventInput): Promise<GatewayEventResult> {
  return deps.db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM app."Payment" WHERE "gatewayOrderId" = ${ev.orderId} FOR UPDATE`;
    if (!locked[0]) throw AppError.notFound('Unknown order');
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: locked[0].id } });
    const current = payment.status as PaymentState;

    const amountMismatch = ev.amountPaise !== undefined && ev.amountPaise !== payment.amountPaise;
    const decision = amountMismatch ? ({ kind: 'CONFLICT', keep: current } as const) : decideGatewayEvent(current, ev.outcome);

    const inserted = await tx.$executeRaw`
      INSERT INTO app."PaymentTransaction" (id, "paymentId", "gatewayEventId", source, outcome, decision, "rawPayload", "receivedAt")
      VALUES (${randomUUID()}, ${payment.id}, ${ev.gatewayEventId}, ${ev.source}, ${ev.outcome},
              ${decision.kind === 'APPLY' ? 'APPLIED' : decision.kind}, ${JSON.stringify(ev.raw ?? {})}::jsonb, now())
      ON CONFLICT ("gatewayEventId") DO NOTHING`;
    if (inserted === 0) return { result: 'duplicate' as const, paymentId: payment.id, status: current }; // exact same event seen before

    if (decision.kind === 'DUPLICATE') return { result: 'duplicate' as const, paymentId: payment.id, status: current };
    if (decision.kind === 'CONFLICT') {
      await tx.payment.update({ where: { id: payment.id }, data: { needsReconciliation: true } });
      deps.logger.warn({ paymentId: payment.id, current, incoming: ev.outcome, amountMismatch }, 'conflicting gateway event; flagged for reconciliation');
      return { result: 'conflict' as const, paymentId: payment.id, status: current };
    }

    await tx.payment.update({
      where: { id: payment.id },
      data: { status: decision.next, gatewayTxnId: ev.outcome === 'SUCCEEDED' ? ev.txnId ?? null : null, settledAt: deps.clock.now(), version: { increment: 1 } },
    });
    await onSettled(tx, deps, payment, decision.next);
    deps.metrics.inc(`payments_${decision.next.toLowerCase()}_total`);
    return { result: 'applied' as const, paymentId: payment.id, status: decision.next };
  });
}

async function onSettled(tx: Tx, deps: Deps, payment: { id: string; applicationId: string; kind: string; objectionId: string | null; amountPaise: number }, next: PaymentState): Promise<void> {
  const ctx = { producer: PRODUCER };
  if (payment.kind === 'EXAM_FEE') {
    const status = next === 'SUCCEEDED' ? 'PAID' : 'SUBMITTED';
    await tx.application.update({ where: { id: payment.applicationId }, data: { status, version: { increment: 1 } } });
    await tx.applicationStatusHistory.create({ data: { applicationId: payment.applicationId, status, note: `payment ${payment.id} ${next}` } });
    if (next === 'SUCCEEDED') {
      await enqueueEvent(tx, 'app', 'payment.succeeded.v1', { applicationId: payment.applicationId, paymentId: payment.id, amountPaise: payment.amountPaise, waived: false }, ctx);
    }
  } else if (next === 'SUCCEEDED' && payment.objectionId) {
    await enqueueEvent(tx, 'app', 'objection.paid.v1', { objectionId: payment.objectionId, applicationId: payment.applicationId, paymentId: payment.id }, ctx);
  }
  await writeAudit(tx, 'app', { action: `payment.${next.toLowerCase()}`, entityType: 'Payment', entityId: payment.id, metadata: { kind: payment.kind } });
}

/**
 * RECONCILIATION for one payment: ask the gateway for the authoritative status.
 *  - PENDING/INITIATED + gateway SUCCEEDED/FAILED  -> apply normally.
 *  - gateway NOT_FOUND for an old attempt           -> the order never existed => definitively FAILED.
 *  - we say FAILED but gateway says SUCCEEDED       -> money moved. If no other live success exists, correct to
 *    SUCCEEDED; otherwise it is a DUPLICATE CHARGE => create a full refund (exactly once, unique on paymentId).
 */
export async function reconcilePayment(deps: Deps, paymentId: string): Promise<string> {
  const p = await deps.db.payment.findUnique({ where: { id: paymentId } });
  if (!p || !p.gatewayOrderId) return 'skipped';
  const truth = await deps.gateway.getStatus(p.gatewayOrderId);
  const status = p.status as PaymentState;

  if (truth.status === 'PENDING') return 'still-pending';
  if (truth.status === 'NOT_FOUND') {
    if (status === 'INITIATED' || status === 'PENDING') {
      await applyGatewayEvent(deps, { gatewayEventId: `poll:${p.id}:NOT_FOUND`, orderId: p.gatewayOrderId, outcome: 'FAILED', source: 'STATUS_POLL', raw: truth });
      return 'failed-not-found';
    }
    return 'skipped';
  }
  if (status === 'FAILED' && truth.status === 'SUCCEEDED') return correctLateSuccess(deps, p.id, truth.txnId ?? null);

  const r = await applyGatewayEvent(deps, { gatewayEventId: `poll:${p.id}:${truth.status}`, orderId: p.gatewayOrderId, outcome: truth.status, txnId: truth.txnId, amountPaise: truth.amountPaise, source: 'STATUS_POLL', raw: truth });
  if (r.result !== 'conflict') await deps.db.payment.update({ where: { id: p.id }, data: { needsReconciliation: false } });
  return r.result;
}

async function correctLateSuccess(deps: Deps, paymentId: string, txnId: string | null): Promise<string> {
  return deps.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM app."Payment" WHERE id = ${paymentId} FOR UPDATE`;
    const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (p.status !== 'FAILED') return 'skipped';
    const other = await tx.payment.findFirst({ where: { applicationId: p.applicationId, kind: p.kind, id: { not: p.id }, status: { in: ['SUCCEEDED', 'WAIVED', 'INITIATED', 'PENDING'] } } });
    if (p.kind === 'EXAM_FEE' && other) {
      // Charged for a payment we had written off while another live attempt exists => DUPLICATE CHARGE. Refund this one in full.
      await tx.$executeRaw`UPDATE app."Payment" SET "gatewayTxnId" = ${txnId}, "needsReconciliation" = false WHERE id = ${paymentId}`;
      await tx.$executeRaw`INSERT INTO app."Refund" (id, "paymentId", "objectionId", reason, "amountPaise", status, "idempotencyKey", "createdAt")
        VALUES (${randomUUID()}, ${p.id}, NULL, 'DUPLICATE_CHARGE', ${p.amountPaise}, 'REQUESTED', ${'refund:' + p.id}, now()) ON CONFLICT ("paymentId") DO NOTHING`;
      await writeAudit(tx, 'app', { action: 'payment.duplicate_charge_refund_created', entityType: 'Payment', entityId: p.id });
      return 'duplicate-charge-refund';
    }
    await tx.payment.update({ where: { id: p.id }, data: { status: 'SUCCEEDED', gatewayTxnId: txnId, needsReconciliation: false, settledAt: deps.clock.now(), version: { increment: 1 } } });
    await onSettled(tx, deps, p, 'SUCCEEDED');
    await writeAudit(tx, 'app', { action: 'payment.late_success_corrected', entityType: 'Payment', entityId: p.id });
    return 'late-success-corrected';
  });
}

/** Reconcile every attempt that is still unresolved after RECONCILE_AFTER_SECONDS, or flagged as conflicting. */
export async function reconcileStale(deps: Deps): Promise<{ checked: number; results: Record<string, number> }> {
  const cutoff = new Date(deps.clock.now().getTime() - deps.config.RECONCILE_AFTER_SECONDS * 1000);
  const rows = await deps.db.payment.findMany({
    where: { kind: { in: ['EXAM_FEE', 'OBJECTION_FEE'] }, OR: [{ status: { in: ['INITIATED', 'PENDING'] }, updatedAt: { lt: cutoff } }, { needsReconciliation: true }] },
    take: 200, orderBy: { updatedAt: 'asc' },
  });
  const results: Record<string, number> = {};
  for (const r of rows) {
    try {
      const out = await reconcilePayment(deps, r.id);
      results[out] = (results[out] ?? 0) + 1;
    } catch (err) {
      deps.logger.error({ err, paymentId: r.id }, 'reconciliation failed');
      results['error'] = (results['error'] ?? 0) + 1;
    }
  }
  return { checked: rows.length, results };
}
