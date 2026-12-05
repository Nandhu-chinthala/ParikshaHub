# Operations

**How to read the numbers.** Every figure is tagged **[MEASURED]** (taken from a real run on the author's 8 GB laptop, Docker limited to
~4 GB), **[ESTIMATE]** (arithmetic or extrapolation from measured values, *not* validated at scale) or **[NOT MEASURED]**. No load test of
result lookups has been run; nothing below claims a lookup throughput.

## 1. The deployed setup (what actually runs today)

One `docker compose` project on one host. This is a **demo topology**, not a production one. There is no public deployment yet.

| Component | Image / process | Role | Idle memory [MEASURED] |
|---|---|---|---|
| postgres | `postgres:16-alpine` | one database, four schemas (`app`, `exam`, `eval`, `notify`) | ~316 MB |
| rabbitmq | `rabbitmq:3.13-management` | event bus, retry/DLQ topology | ~69 MB |
| redis | `redis:7-alpine` | rate limiting, result cache | ~11 MB |
| minio | MinIO (bitnamilegacy build) | photos, admit-card PDFs, sheet images | ~470 MB |
| application-service | Node | identity, applications, payments, refunds | ~129 MB |
| examination-service | Node | exams, allocation API, admit-card status, scans | ~245 MB |
| evaluation-service | Node | keys, scoring coordinator, results | ~72 MB |
| allocation / admit-card / scoring workers | Node | bulk work, scaled independently | 215 / 78 / 77 MB |
| payment-gateway, frontend | simulator, nginx | | 37 / 4 MB |

The whole stack idles at about 1.7 GB [MEASURED]. A reviewer's machine needs roughly 4 GB free for Docker.

## 2. What scales, and how

| Part | Scale how | Constraint |
|---|---|---|
| admit-card-worker | `docker compose up -d --scale admit-card-worker=N --no-recreate` | workers claim rows with `FOR UPDATE SKIP LOCKED`; limited by PostgreSQL write rate and MinIO throughput |
| scoring-worker | `--scale scoring-worker=N` and `SCORING_CONCURRENCY` (broker prefetch) | one message per sheet; a unique insert means N workers never double-score |
| allocation-worker | extra copies give failover only | a run is global; an advisory lock lets one write at a time |
| API services | stateless: add replicas behind a load balancer | DB pool is `connection_limit=10` per instance; add PgBouncer before adding replicas |
| outbox relay | runs inside every service and worker | `SKIP LOCKED` makes several relays safe |
| PostgreSQL | vertical, plus a read replica for result reads; later one database per service | **single point of failure in the demo** |

To kill or restart a single component (verified by scenario 4 for the admit-card worker): `docker compose kill X`, then `docker compose start X`.

## 3. Admit-card release (9 lakh cards)

**Measured:** 3,000 cards with **one** worker at concurrency 1 and batch 5 (deliberately slow settings), including one kill and restart:
3,000 cards in 124.9 s, about **24 cards/s** [MEASURED, includes a ~10 s lease-expiry gap].

**Extrapolation [ESTIMATE, unvalidated]:** 900,000 / 24 per s = 37,500 s, about 10.4 h for one worker. Around 16 workers would take about 40 min,
*if* PostgreSQL and MinIO keep up linearly, which has not been tested. PDF rendering is CPU-bound (PDFKit plus QR), so one worker is roughly one core.

**Allocation before it [MEASURED]:** persisting 7,200 seats took 53-100 s on the first apply; an identical re-run took 1.1 s (the diff finds nothing to
write); 3,000 seats took 25 s. The pure algorithm handles 100,000 candidates in about 0.5 s (unit test), so **persistence, not the
algorithm, is the cost**. At 9 lakh this is estimated at tens of minutes to hours [ESTIMATE]. It needs batched inserts (already chunked at 5,000)
and probably `COPY`. Run it at night, well before release.

**Release plan**
1. Freeze applications. Run allocation (offline, one-off). Verify `/admin/invariants` is `ok`.
2. Scale admit-card workers to the CPU available. Watch `GET /admin/admit-cards/summary?examId=`.
3. Open downloads only after READY is at least 95%. Candidates whose card is PENDING see their **queue position** (`GET /me/admit-card`), so the helpdesk question "where is my card?" is answered without support calls. Downloads are signed MinIO URLs, so the 9 lakh downloads in 48 h hit object storage, not the API.
4. Individual reissues (photo change, manual) use priority 10 and overtake the bulk run. Design note: the priority ordering is in the claim query, but the photo-update path is **not** covered by a scenario.

**What breaks first:** PostgreSQL write IOPS (every card is 2-3 row updates plus an outbox row) and MinIO write throughput. Mitigation: faster disks, a larger batch, MinIO distributed mode.

## 4. Result day

**Load shape [ESTIMATE]:** 20 lakh lookups in the first hour is about 556 req/s on average. Assume 3-5x at the opening minute, about 1,700-2,800 req/s.

**Design (not load-tested):** a lookup is one primary-key read of the gate row plus one candidate row, with the candidate row cached in Redis, keyed by
revision id (a new revision can never be served stale). Lookups touch only the `eval` schema, so **stopping the scoring workers does not affect them**
(`docker compose stop scoring-worker`; the lookup path never calls them). Losing Redis degrades to the database, not to errors.

