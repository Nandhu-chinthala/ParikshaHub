import type { Tx } from './client';
import { assertSchema, type SchemaName } from './outbox';

export interface AuditEntry {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

/** Writes an audit row INSIDE the caller's transaction so the audit trail and the action commit together. */
export async function writeAudit(tx: Tx, schema: SchemaName, e: AuditEntry): Promise<void> {
  assertSchema(schema);
  const meta = JSON.stringify(e.metadata ?? {});
  if (schema === 'app') {
    await tx.$executeRawUnsafe(
      `INSERT INTO app."AuditLog" (id, "actorId", "actorRole", action, "entityType", "entityId", metadata, "createdAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::jsonb, now())`,
      e.actorId ?? null, e.actorRole ?? null, e.action, e.entityType, e.entityId ?? null, meta,
    );
    return;
  }
  await tx.$executeRawUnsafe(
    `INSERT INTO ${schema}."AuditLog" (id, "actorId", action, "entityType", "entityId", metadata, "createdAt")
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5::jsonb, now())`,
    e.actorId ?? null, e.action, e.entityType, e.entityId ?? null, meta,
  );
}
