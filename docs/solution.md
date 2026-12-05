# ParikshaHub — solution document

> **Honesty note.** Scenarios 1, 2, 4, 7 and 10 were executed by the scenario runner against the real stack (PostgreSQL, Redis,
> RabbitMQ, MinIO, 3 services, 3 workers, simulators) in Docker on the author's laptop and passed (§7). The first real run exposed
> eight bugs that unit tests could not see (§9). Everything marked "not run" in §7 has NOT been executed. No load test was run.

## 1. What I built first, and why

The assessment says nobody finishes. I chose to build the **minimum level well** (scenarios 1, 2, 4, 7, 10) because those five
exercise every hard idea in the brief: money correctness, deterministic allocation under a capacity constraint, crash-safe bulk
work, idempotent ingestion, and versioned long-running workflows. Result publication, department notification and the
exact-minute gate were pulled forward only where scenario 10 needs them. Notifications (SMS/WhatsApp/department delivery),
centre-cancellation *tests*, and the load test were deliberately left out (see §8).

## 2. Requirements I derived (beyond the text)

| # | Derived requirement | Where it lands |
|---|---|---|
| R1 | Money is integer paise; the ₹500/₹100 amounts are enforced by DB CHECK constraints, not only code | `Payment_fee_amounts` |
| R2 | "Charged once" means one *live* attempt per application at any instant, **including attempts whose outcome is unknown** | partial unique index + `PENDING` state |
| R3 | A callback and a status query can disagree; the gateway status query is the authority, a callback never silently overrides a terminal state | `decideGatewayEvent`, `reconcilePayment` |
| R4 | Allocation must be a **pure function** of (candidates, capacities) so that "run again → identical" is provable; persistence must be a separate atomic step | `packages/domain/allocation.ts`, `applyAllocation` |
| R5 | Accessibility seats are a scarce, separate pool; general candidates may only use leftover accessible seats | allocation phases A/B |
| R6 | A seat change must invalidate the old admit card **in the same transaction** (no window where two cards are valid) | `applyAllocation` |
| R7 | A sheet's identity is its (centre, shift, roll) — not the batch it arrived in — so duplicates collapse whichever batch carries them | `deterministicSheetId` |
| R8 | Key versions, scores, result rows are append-only; DB triggers reject UPDATE/DELETE | `constraints.sql` |
| R9 | A revised key must apply to **all shifts atomically** (last year's bug) | `startScoring` freezes one key version per shift |
| R10 | Publication requires every eligible sheet scored against the *latest* key of every shift | `publishRevision` |
| R11 | Reads (results, QR, admit-card status) must not depend on writers being up | read tables owned by the serving service |
| R12 | Candidate data isolation must be enforced server-side (JWT `candidateId` ownership, 404 not 403) | `assertOwnerOrStaff`, route checks |

## 3. Conflicts and open questions, and what I decided

| Tension | Decision |
|---|---|
| **Exact-minute for everyone** vs **cache for 20 lakh lookups** | The gate (one `ActiveResult` row: active revision + announced time) is read on every lookup; only the *revision-scoped* result row is cached (key contains revision id), so a new revision can never be served stale and nothing is served early. |
| **Fair allocation** vs **accessibility priority** | Accessible candidates compete only for the accessible pool and are allocated first; general candidates use general seats then leftovers. Cost: an accessible candidate can beat an earlier-submitted general candidate to an *accessible* seat. Documented, intentional. If no feasible seat exists the candidate is returned as `unallocated` with a reason — never silently dropped. |
| **Minimal disruption** vs **preference order** on centre cancellation | Unaffected candidates never move. Displaced candidates are re-run from their *first* preference (they may land better than before), priority by submission time. |
| **SMS "accepted" (HTTP 200)** vs **delivered** | Not built (notifications are out of scope). Design: only a delivery receipt counts; unacknowledged messages fall back to WhatsApp after a deadline. |
| **Zero standard deviation in a shift** | normalised = overall mean (z-score defined as 0); flagged `zeroSdPolicyApplied` on the statistics row. Alternative (reject) would block results for a legitimately uniform shift. |
| **Population vs sample SD** | Population SD: the shift *is* the population. |
| **Rank ties** | Marks → fewer wrong → earlier DOB → application id (technical, so the order is total and rebuilds match). |
| **When must unreadable sheets block scoring? (scenario 8)** | They never block *scoring* of other sheets. They block **publication of a FINAL result** for the affected candidates only: a candidate whose sheet is in the review queue has no score, so the “every eligible sheet scored” check fails until a human resolves it. *(Check is implemented for sheets known to evaluation; review-queue gating across services is a known gap, §8.)* |
| **Sheet for an absent candidate** | Flagged for review (`ABSENT_CANDIDATE`), never scored automatically. Late attendance: newest `recordedAt` wins. |
| **Refund when the objection is upheld but the key is not changed** | The refund depends only on the *decision*, not on the key change. |
| **Who may publish?** | Controller / exam admin / system admin; evaluators build and verify but cannot make results visible. |

## 4. Architecture

```
 Browser ─► application-service (:4001)   schema app     identity, applications, payments, refunds
        ─► examination-service  (:4002)   schema exam     exams/centres, allocation, admit cards, scans, attendance
        ─► evaluation-service   (:4003)   schema eval     keys, objections, scoring workflow, revisions, result read model

 each service:  business write + outbox row  (ONE transaction)  ──► outbox relay ──► RabbitMQ topic exchange "parikshahub.events"
                consumer: inbox row + effect (ONE transaction)  ◄── durable queue ◄──┘   (retry tiers → DLQ)

 workers (separate processes, scale independently):
    allocation-worker   ◄ allocation.requested, centre.cancelled           (prefetch 1)
    admit-card-worker   ◄ leased job table in PostgreSQL (priority, SKIP LOCKED)   (decision 0003)
    scoring-worker      ◄ rescoring.requested (one message per sheet)       (prefetch 50)

 simulators: payment-gateway, scanning-hub        infrastructure: PostgreSQL, Redis, RabbitMQ, MinIO
```

Boundaries and why: **application** owns money and identity (must commit atomically together); **examination** owns everything
that revolves around *seat capacity* (allocation, cards, attendance, scans); **evaluation** owns the *versioned chain*
key → score → normalisation → revision → publication (must be internally consistent and independently servable on result day).
Services never read each other's schema: they keep **event-fed projections** (`CandidateSnapshot`, `ShiftCatalog`,
`ResultCandidate`, `ExamCatalog`, `ObjectionRef`...). Per-service DB roles (`prisma/sql/roles.sql`) are the intended hard
enforcement; the demo compose uses one role (limitation).