**Likely bottlenecks, in order [ESTIMATE]:**
1. **Login, not lookup.** A candidate must log in to see a result, and passwords use scrypt (memory-hard; about 1.8 s under load on the dev laptop [MEASURED during a test run], tens of ms on a server). 556 logins/s would need dozens of cores. Mitigations: sessions issued earlier (for example at admit-card download), a longer token lifetime on result day, a waiting-room page, or a separate lightweight lookup by application number plus date of birth (not built).
2. PostgreSQL connections (pool of 10 per instance): put PgBouncer in front and add API replicas.
3. A single Redis (fine for tens of thousands of ops/s, but a single point of failure): use a replica with failover.
4. **The publication minute:** all clients poll `/results/status` in the same second. Cache that response at the CDN for 1-2 s.

**Still required before claiming capacity:** a k6 run against a staging copy. The assessment's scaled-down load test is **not done**.

## 5. How queues drain, and what happens when things fail

(* = exercised by a passing scenario; the rest is design.)

| Situation | Behaviour |
|---|---|
| Worker killed mid-job | admit cards*: the lease expires (default 60 s, 10 s in tests) and another worker re-claims; scoring: the unacked message is redelivered and the unique score row makes it idempotent |
| Consumer throws | retry via TTL queues 1 s / 5 s / 30 s / 2 min, then `<queue>.dlq` (inspect in the RabbitMQ UI on :15672); poison messages go straight to the DLQ |
| Duplicate or out-of-order event | inbox (`eventId` primary key) plus upserts; an early `payment.succeeded` is retried until the application exists |
| RabbitMQ down | writes still commit (outbox rows accumulate); `/ready` reports rabbitmq down; the relay resumes and drains in creation order |
| Redis down | `/ready` reports it; the limiter fails *open* for normal routes and *closed* for login/register; caches fall back to the DB |
| MinIO down | admit-card jobs fail and return to PENDING (max 5 attempts, then FAILED so one bad card cannot block the run); status and results reads are unaffected |
| PostgreSQL down | services are unready; nothing is lost (the broker keeps messages); the only single point of failure in the demo |
| Gateway timeout* | the payment stays PENDING (never failed); the reconciliation sweeper asks the gateway every 5 s about payments older than 60 s |
| Backlog growth | `:4001`, `:4002`, `:4003` `/metrics` and RabbitMQ queue depths; scale workers first, then check the DB |

**Recovery runbook:**
1. `docker compose ps` to find the unhealthy component.
2. `docker compose logs <svc> --tail 50`.
3. `docker compose start <svc>`.
4. Call `/admin/invariants` on each service; all must report `ok`.
5. For money: `POST /admin/payments/reconcile` (finance).

## 6. How marks and money stay correct (why it is safe to restart anything)

* **Money:** integer paise. One live fee payment per application (partial unique index). Timeouts are PENDING, not FAILED. Callbacks are signed and deduplicated by gateway event id, and a terminal state is never flipped (conflicts are recorded and reconciled against the gateway). Refunds are unique per payment and executed by a sweeper keyed on durable state.
* **Marks:** a score is immutable and unique per (scoring run, sheet). The run freezes one key version per shift. Normalisation and revisions are new rows. Publication refuses unless every sheet is scored against the latest key. The visible result is a single `ActiveResult` pointer.
* **Invariants are checkable on demand:** `GET /admin/invariants` on each service; the scenario runner calls them after every scenario.

## 7. Monitoring and alerting (what exists, what to add)

Exists: `/health`, `/ready` (per dependency), `/metrics` (counters such as `payments_succeeded_total`, `admitcards_ready_total`, `scan_sheets_*`), structured JSON logs with a correlation id on every line, and the RabbitMQ management UI.

Add before production (not built): Prometheus and Grafana scraping `/metrics` and RabbitMQ, with alerts on:
* DLQ depth above 0 for 5 min; main queue age above 10 min; outbox backlog above 1,000 (the `outbox_backlog` gauge helper exists).
* `/ready` failing for more than 1 min; PostgreSQL connections above 80%; MinIO error rate.
* Payments with `needsReconciliation` for more than 15 min; any non-empty `/admin/invariants` violation.
* Result day: p95 latency above 500 ms, 5xx rate above 1%.

## 8. Rough monthly cost [ESTIMATE: order of magnitude, list prices, not a quote]

Assumptions: a small managed deployment in one region for an exam *cycle*; costs are dominated by result day and admit-card release, which are short.

* Always-on baseline (3 small API instances, 1 managed PostgreSQL with a replica, 1 Redis, 1 RabbitMQ, 50-100 GB of object storage): roughly **USD 400-800 per month**.
* Burst capacity for the two peak events (about 16-32 worker vCPUs for a few hours, plus extra API replicas and a CDN on result day): roughly **USD 50-200 per event**.
* Notification vendor costs (SMS and WhatsApp for about 9 lakh messages) are **not estimated**: they depend on vendor contracts, and the notification service is not built.

Treat all of the above as planning guesses to be replaced by a real load test and a vendor quote.

## 9. Known operational gaps

No notification service or retry monitoring. No backups or restore drill. A single PostgreSQL. Per-service DB roles are written (`prisma/sql/roles.sql`) but not enabled in compose.
No autoscaling. No TLS or ingress. Demo secrets in `.env.example`. The `/admin/dev/*` endpoints must stay disabled (`ENABLE_DEV_ENDPOINTS=false`) outside demos.
