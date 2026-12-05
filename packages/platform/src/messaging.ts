import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import {
  DLX_EXCHANGE, EVENTS_EXCHANGE, MAX_ATTEMPTS, RETRY_DELAYS_MS, RETRY_EXCHANGE, envelopeSchema, routingKey,
  type EventEnvelope, type QueueSpec,
} from '@parikshahub/event-contracts';

export type Handler = (event: EventEnvelope, meta: { attempt: number }) => Promise<void>;

/**
 * RabbitMQ wrapper. Design (see docs/events.md):
 *  - Durable topic exchange, durable queues, PERSISTENT messages, publisher confirms.
 *  - Manual ack: a message is acked ONLY after the handler succeeded. Crash mid-handler => redelivery.
 *  - Failure => message republished to a TTL "retry" queue (exponential tiers), which dead-letters back to the
 *    main queue when the TTL expires. After MAX_ATTEMPTS => `<queue>.dlq` for human inspection.
 *  - Poison messages (not valid JSON / envelope) go straight to the DLQ: retrying can never fix them.
 *  - Connection loss is treated as fatal ("crash-only"): the process exits and the orchestrator restarts it.
 *    Unacked messages are redelivered by the broker, so nothing is lost; the inbox makes redelivery harmless.
 */
export class Broker {
  private conn!: ChannelModel;
  private pub!: ConfirmChannel;
  private consumerChannels: Channel[] = [];
  private inFlight = 0;
  private closing = false;

  constructor(private readonly url: string, private readonly logger: Logger, private readonly onFatal: (err: Error) => void = () => process.exit(1)) {}

