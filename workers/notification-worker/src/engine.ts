import type { Logger } from 'pino';
import { consumeOnce, type Db } from '@parikshahub/database';
import { parsePayload, type EventEnvelope } from '@parikshahub/event-contracts';

export interface Vendors { smsUrl: string; whatsappUrl: string }
export interface EngineOptions {
  smsRatePerSec: number;
  /** After this long without a delivery report an SMS is treated as LOST and WhatsApp takes over. */
  smsReceiptDeadlineMs: number;
  whatsappReceiptDeadlineMs: number;
  sendTimeoutMs: number;
  maxAttempts: number;
}
type Channel = 'SMS' | 'WHATSAPP';
interface Claimed { id: string; businessKey: string; message: string; phone: string | null; attempts: number }

/**
 * NOTIFICATION ENGINE. Principles (all verified by scenario 13):
 *  - A business notification is ONE ROW per (businessKey, channel) (UNIQUE) => a candidate cannot get two on the same channel.
 *  - HTTP 2xx from the vendor means "accepted", NOT "delivered". Only a delivery report/receipt marks DELIVERED.
 *  - SMS that has no report after the deadline is LOST: a WhatsApp notification is created for the same businessKey (fallback).
 *  - Sending is rate-limited to the vendor's limit; a 429 or an outage leaves work waiting in the database (back-pressure), never lost.
 *  - Every send uses idempotencyKey = notification id, so a retry after a crash cannot make the vendor send twice.
 */
export class NotificationEngine {
  constructor(private readonly db: Db, private readonly vendors: Vendors, private readonly opt: EngineOptions, private readonly logger: Logger) {}

  /** Event consumer: contacts and notification requests. Idempotent via the inbox. */
  async handleEvent(event: EventEnvelope): Promise<void> {
    const key = `${event.type}.v${event.version}`;
    if (key !== 'candidate.contact.registered.v1' && key !== 'notification.requested.v1') return;
    await consumeOnce(this.db, 'notify', 'notification', event, async (tx) => {
      if (key === 'candidate.contact.registered.v1') {
        const p = parsePayload(key, event.payload);
        await tx.notifyContact.upsert({ where: { candidateId: p.candidateId }, create: p, update: { phone: p.phone, fullName: p.fullName } });
      } else {
        const p = parsePayload('notification.requested.v1', event.payload);
        await tx.$executeRaw`
          INSERT INTO notify."Notification" (id, "candidateId", kind, "businessKey", channel, message, state, attempts, "nextAttemptAt", "createdAt")
          VALUES (gen_random_uuid(), ${p.candidateId}, ${p.kind}, ${p.businessKey}, 'SMS'::notify."Channel", ${p.message}, 'PENDING'::notify."NotificationState", 0, now(), now())
          ON CONFLICT ("businessKey", channel) DO NOTHING`; // first channel is SMS (cheap); WhatsApp only as fallback
      }
    });
  }

  /** One sending tick for a channel. Returns how many were handed to the vendor. */
  async sendTick(channel: Channel): Promise<number> {
    const limit = channel === 'SMS' ? this.opt.smsRatePerSec : 200;
    const rows = await this.claimWithPhones(channel, limit);
    if (!rows.length) return 0;
    const url = channel === 'SMS' ? this.vendors.smsUrl : this.vendors.whatsappUrl;
    let accepted = 0;
    let throttled = false;
    const pool = 20;
    let i = 0;
    await Promise.all(Array.from({ length: pool }, async () => {
      while (i < rows.length) {
        const n = rows[i++]!;
        if (throttled) { await this.release(n.id, 1000, false, null, 'throttled'); continue; } // vendor said slow down: hand the rest back
        if (!n.phone) { await this.release(n.id, 5000, false, null, 'no contact yet'); continue; }
        const outcome = await this.post(url, n);
        if (outcome.kind === 'accepted') {
          accepted++;
          const deadline = channel === 'SMS' ? this.opt.smsReceiptDeadlineMs : this.opt.whatsappReceiptDeadlineMs;
          await this.db.$transaction([
            this.db.$executeRaw`INSERT INTO notify."NotificationAttempt" (id, "notificationId", "attemptNumber", "httpStatus", "vendorMessageId", "createdAt") VALUES (gen_random_uuid(), ${n.id}, ${n.attempts + 1}, 202, ${outcome.messageId}, now()) ON CONFLICT ("notificationId", "attemptNumber") DO NOTHING`,
            this.db.$executeRaw`UPDATE notify."Notification" SET state = 'SENT'::notify."NotificationState", attempts = ${n.attempts + 1}, "receiptDeadline" = now() + ${deadline} * interval '1 millisecond' WHERE id = ${n.id}`,
          ]);
        } else if (outcome.kind === 'rate-limited') {
          throttled = true;
          await this.release(n.id, 1000, false, 429, 'rate limited');
        } else {
          // vendor down / timeout: exponential backoff, the message stays safely in the database
          const attempts = n.attempts + 1;
          const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
          await this.release(n.id, delay, true, outcome.status ?? null, outcome.error, attempts);
          if (attempts >= this.opt.maxAttempts) await this.db.$executeRaw`UPDATE notify."Notification" SET state = 'FAILED'::notify."NotificationState" WHERE id = ${n.id}`;
        }
      }
    }));
    return accepted;
  }

