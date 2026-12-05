import { randomUUID } from 'node:crypto';
import { enqueueEvent, writeAudit, consumeOnce } from '@parikshahub/database';
import { OBJECTION_REFUND_PAISE } from '@parikshahub/domain';
import type { EventEnvelope } from '@parikshahub/event-contracts';
import type { Deps } from '../container';

/**
 * EXACTLY-ONCE REFUND for an upheld objection - how it is guaranteed:
 *  1. The broker may deliver `objection.upheld` several times (at-least-once). The inbox drops redeliveries.
 *  2. Even if the inbox were bypassed, `Refund.paymentId` and `Refund.objectionId` are UNIQUE and the insert uses
 *     ON CONFLICT DO NOTHING - a second refund row can never exist.
 *  3. The money movement is done by a separate sweeper driven by the row's durable state (REQUESTED -> PROCESSING ->
 *     COMPLETED). The gateway call carries our refund id as ITS idempotency key, so retrying after a crash cannot refund twice.
 */
export async function handleObjectionUpheld(deps: Deps, event: EventEnvelope): Promise<'processed' | 'duplicate'> {
  const p = event.payload as { objectionId: string; applicationId: string; paymentId: string };
  return consumeOnce(deps.db, 'app', 'refunds', event, async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: p.paymentId } });
    if (!payment || payment.kind !== 'OBJECTION_FEE' || payment.status !== 'SUCCEEDED' || payment.objectionId !== p.objectionId) {
      throw new Error(`refund precondition failed for payment ${p.paymentId}`); // retried with backoff, then DLQ for a human
    }
    const n = await tx.$executeRaw`
      INSERT INTO app."Refund" (id, "paymentId", "objectionId", reason, "amountPaise", status, "idempotencyKey", "createdAt")
      VALUES (${randomUUID()}::uuid, ${p.paymentId}::uuid, ${p.objectionId}, 'OBJECTION_UPHELD', ${OBJECTION_REFUND_PAISE}, 'REQUESTED', ${'refund:' + p.paymentId}, now())
      ON CONFLICT DO NOTHING`;
    if (n > 0) await writeAudit(tx, 'app', { action: 'refund.requested', entityType: 'Payment', entityId: p.paymentId, metadata: { objectionId: p.objectionId } });
  });
}

/** Executes pending refunds. Safe to run on many instances (SKIP LOCKED) and to crash at any point. */
export async function processPendingRefunds(deps: Deps, limit = 50): Promise<number> {
  let done = 0;
  for (let i = 0; i < limit; i++) {
    const worked = await deps.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM app."Refund" WHERE status IN ('REQUESTED','PROCESSING') ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!rows[0]) return false;
      const refund = await tx.refund.findUniqueOrThrow({ where: { id: rows[0].id }, include: { payment: true } });
      if (!refund.payment.gatewayTxnId) {
        deps.logger.error({ refundId: refund.id }, 'refund has no gateway txn id; needs manual handling');
        await tx.refund.update({ where: { id: refund.id }, data: { status: 'FAILED' } });
        return true;
      }
      // Gateway call inside the row lock: another sweeper cannot start the same refund meanwhile; the gateway also
      // dedupes on refundId, covering the crash-after-call-before-commit window.
      const res = await deps.gateway.refund({ refundId: refund.id, txnId: refund.payment.gatewayTxnId, amountPaise: refund.amountPaise });
      await tx.refund.update({ where: { id: refund.id }, data: { status: 'COMPLETED', gatewayRefundId: res.gatewayRefundId, completedAt: deps.clock.now() } });
      if (refund.objectionId) {
        await enqueueEvent(tx, 'app', 'payment.refunded.v1', { objectionId: refund.objectionId, refundId: refund.id, amountPaise: refund.amountPaise }, { producer: 'application-service' });
      }
      await writeAudit(tx, 'app', { action: 'refund.completed', entityType: 'Refund', entityId: refund.id });
      deps.metrics.inc('refunds_completed_total');
      return true;
    }, { timeout: 30_000 }).catch((err) => {
      deps.logger.error({ err }, 'refund processing failed; will retry on next sweep');
      return false;
    });
    if (!worked) break;
    done++;
  }
  return done;
}