  async connect(): Promise<void> {
    // On a cold start the broker container can be "healthy" before its AMQP port accepts connections (found on the first
    // fresh-clone start). Retry for up to ~60 s instead of crashing; only a broker that never comes up is fatal.
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 30; attempt++) {
      try {
        this.conn = await amqp.connect(this.url, { heartbeat: 30 });
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        this.logger.warn({ attempt, err: (err as Error).message }, 'amqp not reachable yet, retrying');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (lastErr) throw lastErr;
    this.conn.on('error', (err: Error) => this.logger.error({ err }, 'amqp connection error'));
    this.conn.on('close', () => {
      if (!this.closing) this.onFatal(new Error('AMQP connection closed unexpectedly'));
    });
    this.pub = await this.conn.createConfirmChannel();
    await this.pub.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await this.pub.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
    await this.pub.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });
  }

  /** Declares queue + retry tiers + DLQ + bindings. Idempotent. */
  async assertQueue(spec: QueueSpec): Promise<void> {
    const ch = this.pub;
    await ch.assertQueue(spec.name, { durable: true });
    for (const b of spec.bindings) await ch.bindQueue(spec.name, EVENTS_EXCHANGE, b);
    for (let tier = 0; tier < RETRY_DELAYS_MS.length; tier++) {
      const q = `${spec.name}.retry.${tier}`;
      await ch.assertQueue(q, {
        durable: true,
        arguments: { 'x-message-ttl': RETRY_DELAYS_MS[tier], 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': spec.name },
      });
      await ch.bindQueue(q, RETRY_EXCHANGE, q);
    }
    await ch.assertQueue(`${spec.name}.dlq`, { durable: true });
    await ch.bindQueue(`${spec.name}.dlq`, DLX_EXCHANGE, spec.name);
  }

  /** Publishes and waits for the broker's confirm, so success means "the broker has it" (persisted). */
  async publish(event: EventEnvelope): Promise<void> {
    const ok = this.pub.publish(EVENTS_EXCHANGE, routingKey(event.type, event.version), Buffer.from(JSON.stringify(event)), {
      persistent: true, contentType: 'application/json', messageId: event.eventId, correlationId: event.correlationId, type: event.type,
      headers: { 'x-attempt': 1, 'x-trace-id': event.traceId, 'x-causation-id': event.causationId ?? '' },
    });
    if (!ok) await new Promise<void>((r) => this.pub.once('drain', () => r())); // BACK-PRESSURE: wait for the socket to drain
    await this.pub.waitForConfirms();
  }

  /** Starts a consumer. `concurrency` (default = spec.prefetch) bounds in-flight messages => back-pressure on the broker. */
  async consume(spec: QueueSpec, handler: Handler, concurrency = spec.prefetch): Promise<void> {
    await this.assertQueue(spec);
    const ch = await this.conn.createConfirmChannel();
    this.consumerChannels.push(ch);
    await ch.prefetch(concurrency);
    await ch.consume(spec.name, (msg) => {
      if (!msg) return;
      this.inFlight++;
      this.handle(ch, spec, msg, handler).finally(() => this.inFlight--);
    }, { noAck: false });
    this.logger.info({ queue: spec.name, concurrency }, 'consumer started');
  }

  private async handle(ch: ConfirmChannel, spec: QueueSpec, msg: ConsumeMessage, handler: Handler): Promise<void> {
    const attempt = Number(msg.properties.headers?.['x-attempt'] ?? 1);
    let event: EventEnvelope;
    try {
      event = envelopeSchema.parse(JSON.parse(msg.content.toString())) as EventEnvelope;
    } catch (err) {
      this.logger.error({ err, queue: spec.name }, 'poison message -> DLQ');
      await this.toDlq(ch, spec, msg, 'invalid envelope');
      return;
    }
    try {
      await handler(event, { attempt });
      ch.ack(msg); // ONLY after success
    } catch (err) {
      this.logger.warn({ err, queue: spec.name, eventId: event.eventId, attempt }, 'handler failed');
      try {
        if (attempt >= MAX_ATTEMPTS) await this.toDlq(ch, spec, msg, (err as Error).message);
        else await this.retryLater(ch, spec, msg, attempt);
      } catch (e2) {
        this.logger.error({ err: e2 }, 'could not schedule retry; requeueing');
        ch.nack(msg, false, true);
      }
    }
  }

  private async retryLater(ch: ConfirmChannel, spec: QueueSpec, msg: ConsumeMessage, attempt: number): Promise<void> {
    const tier = Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1);
    const q = `${spec.name}.retry.${tier}`;
    ch.publish(RETRY_EXCHANGE, q, msg.content, { ...msg.properties, persistent: true, headers: { ...msg.properties.headers, 'x-attempt': attempt + 1 } });
    await ch.waitForConfirms(); // retry copy is safely stored BEFORE we ack the original
    ch.ack(msg);
  }

  private async toDlq(ch: ConfirmChannel, spec: QueueSpec, msg: ConsumeMessage, reason: string): Promise<void> {
    ch.publish(DLX_EXCHANGE, spec.name, msg.content, { ...msg.properties, persistent: true, headers: { ...msg.properties.headers, 'x-dead-reason': reason.slice(0, 500) } });
    await ch.waitForConfirms();
    ch.ack(msg);
  }

  /** Queue depth for monitoring (ready + consumers). */
  async depth(queue: string): Promise<{ messages: number; consumers: number }> {
    const ch = await this.conn.createChannel();
    // checkQueue on a missing queue makes the BROKER close the channel (404). Without an 'error' listener that event
    // would crash the whole process, so always attach one.
    ch.on('error', () => undefined);
    try {
      const r = await ch.checkQueue(queue);
      return { messages: r.messageCount, consumers: r.consumerCount };
    } finally {
      await ch.close().catch(() => undefined);
    }
  }

  /** Graceful shutdown: stop taking new messages, let in-flight handlers finish (bounded), then close. */
  async close(timeoutMs = 15_000): Promise<void> {
    this.closing = true;
    for (const ch of this.consumerChannels) await ch.close().catch(() => undefined); // cancels consumers; unacked redelivered
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await this.pub?.close().catch(() => undefined);
    await this.conn?.close().catch(() => undefined);
  }

  async healthCheck(): Promise<void> {
    if (this.closing || !this.pub) throw new Error('amqp not connected');
    // A real round trip to the broker: open and close a channel. (An earlier version probed a non-existent queue, which made
    // the broker close the channel with a 404 and crashed the service - found on the first real run.)
    const ch = await this.conn.createChannel();
    ch.on('error', () => undefined);
    await ch.close();
  }
}