  private async claimWithPhones(channel: Channel, limit: number): Promise<Claimed[]> {
    return this.db.$queryRaw<Claimed[]>`
      WITH picked AS (
        SELECT n.id FROM notify."Notification" n
        WHERE n.channel = ${channel}::notify."Channel" AND n.state = 'PENDING' AND n."nextAttemptAt" <= now()
        ORDER BY n."nextAttemptAt", n.id LIMIT ${limit} FOR UPDATE SKIP LOCKED),
      leased AS (
        UPDATE notify."Notification" n SET "nextAttemptAt" = now() + interval '30 seconds' FROM picked WHERE n.id = picked.id
        RETURNING n.id, n."businessKey", n.message, n."candidateId", n.attempts)
      SELECT l.id, l."businessKey", l.message, l.attempts, c.phone FROM leased l LEFT JOIN notify."NotifyContact" c ON c."candidateId" = l."candidateId"`;
  }

  private async release(id: string, delayMs: number, countAttempt: boolean, httpStatus: number | null, error: string | null, attempts?: number): Promise<void> {
    if (countAttempt && attempts !== undefined) {
      await this.db.$executeRaw`INSERT INTO notify."NotificationAttempt" (id, "notificationId", "attemptNumber", "httpStatus", error, "createdAt") VALUES (gen_random_uuid(), ${id}, ${attempts}, ${httpStatus}, ${error}, now()) ON CONFLICT ("notificationId", "attemptNumber") DO NOTHING`;
    }
    await this.db.$executeRaw`UPDATE notify."Notification" SET "nextAttemptAt" = now() + ${delayMs} * interval '1 millisecond', attempts = COALESCE(${attempts ?? null}::int, attempts) WHERE id = ${id} AND state = 'PENDING'`;
  }

