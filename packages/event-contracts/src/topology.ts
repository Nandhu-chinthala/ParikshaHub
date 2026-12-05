/**
 * RabbitMQ topology shared by publishers and workers.
 * Retry design: a failed message is nacked into a per-queue TTL "retry" queue; when the TTL expires it is
 * dead-lettered back to the main queue (exponential backoff via tiers). After MAX_ATTEMPTS it goes to `<queue>.dlq`.
 */
export const EVENTS_EXCHANGE = 'parikshahub.events';
export const RETRY_EXCHANGE = 'parikshahub.retry';
export const DLX_EXCHANGE = 'parikshahub.dlx';
export const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

export interface QueueSpec { name: string; bindings: string[]; prefetch: number }

/** One durable queue per consuming worker. Bindings are routing-key patterns. */
export const QUEUES: Record<string, QueueSpec> = {
  'app.projection': { name: 'app.projection', bindings: ['exam.catalog.updated.*', 'objection.created.*'], prefetch: 10 },
  'eval.catalog': { name: 'eval.catalog', bindings: ['exam.catalog.updated.*', 'application.submitted.*'], prefetch: 10 },
  'exam.projection': { name: 'exam.projection', bindings: ['application.submitted.*', 'payment.succeeded.*', 'candidate.photo.updated.*'], prefetch: 20 },
  'allocation': { name: 'allocation', bindings: ['allocation.requested.*', 'centre.cancelled.*'], prefetch: 1 },
  'admitcard': { name: 'admitcard', bindings: ['admitcard.requested.*'], prefetch: 4 },
  'scoring.projection': { name: 'scoring.projection', bindings: ['sheet.accepted.*', 'objection.paid.*', 'attendance.recorded.*'], prefetch: 50 },
  'scoring': { name: 'scoring', bindings: ['rescoring.requested.*'], prefetch: 50 },
  'refunds': { name: 'refunds', bindings: ['objection.upheld.*'], prefetch: 10 },
  'notification': { name: 'notification', bindings: ['notification.requested.*', 'candidate.contact.registered.*', 'seat.allocated.*', 'admitcard.ready.*', 'result.published.*', 'result.revised.*'], prefetch: 100 },
  'department': { name: 'department', bindings: ['department.notification.requested.*', 'result.published.*', 'result.revised.*'], prefetch: 20 },
  'scanning': { name: 'scanning', bindings: ['sheet.quarantined.*'], prefetch: 10 },
};