## 5. Event and workflow design (summary — full catalogue in `events.md`)

* **State and events never disagree**: transactional outbox; relay uses `FOR UPDATE SKIP LOCKED`, publishes with broker confirms,
  marks published afterwards ⇒ at-least-once.
* **Duplicates / reordering**: consumer inbox (`eventId` PK) in the same transaction as the effect; handlers are upserts or
  "newest wins"; early events retry with backoff until their prerequisite exists.
* **Retry/DLQ**: failed messages go to TTL retry queues (1 s, 5 s, 30 s, 2 min) then `<queue>.dlq`; poison messages go straight to the DLQ.
* **Versions**: `type.vN` routing keys; additive changes stay in a version; breaking changes publish a new version and consumers
  `upcast` (`answerkey.published` v1 → v2 is the worked example, tested).
* **Long-running process (revised key → republication)**: a `RescoringWorkflow` row is the durable coordinator
  (`RESCORING → NORMALISING → BUILDING_RESULTS → READY_TO_PUBLISH`); each step is a compare-and-set transaction, so a crash or a
  second sweeper cannot double-apply it. A failing step records `lastError` and is retried on the next sweep.
* **Tracing**: every request gets `x-correlation-id`, copied into the outbox envelope (`correlationId`, `causationId`, `traceId`) and into every log line.

## 6. Decision records (short)

| ID | Decision | Why / trade-off |
|---|---|---|
| 0001 | **RabbitMQ** over Kafka/Redis streams | Per-message ack, retry/DLX topology, priorities and routing keys fit the workloads; no need for log replay (the DB is the history). Redis would lose messages on failure; Kafka's partition model adds operational weight for no benefit at this scale. |
| 0002 | Invariants as **DB constraints** (partial unique indexes, CHECK, triggers) | Application code can have bugs and races; a constraint cannot be bypassed. |
| 0003 | Admit cards use a **leased job table** in PostgreSQL, not 9 lakh broker messages | Needs priority overtaking, "where is my card?" (queue position), and exact resume after `kill -9`. A table gives all three with SQL; the lease makes crashes self-healing. Trade-off: the table is a hot spot (mitigated by `SKIP LOCKED`, indexed `(status, priority, createdAt)`). |
| 0004 | Allocation is a **pure function** + atomic apply with diff | Determinism is testable with property tests; diff-apply keeps unchanged seats and cards untouched. |
| 0005 | **scrypt** (built-in) for passwords | Pure-JS bcrypt measured ~5 s/hash on the dev laptop and blocks the event loop. |
| 0006 | Result **read model inside the evaluation schema** + single gate row | Lookups depend on one DB (and Redis as an optimisation), not on scoring workers. |
| 0007 | Gateway simulator is **in-memory** | It models an external system, not ParikshaHub data. |
| 0008 | **Crash-only** workers: broker connection loss = exit | Orchestrator restarts; unacked messages are redelivered; inbox makes that harmless. |

## 7. Scenario table (status as of this commit)

Legend: **Implemented** = code + runner scenario written · **Run** = executed against the live stack · **Passing** = runner reported PASS.

