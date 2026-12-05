import { consumeOnce } from '@parikshahub/database';
import { parsePayload, type EventEnvelope } from '@parikshahub/event-contracts';
import type { Deps } from '../container';

/** Local read copies of other services' reference data (event-carried state transfer). All upserts => idempotent. */
export async function handleProjectionEvent(deps: Deps, event: EventEnvelope): Promise<void> {
  await consumeOnce(deps.db, 'app', 'app.projection', event, async (tx) => {
    if (event.type === 'exam.catalog.updated' && event.version === 1) {
      const p = parsePayload('exam.catalog.updated.v1', event.payload);
      await tx.examCatalog.upsert({ where: { examId: p.exam.id }, create: { examId: p.exam.id, name: p.exam.name, examDate: p.exam.examDate, feePaise: p.exam.feePaise }, update: { name: p.exam.name, examDate: p.exam.examDate, feePaise: p.exam.feePaise } });
      for (const d of p.districts) await tx.districtCatalog.upsert({ where: { districtId: d.id }, create: { districtId: d.id, code: d.code, name: d.name }, update: { code: d.code, name: d.name } });
    } else if (event.type === 'objection.created' && event.version === 1) {
      const p = parsePayload('objection.created.v1', event.payload);
      await tx.objectionRef.upsert({ where: { objectionId: p.objectionId }, create: p, update: {} });
    }
  });
}
