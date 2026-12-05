# Event and queue catalogue

Source of truth: `packages/event-contracts/src/{envelope,events,topology}.ts` (Zod schemas — the producer refuses to persist an event that violates its own contract).

## Envelope (every message)

| Field | Meaning |
|---|---|
| `eventId` (uuid) | Unique id. Consumers store it in their **inbox**; a repeat is skipped. |
| `type`, `version` | Payload schema selector. Routing key = `<type>.v<version>`. |
| `occurredAt` | ISO timestamp (producer clock). |
| `producer` | Emitting service. |
| `correlationId` | Id of the originating request/action; copied along the whole chain. |
| `causationId` | `eventId` of the event that directly caused this one (null for roots). |
| `traceId` | Distributed-trace id (defaults to the correlation id). |
| `payload` | Event-specific body (below). |

Transport: topic exchange `parikshahub.events` (durable), persistent messages, publisher confirms.

## Catalogue

| Event (routing key) | Producer | Consumers | Purpose |
|---|---|---|---|
| `exam.catalog.updated.v1` | examination | application (`app.projection`), evaluation (`eval.catalog`) | exam + districts + shifts snapshot (idempotent upsert) |
| `application.submitted.v1` | application (and exam dev seed) | examination (`exam.projection`), evaluation (`eval.catalog`) | candidate snapshot (prefs, accessibility, name, DOB) |
| `payment.succeeded.v1` | application | examination | fee settled (`waived` flag for fee waiver) → eligible for allocation |
| `candidate.photo.updated.v1` | application | examination | photo version bump → regenerate **that** card (priority) |
| `candidate.contact.registered.v1` | application | *(notification — not built)* | contact for notifications |
| `allocation.requested.v1` | examination | allocation-worker | start a run |
| `allocation.completed.v1` | examination | *(read by ops/monitoring)* | counts + fingerprint |
| `centre.cancelled.v1` | examination | allocation-worker | minimal-disruption reallocation |
| `admitcard.ready.v1` / `admitcard.invalidated.v1` | examination | *(notification, read models)* | card lifecycle |
| `attendance.recorded.v1` | examination | evaluation | absence flag (newest `recordedAt` wins) |
| `sheet.accepted.v1` | examination | evaluation | scanned sheet + OMR responses + image checksum |
| `sheet.quarantined.v1` | examination | *(alerting)* | corrupt sheet → review ticket |
| `objection.created.v1` | evaluation | application | lets the fee be validated without reading eval |
| `objection.paid.v1` | application | evaluation | fee captured → objection reviewable |
| `objection.upheld.v1` | evaluation | application (`refunds`) | **exactly one** ₹100 refund |
| `payment.refunded.v1` | application | *(notification)* | refund completed |
| `rescoring.requested.v1` | evaluation | scoring-worker | one message per sheet |
| `result.published.v1` / `result.revised.v1` | evaluation | *(departments / notification — not built)* | first publication / numbered correction |
| `answerkey.published.v1` → `.v2` | *(contract example)* | tested upcast | demonstrates version evolution |

## Queues and retry policy

| Queue | Bindings | Consumer | Prefetch |
|---|---|---|---|
| `app.projection` | `exam.catalog.updated.*`, `objection.created.*` | application-service | 10 |
| `refunds` | `objection.upheld.*` | application-service | 5 |
| `exam.projection` | `application.submitted.*`, `payment.succeeded.*`, `candidate.photo.updated.*` | examination-service | 10 |
| `allocation` | `allocation.requested.*`, `centre.cancelled.*` | allocation-worker | 1 |
| `eval.catalog` | `exam.catalog.updated.*`, `application.submitted.*` | evaluation-service | 10 |
| `scoring.projection` | `sheet.accepted.*`, `objection.paid.*`, `attendance.recorded.*` | evaluation-service | 20 |
| `scoring` | `rescoring.requested.*` | scoring-worker (scale out) | `SCORING_CONCURRENCY` |

* **Ack** only after the handler (and its DB transaction) succeeded.
* **Retry**: failure → copy published to `<queue>.retry.<tier>` (TTL 1 s / 5 s / 30 s / 120 s), which dead-letters back to the queue; header `x-attempt` counts tries; after 5 attempts → `<queue>.dlq`.
* **Poison messages** (invalid envelope/JSON) go straight to `<queue>.dlq`.
* **Back-pressure**: consumer prefetch bounds in-flight work; publisher waits for `drain` and confirms.
* **Dead-letter inspection**: RabbitMQ management UI `http://localhost:15672` (queues ending `.dlq`).

## Compatibility rules

1. Adding an **optional** field: same version.
2. Removing/renaming/retyping a field or making one required: **new version** (`.v2`); producer may emit both during migration.
3. Consumers declare accepted versions and `upcast` older payloads to the newest shape (see `upcastAnswerKeyPublished`).
4. Unknown extra fields are ignored (Zod `object` strips), so an old consumer survives an additive change.
5. An unknown `type.version` is **acked and ignored** by projection consumers (never blocks the queue); DLQ is reserved for failures of known events.

## Admit cards (not on the broker, on purpose)
See decision 0003: 9 lakh cards are rows in `exam."AdmitCardVersion"` claimed with leases; only `admitcard.ready` / `admitcard.invalidated` summaries are published.

## Department verification (design; delivery not built)
Planned: each delivery signed with `X-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "<t>.<body>")>` using the per-subscription secret; receiver rejects timestamps older than 5 minutes and compares in constant time (`verifySignature` in `packages/platform/src/signing.ts`, already used for payment webhooks).