  private async post(url: string, n: Claimed): Promise<{ kind: 'accepted'; messageId: string } | { kind: 'rate-limited' } | { kind: 'error'; status?: number; error: string }> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.opt.sendTimeoutMs);
    try {
      const res = await fetch(`${url}/messages`, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: n.phone, text: n.message, idempotencyKey: `notif:${n.id}` }) });
      if (res.status === 429) return { kind: 'rate-limited' };
      if (res.status >= 300) return { kind: 'error', status: res.status, error: `vendor answered ${res.status}` };
      const body = (await res.json()) as { messageId: string };
      return { kind: 'accepted', messageId: body.messageId };
    } catch (err) {
      return { kind: 'error', error: (err as Error).message };
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * RECEIPT RECONCILER. Asks the vendors whether SENT messages were delivered:
   *  DELIVERED                          -> done (receipt stored)
   *  SMS, no report after the deadline  -> LOST: mark FAILED and create the WhatsApp fallback (same businessKey)
   *  WhatsApp, no receipt after deadline-> FAILED (needs a human / third channel)
   */
  async reconcileTick(): Promise<{ delivered: number; fallbacks: number }> {
    const rows = await this.db.$queryRaw<Array<{ id: string; channel: Channel; businessKey: string; candidateId: string; message: string; vendorMessageId: string; overdue: boolean }>>`
      WITH picked AS (
        SELECT n.id FROM notify."Notification" n WHERE n.state = 'SENT' ORDER BY n."receiptDeadline" LIMIT 400 FOR UPDATE SKIP LOCKED)
      SELECT n.id, n.channel::text AS channel, n."businessKey", n."candidateId", n.message, a."vendorMessageId", (n."receiptDeadline" < now()) AS overdue
      FROM picked p JOIN notify."Notification" n ON n.id = p.id
      JOIN LATERAL (SELECT "vendorMessageId" FROM notify."NotificationAttempt" WHERE "notificationId" = n.id AND "vendorMessageId" IS NOT NULL ORDER BY "attemptNumber" DESC LIMIT 1) a ON true`;
    let delivered = 0, fallbacks = 0;
    for (const n of rows) {
      const url = n.channel === 'SMS' ? this.vendors.smsUrl : this.vendors.whatsappUrl;
      let status = 'UNKNOWN';
      try {
        const r = await fetch(`${url}/messages/${encodeURIComponent(n.vendorMessageId)}`, { signal: AbortSignal.timeout(this.opt.sendTimeoutMs) });
        if (r.ok) status = ((await r.json()) as { status: string }).status;
      } catch { /* vendor unreachable: decide on the deadline only if it has passed AND we could ask - otherwise wait */ continue; }
      if (status === 'DELIVERED') {
        await this.db.$transaction([
          this.db.$executeRaw`UPDATE notify."Notification" SET state = 'DELIVERED'::notify."NotificationState", "deliveredAt" = now() WHERE id = ${n.id} AND state = 'SENT'`,
          this.db.$executeRaw`INSERT INTO notify."NotificationDeliveryReceipt" (id, "notificationId", "vendorMessageId", status, "receivedAt") VALUES (gen_random_uuid(), ${n.id}, ${n.vendorMessageId}, 'DELIVERED', now()) ON CONFLICT ("vendorMessageId") DO NOTHING`,
        ]);
        delivered++;
      } else if (n.overdue) {
        await this.db.$executeRaw`UPDATE notify."Notification" SET state = 'FAILED'::notify."NotificationState" WHERE id = ${n.id} AND state = 'SENT'`;
        if (n.channel === 'SMS') {
          await this.db.$executeRaw`
            INSERT INTO notify."Notification" (id, "candidateId", kind, "businessKey", channel, message, state, attempts, "nextAttemptAt", "createdAt")
            VALUES (gen_random_uuid(), ${n.candidateId}, 'FALLBACK', ${n.businessKey}, 'WHATSAPP'::notify."Channel", ${n.message}, 'PENDING'::notify."NotificationState", 0, now(), now())
            ON CONFLICT ("businessKey", channel) DO NOTHING`;
          fallbacks++;
        }
      }
    }
    return { delivered, fallbacks };
  }

  async stats() {
    const byState = await this.db.$queryRaw<Array<{ channel: string; state: string; n: bigint }>>`SELECT channel::text AS channel, state::text AS state, count(*) AS n FROM notify."Notification" GROUP BY 1, 2 ORDER BY 1, 2`;
    const r = await this.db.$queryRaw<Array<{ candidates: bigint; reached: bigint; in_progress: bigint; contacts: bigint }>>`
      SELECT (SELECT count(DISTINCT "candidateId") FROM notify."Notification") AS candidates,
             (SELECT count(DISTINCT "candidateId") FROM notify."Notification" WHERE state = 'DELIVERED') AS reached,
             (SELECT count(DISTINCT "candidateId") FROM notify."Notification" n WHERE state IN ('PENDING','SENT') AND NOT EXISTS (SELECT 1 FROM notify."Notification" d WHERE d."candidateId" = n."candidateId" AND d."businessKey" = n."businessKey" AND d.state = 'DELIVERED')) AS in_progress,
             (SELECT count(*) FROM notify."NotifyContact") AS contacts`;
    const x = r[0]!;
    return {
      byChannelAndState: byState.map((s) => ({ channel: s.channel, state: s.state, count: Number(s.n) })),
      candidates: Number(x.candidates), reached: Number(x.reached), inProgress: Number(x.in_progress), contacts: Number(x.contacts),
    };
  }

  /** Server-side invariant check (invariants 9 and 12 of the assessment). */
  async invariants() {
    const duplicates = await this.db.$queryRaw<Array<{ businessKey: string; channel: string }>>`SELECT "businessKey", channel::text AS channel FROM notify."Notification" GROUP BY 1, 2 HAVING count(*) > 1`;
    const sentTwice = await this.db.$queryRaw<Array<{ notificationId: string }>>`SELECT "notificationId" FROM notify."NotificationAttempt" WHERE "vendorMessageId" IS NOT NULL GROUP BY 1 HAVING count(DISTINCT "vendorMessageId") > 1`;
    const unreached = await this.db.$queryRaw<Array<{ candidateId: string }>>`
      SELECT DISTINCT n."candidateId" FROM notify."Notification" n
      WHERE NOT EXISTS (SELECT 1 FROM notify."Notification" d WHERE d."businessKey" = n."businessKey" AND d.state = 'DELIVERED')
        AND NOT EXISTS (SELECT 1 FROM notify."Notification" p WHERE p."businessKey" = n."businessKey" AND p.state IN ('PENDING','SENT'))`;
    const v = { duplicatesOnSameChannel: duplicates, notificationsHandedToVendorTwice: sentTwice, candidatesNeverReached: unreached };
    return { ok: Object.values(v).every((a) => a.length === 0), violations: v };
  }
}
