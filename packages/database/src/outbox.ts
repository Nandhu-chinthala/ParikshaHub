import { randomUUID } from 'node:crypto';
import { type EventEnvelope, type EventKey, type EventPayload, parsePayload } from '@parikshahub/event-contracts';
import { getCorrelationId } from '@parikshahub/shared';
import type { Db, Tx } from './client';

/** The four ownership zones. Each has its OWN outbox and inbox table (same transaction as business data). */
export type SchemaName = 'app' | 'exam' | 'eval' | 'notify';
const SCHEMAS: SchemaName[] = ['app', 'exam', 'eval', 'notify'];
export const assertSchema = (s: string): SchemaName => {
  if (!SCHEMAS.includes(s as SchemaName)) throw new Error(`Unknown schema ${s}`); // identifiers are interpolated => whitelist
  return s as SchemaName;
};

export interface EventContext {
  producer: string;
  correlationId?: string;
  causationId?: string | null;
  traceId?: string;
}

/**
 * TRANSACTIONAL OUTBOX: call inside the SAME transaction as the business write.
 * Either both the data change and the event row commit, or neither does - so we can never
 * "change the DB but lose the event" (or publish an event for a change that rolled back).
 * The relay (relayOutboxOnce) publishes the row to RabbitMQ afterwards.
 */
export async function enqueueEvent<K extends EventKey>(
  tx: Tx,
  schema: SchemaName,
  key: K,
  payload: EventPayload<K>,
  ctx: EventContext,
): Promise<string> {
  assertSchema(schema);
  parsePayload(key, payload); // refuse to persist an event that violates its own contract
  const m = /^(.+)\.v(\d+)$/.exec(key)!;
  const eventId = randomUUID();
  const correlationId = ctx.correlationId ?? getCorrelationId() ?? randomUUID();
  const envelope: EventEnvelope = {
    eventId,
    type: m[1]!,
    version: Number(m[2]),
    occurredAt: new Date().toISOString(),
    producer: ctx.producer,
    correlationId,
    causationId: ctx.causationId ?? null,
    traceId: ctx.traceId ?? correlationId,
    payload,
  };
  await tx.$executeRawUnsafe(
    `INSERT INTO ${schema}."OutboxEvent" (id, "eventType", envelope, "createdAt", attempts) VALUES ($1::uuid, $2, $3::jsonb, now(), 0)`,
    eventId,
    key,
    JSON.stringify(envelope),
  );
  return eventId;
}

export type PublishFn = (envelope: EventEnvelope) => Promise<void>;

/**
 * Publishes up to `batchSize` unpublished outbox rows. `FOR UPDATE SKIP LOCKED` lets several relay
 * instances run in parallel without publishing the same row concurrently. If we crash AFTER publishing
 * but BEFORE committing, the row is published again later => at-least-once; consumers' inboxes dedupe.
 * Returns the number published.
 */
export async function relayOutboxOnce(db: Db, schema: SchemaName, publish: PublishFn, batchSize = 100): Promise<number> {
  assertSchema(schema);
  const limit = Math.max(1, Math.min(1000, Math.floor(batchSize)));
  return db.$transaction(
    async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string; envelope: EventEnvelope }>>(
        `SELECT id, envelope FROM ${schema}."OutboxEvent" WHERE "publishedAt" IS NULL ORDER BY "createdAt", id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
      );
      for (const r of rows) await publish(r.envelope); // throws => tx rolls back, rows stay unpublished
      if (rows.length) {
        await tx.$executeRawUnsafe(
          `UPDATE ${schema}."OutboxEvent" SET "publishedAt" = now(), attempts = attempts + 1 WHERE id = ANY($1::uuid[])`,
          rows.map((r) => r.id),
        );
      }
      return rows.length;
    },
    { timeout: 60_000 },
  );
}

export async function outboxBacklog(db: Db, schema: SchemaName): Promise<number> {
  assertSchema(schema);
  const r = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*)::bigint AS n FROM ${schema}."OutboxEvent" WHERE "publishedAt" IS NULL`,
  );
  return Number(r[0]?.n ?? 0);
}

/**
 * INBOX / IDEMPOTENT CONSUMER: records the eventId and runs the handler in ONE transaction.
 * - First delivery: inbox row inserted, handler's writes commit together with it.
 * - Redelivery (broker retry, relay re-publish): INSERT conflicts => handler skipped => 'duplicate'.
 * - Handler throws: everything rolls back including the inbox row, so a retry processes it again.
 */
export async function consumeOnce(
  db: Db,
  schema: SchemaName,
  consumer: string,
  envelope: EventEnvelope,
  handler: (tx: Tx) => Promise<void>,
): Promise<'processed' | 'duplicate'> {
  assertSchema(schema);
  return db.$transaction(
    async (tx) => {
      const inserted = await tx.$executeRawUnsafe(
        `INSERT INTO ${schema}."InboxMessage" ("eventId", consumer, "processedAt") VALUES ($1, $2, now()) ON CONFLICT ("eventId") DO NOTHING`,
        envelope.eventId,
        consumer,
      );
      if (inserted === 0) return 'duplicate' as const;
      await handler(tx);
      return 'processed' as const;
    },
    { timeout: 60_000 },
  );
}
