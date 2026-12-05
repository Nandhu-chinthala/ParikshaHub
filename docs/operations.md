`# Operations
`
`**How to read the numbers.** Every figure is tagged **[MEASURED]** (taken from a real run on the author's 8 GB laptop, Docker limited to
`~4 GB), **[ESTIMATE]** (arithmetic/extrapolation from measured values, *not* validated at scale) or **[NOT MEASURED]**. No load test of
`result lookups has been run; nothing below claims a lookup throughput.
`
`## 1. The deployed setup (what actually runs today)
`
`One `docker compose` project on one host - this is a **demo topology**, not a production one. There is no public deployment yet.
`
`| Component | Image / process | Role | Idle memory [MEASURED] |
`|---|---|---|---|
`| postgres | `postgres:16-alpine` | one DB, four schemas (`app`, `exam`, `eval`, `notify`) | ~316 MB |
`| rabbitmq | `rabbitmq:3.13-management` | event bus, retry/DLQ topology | ~69 MB |
`| redis | `redis:7-alpine` | rate limiting, result cache | ~11 MB |
`| minio | MinIO (bitnamilegacy build) | photos, admit-card PDFs, sheet images | ~470 MB |
`| application-service | Node | identity, applications, payments, refunds | ~129 MB |
`| examination-service | Node | exams, allocation API, admit-card status, scans | ~245 MB |
`| evaluation-service | Node | keys, scoring coordinator, results | ~72 MB |
`| allocation-worker / admit-card-worker / scoring-worker | Node | bulk work, scaled independently | 215 / 78 / 77 MB |
`| payment-gateway, frontend | simulator, nginx | | 37 / 4 MB |
`
`Whole stack idle ≈ 1.7 GB [MEASURED]. A reviewer's machine needs ~4 GB free for Docker.
`
`## 2. What scales, and how
`
`| Part | Scale how | Constraint |
`|---|---|---|
`| admit-card-worker | \`docker compose up -d --scale admit-card-worker=N --no-recreate\` | workers claim rows with \`FOR UPDATE SKIP LOCKED\`; limited by PostgreSQL write rate and MinIO throughput |
`| scoring-worker | \`--scale scoring-worker=N\` and \`SCORING_CONCURRENCY\` (broker prefetch) | one message per sheet; scoring is a unique-insert, so N workers never double-score |
`| allocation-worker | extra copies give failover only | a run is global; an advisory lock lets one write at a time |
`| API services | stateless: add replicas behind a load balancer | DB pool is \`connection_limit=10\` per instance - raise PgBouncer/pool before adding replicas |
`| outbox relay | runs inside every service and worker | \`SKIP LOCKED\` makes several relays safe |
`| PostgreSQL | vertical + read replica for result reads; later per-service databases | **single point of failure in the demo** |
`
`Kill/restart a single component (verified by scenario 4 for the admit-card worker): \`docker compose kill X\` then \`docker compose start X\`.
`
`## 3. Admit-card release (9 lakh cards)
`
`**Measured:** 3,000 cards with **one** worker at concurrency 1, batch 5 (deliberately slow settings), including one kill/restart:
`3,000 cards in 124.9 s ≈ **24 cards/s** [MEASURED, includes a ~10 s lease-expiry gap].
`
`**Extrapolation [ESTIMATE, unvalidated]:** 900,000 / 24 per s = 37,500 s ≈ 10.4 h for one worker; ~16 workers ≈ 40 min *if* PostgreSQL and
`MinIO keep up linearly - which has not been tested. PDF rendering is CPU-bound (PDFKit + QR), so one worker ≈ one core.
`
`**Allocation before it [MEASURED]:** persisting 7,200 seats took 53-100 s on first apply; an identical re-run took 1.1 s (diff finds nothing to
`write); 3,000 seats took 25 s. The pure algorithm itself handles 100,000 candidates in ~0.5 s (unit test), so **persistence, not the
`algorithm, is the cost**. At 9 lakh this is estimated in the **tens of minutes to hours** [ESTIMATE]; it needs batching of the inserts
`(already chunked at 5,000) and probably \`COPY\`. Run it at night, well before release.
`
`**Release plan**
`1. Freeze applications; run allocation (offline, one-off); verify \`/admin/invariants\` is \`ok\`.
`2. Scale admit-card-workers to the CPU available; watch \`GET /admin/admit-cards/summary?examId=\`.
`3. Open downloads only after READY ≥ 95%; candidates whose card is PENDING see their **queue position** (\`GET /me/admit-card\`), so the helpdesk question "where is my card?" is answered without support calls. Downloads are signed MinIO URLs, so the 9 lakh downloads in 48 h hit object storage, not the API.
`4. Individual reissues (photo change, manual) use priority 10 and overtake the bulk run (design; priority ordering is in the claim query, the photo-update path is **not** covered by a scenario).
`
`**What breaks first:** PostgreSQL write IOPS (every card is 2-3 row updates + an outbox row) and MinIO write throughput. Mitigation: more/faster disks, larger batch, MinIO distributed mode.
`
`## 4. Result day
`
`**Load shape [ESTIMATE]:** 20 lakh lookups in the first hour ≈ 556 req/s average; assume 3-5× at the opening minute ≈ 1,700-2,800 req/s.
`
`**Design (not load-tested):** a lookup is one primary-key read of the gate row + one candidate row, with the candidate row cached in Redis keyed by
`revision id (a new revision can never be served stale). Lookups touch only the \`eval\` schema, so **stopping the scoring workers does not affect them**
`(\`docker compose stop scoring-worker\`; the lookup path never calls them). Redis loss degrades to the database, not to errors.
`
`**Likely bottlenecks, in order [ESTIMATE]:**
`1. **Login, not lookup.** A candidate must log in to see a result, and passwords use scrypt (memory-hard, ~tens of ms CPU each on a server; ~1.8 s under load on the dev laptop [MEASURED during a test run]). 556 logins/s would need dozens of cores. Mitigations: sessions issued earlier (e.g. at admit-card download), a longer token lifetime on result day, a queue/waiting-room page, or a separate lightweight lookup by application number + date of birth (not built).
`2. PostgreSQL connections (pool of 10 per instance): put PgBouncer in front and add API replicas.
`3. A single Redis (fine for tens of thousands of ops/s, but a SPOF): use a replica with failover.
`4. **The publication minute:** all clients poll \`/results/status\` at the same second. Cache that response at the CDN for 1-2 s.
`
`**Still required before claiming capacity:** a k6 run against a staging copy. The assessment's scaled-down load test is **not done**.
`
`## 5. How queues drain, and what happens when things fail
`
`| Situation | Behaviour (design; * = exercised by a passing scenario) |
`|---|---|
`| Worker killed mid-job | admit cards*: lease expires (default 60 s, 10 s in tests), another worker re-claims; scoring: unacked message is redelivered, unique score row makes it idempotent |
`| Consumer throws | retry via TTL queues 1 s / 5 s / 30 s / 2 min, then \`<queue>.dlq\` (inspect in RabbitMQ UI :15672); poison messages go straight to the DLQ |
`| Duplicate / out-of-order event | inbox (\`eventId\` PK) + upserts; early \`payment.succeeded\` is retried until the application exists |
`| RabbitMQ down | writes still commit (outbox rows accumulate); services report \`/ready\` = down for rabbitmq; relay resumes and drains in order of creation |
`| Redis down | \`/ready\` reports it; limiter fails *open* for normal routes and *closed* for login/register; caches fall back to the DB |
`| MinIO down | admit-card jobs fail and return to PENDING (max 5 attempts, then FAILED so one bad card cannot block the run); reads of status/results unaffected |
`| PostgreSQL down | services unready; nothing is lost (broker keeps messages); the only SPOF in the demo |
`| Gateway timeout* | payment stays PENDING (never failed); reconciliation sweeper asks the gateway every 5 s for payments older than 60 s |
`| Backlog growth | \`GET :4001/:4002/:4003/metrics\` and RabbitMQ queue depths; scale workers, then check the DB |
`
`**Recovery runbook:** (1) \`docker compose ps\` - find the unhealthy component; (2) \`docker compose logs <svc> --tail 50\`; (3) \`docker compose start <svc>\`;
`(4) call \`/admin/invariants\` on each service - all must be \`ok\`; (5) for money: \`POST /admin/payments/reconcile\` (finance).
`
`## 6. How marks and money stay correct (why it is safe to restart anything)
`
`* **Money:** integer paise; one live fee payment per application (partial unique index); timeouts are PENDING not FAILED; callbacks are signed, deduplicated by gateway event id, and a terminal state is never flipped (conflicts are recorded and reconciled against the gateway); refunds are unique per payment and executed by a sweeper keyed on durable state.
`* **Marks:** a score is immutable and unique per (scoring run, sheet); the run freezes one key version per shift; normalisation and revisions are new rows; publication refuses unless every sheet is scored against the latest key; the visible result is a single \`ActiveResult\` pointer.
`* **Invariants are checkable on demand:** \`GET /admin/invariants\` on each service; the scenario runner calls them after every scenario.
`
`## 7. Monitoring and alerting (what exists, what to add)
`
`Exists: \`/health\`, \`/ready\` (per-dependency), \`/metrics\` (counters such as payments_succeeded_total, admitcards_ready_total, scan_sheets_*), structured JSON logs with a correlation id on every line, RabbitMQ management UI.
`Add before production (not built): Prometheus + Grafana scraping \`/metrics\` and RabbitMQ; alerts on
`* DLQ depth > 0 for 5 min; main queue age > 10 min; outbox backlog > 1,000 (\`outbox_backlog\` gauge helper exists);
`* \`/ready\` failing > 1 min; PostgreSQL connections > 80%; MinIO error rate;
`* payments with \`needsReconciliation\` > 0 for 15 min; any non-empty \`/admin/invariants\` violation;
`* result day: p95 latency > 500 ms, 5xx rate > 1%.
`
`## 8. Rough monthly cost [ESTIMATE - order of magnitude, list prices, not a quote]
`
`Assumptions: a small managed deployment in one region for an exam *cycle*; costs are dominated by result day and admit-card release, which are short.
`Always-on baseline (3 small API instances, 1 managed PostgreSQL with a replica, 1 Redis, 1 RabbitMQ, 50-100 GB object storage): roughly **USD 400-800 / month**.
`Burst capacity for the two peak events (≈16-32 worker vCPUs for a few hours; extra API replicas and a CDN for result day): roughly **USD 50-200 per event**.
`Notification vendor costs (SMS/WhatsApp for ~9 lakh messages) are **not estimated** - they depend on vendor contracts and the notification service is not built.
`Treat all of the above as planning guesses to be replaced by a real load test and a vendor quote.
`
`## 9. Known operational gaps
`
`No notification service/retry monitoring; no backups or restore drill; single PostgreSQL; per-service DB roles are written (\`prisma/sql/roles.sql\`) but not enabled in compose;
`no autoscaling; no TLS/ingress; demo secrets in \`.env.example\`; \`/admin/dev/*\` endpoints must stay disabled (\`ENABLE_DEV_ENDPOINTS=false\`) outside demos.