| # | Scenario | Implemented | Run | Passing | Notes |
|---|---|---|---|---|---|
| 1 | Payment timeout + duplicate callbacks | yes | yes (seeds 42-54, 7) | **PASS** | incl. late/duplicate/conflicting callbacks; found 3 real races |
| 2 | Allocation capacity/accessibility/determinism | yes | yes (7,920 candidates / 7,200 seats; seeds 42, 7) | **PASS** | first run ~100 s on this laptop (see §8); NOT run at 9 lakh |
| 3 | Centre cancellation | logic + worker + pure tests | no | no | no runner scenario yet |
| 4 | Admit-card worker killed | yes | yes (3,000 cards, container killed mid-run) | **PASS** | all cards READY, one current card per seat |
| 5 | Photo update → priority regeneration | logic written | no | no | no runner scenario |
| 6 | Many downloads during generation | status endpoint + queue position | no | no | no load scenario |
| 7 | Interrupted/duplicate scan upload | yes | yes (200 sheets, 3 corrupt, 40% request failures) | **PASS** | evaluation received exactly 197 sheets |
| 8 | 3,000 unreadable sheets | quarantine + review queue | no | no | see §3 gap |
| 9 | 12,000 objections / refunds | objection+refund logic | no | no | no runner scenario |
| 10 | Revised key → re-score → renormalise | yes | yes (180 sheets, 3 shifts) | **PASS** | exact-minute gate, explained revision 2, revision 1 immutable |
| 11 | Scoring worker crash | idempotent scoring written | no | no | covered by design; no runner scenario |
| 12 | Exact-minute publication | gate + injectable clock; checked inside scenario 10 | no | no | |
| 13–16 | Notifications, correction notify, offline attendance, corrupt sheet | partial (attendance rule, quarantine) | no | no | no notification service |
| 17 | Event version compatibility | `answerkey.published` v1/v2 + upcast | n/a | **yes (unit)** | `event-contracts` tests |
| 18 | Merit list rebuild | `verifyRevision` recomputes from history | no | no | used inside scenario 10 |

## 8. Known limitations and bugs (honest list)

1. **Nothing distributed has run yet.** Expect integration bugs (SQL casts, Prisma raw-query typing, compose wiring) on first start.
2. No notification service/workers, no WhatsApp/SMS/department simulators; department *endpoint delivery* absent (departments can *pull* their selection).
3. Per-service DB roles exist as SQL but are not wired in compose; services share one DB user.
4. Review-queue gating of FINAL publication is not enforced across services.
5. Load test (k6), public deployment, operations numbers, OpenAPI spec: not done.
6. Admit-card PDFs use a placeholder when no photo exists; fonts are PDFKit defaults.
7. Frontend covers payments/admin only; no candidate allocation/result screens yet.
8. Dev endpoints (`/admin/dev/seed-candidates`) fabricate candidates directly in the exam read model; disabled unless `ENABLE_DEV_ENDPOINTS=true`.

## 9. AI usage and how I checked its output

I used an AI coding assistant (Claude) to generate most of the code and the first drafts of these documents. What I did to keep
it honest: (a) every business rule was written as a **pure function first and tested** (payment state machine, allocation,
scoring, normalisation, merit) before any I/O; (b) every claim of safety points at a **database constraint** I can read in
`prisma/sql/constraints.sql`; (c) problems found by running the code were fixed rather than hidden (e.g. pure-JS bcrypt blocked
the event loop → scrypt); (d) the README and this document state what has *not* been run. I can explain and modify any file;
the files worth reading first: `packages/domain/src/{allocation,payment-state,scoring,normalisation}.ts`,
`apps/application-service/src/domain/payments.ts`, `apps/examination-service/src/domain/{allocation,admitcards,scans}.ts`,
`apps/evaluation-service/src/domain/{scoring,results}.ts`, `packages/database/src/outbox.ts`, `packages/platform/src/messaging.ts`.

## 9. What the first real run found (bugs that unit tests could not)

| # | Bug | Found by | Fix |
|---|---|---|---|
| 1 | Prisma `String` ids are PostgreSQL `text`; raw SQL compared them with `::uuid` (`operator does not exist: text = uuid`) - broke the outbox relay and several queries | service logs | removed uuid casts everywhere |
| 2 | RabbitMQ health check probed a missing queue; the broker closed the channel (404) and the unhandled channel error crashed every service | `docker compose ps` | open/close a channel instead; error listeners |
| 3 | Idempotent replay: concurrent requests with the same `Idempotency-Key` got 409 instead of the same payment | scenario 1 | replay on unique-violation and in the "payment in progress" branch |
| 4 | **State regression**: a callback that arrived while the client was still waiting was overwritten by the timeout handler (SUCCEEDED -> PENDING), then success was applied twice | scenario 1 | timeout handler is a compare-and-set (only INITIATED -> PENDING) under a row lock |
| 5 | Result gate and status used the latest active result across ALL exams | scenario 10 | gate is looked up per candidate/exam |
| 6 | Synthetic application numbers collided across runs; `skipDuplicates` silently dropped candidates | scenario 2 | numbers are unique per exam |
| 7 | Workers rejected `PORT=0`; admit-card summary was global; login/payment rate limits per IP blocked repeated runs | startup / scenarios | per-user limits, configurable limits, per-exam summary |
| 8 | Docker: stale `tsbuildinfo` copied into the image; MinIO's official image is no longer published | docker build | `.dockerignore`; bitnamilegacy MinIO (real MinIO server) |

Honest caveat: scenarios were developed and debugged on the same machine; passing means the invariants held for the seeds and sizes
above, not that the system is proven for 9 lakh applicants.
