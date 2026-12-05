import type { Logger } from 'pino';
import { relayOutboxOnce, outboxBacklog, type Db, type SchemaName } from '@parikshahub/database';
import type { Broker } from './messaging';

export interface Stoppable {
  stop(): Promise<void>;
}

/**
 * Background loop that moves rows from the transactional outbox to RabbitMQ.
 * Polling (not setTimeout-as-a-job-queue): the DURABLE state is the outbox table; this loop is just the pump.
 * If it dies, rows stay unpublished and the next instance resumes. When a batch was full it loops immediately
 * (drain mode); when empty it sleeps `idleMs`. Errors back off so a broker outage doesn't spin the CPU.
 */
export function startOutboxRelay(opts: { db: Db; schema: SchemaName; broker: Broker; logger: Logger; idleMs?: number; batchSize?: number }): Stoppable {
  const { db, schema, broker, logger, idleMs = 250, batchSize = 100 } = opts;
  let running = true;
  const done = (async () => {
    let failures = 0;
    while (running) {
      try {
        const n = await relayOutboxOnce(db, schema, (e) => broker.publish(e), batchSize);
        failures = 0;
        if (n < batchSize) await sleep(idleMs);
      } catch (err) {
        failures++;
        logger.error({ err, schema, failures }, 'outbox relay failed; backing off');
        await sleep(Math.min(30_000, 500 * 2 ** Math.min(failures, 6)));
      }
    }
  })();
  return { stop: async () => { running = false; await done; } };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export { sleep };

/** Metrics counters exposed at /metrics (Prometheus text format) - minimal, dependency-free. */
export class Metrics {
  private counters = new Map<string, number>();
  inc(name: string, by = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }
  render(extra: Record<string, number> = {}): string {
    const lines: string[] = [];
    for (const [k, v] of [...this.counters, ...Object.entries(extra)]) lines.push(`${k} ${v}`);
    return lines.join('\n') + '\n';
  }
}

export async function backlogGauge(db: Db, schema: SchemaName): Promise<Record<string, number>> {
  return { [`outbox_backlog{schema="${schema}"}`]: await outboxBacklog(db, schema) };
}
