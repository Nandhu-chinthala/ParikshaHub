import { z } from 'zod';

/**
 * Every message on the bus is wrapped in this envelope.
 *  - eventId       : unique id; consumers store it in their INBOX to ignore redeliveries (idempotency).
 *  - type/version  : payload schema selector. Routing key is `${type}.v${version}`.
 *  - correlationId : id of the original user action/request, copied through the whole chain.
 *  - causationId   : eventId of the event that directly caused this one.
 *  - traceId       : distributed trace id.
 */
export const envelopeSchema = z.object({
  eventId: z.string().uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.string().datetime(),
  producer: z.string().min(1),
  correlationId: z.string().min(1),
  causationId: z.string().nullable(),
  traceId: z.string().min(1),
  payload: z.unknown(),
});
export type EventEnvelope<P = unknown> = Omit<z.infer<typeof envelopeSchema>, 'payload'> & { payload: P };
export const routingKey = (type: string, version: number): string => `${type}.v${version}`;
