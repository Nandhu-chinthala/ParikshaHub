# ParikshaHub — Phase 0 Plan

_Status: proposal. Nothing below is implemented yet._

## 1. Environment (inspected 2026-12-05)

| Item | Result |
|---|---|
| Repo | `Nandhu-chinthala/ParikshaHub`, branch `main`, 1 commit, README is a stub, tree clean |
| OS | Windows 11 Home |
| Node / npm | v22.18.0 / 10.9.3 (OK). pnpm also present |
| Docker / Compose / Podman | **NOT INSTALLED** |
| WSL | `wsl.exe` present (distro/WSL2 state not verified) |
| psql / redis / rabbitmq locally | not installed |
| RAM | ~8 GB total, ~1 GB free at inspection time |
| Disk | ~200 GB free on D: |

**Consequence:** PostgreSQL, Redis, RabbitMQ and MinIO cannot run yet. Until Docker is installed I can write code, configs and
type-check, but I cannot honestly claim any integration test, scenario or load test has passed.
Docker Desktop (WSL2 backend) plus 4 infra containers + 3 services + 5 workers + 5 simulators is tight on 8 GB;
Compose will use Compose *profiles* (`infra`, `core`, `workers`, `sims`) and Node processes will share one base image.

## 2. Proposed folder structure

```
apps/
  frontend/                 React + Vite
  application-service/      candidates, applications, payments, refunds
  examination-service/      exams, centres, allocation API, admit cards, attendance, scan ingest API
  evaluation-service/       answer keys, objections, scoring, normalisation, results, publication
workers/
  allocation-worker/  admit-card-worker/  scanning-worker/  scoring-worker/  notification-worker/
simulators/
  payment-gateway/  sms-vendor/  whatsapp-vendor/  scanning-hub/  department-endpoint/
packages/
  shared/  event-contracts/  database/  observability/
tests/  unit/ integration/ scenarios/ property/ load/
prisma/   (one schema, multi-schema: app / exam / eval / notify)
docs/     solution.md operations.md events.md openapi.yaml decisions/ plan.md
docker-compose.yml  README.md  .env.example
```
Workspaces: npm workspaces (already installed, no extra tool). Deviation from the brief: none yet.

## 3. Architecture

```
                 ┌────────────┐   HTTP/JWT
   Browser ────► │  Frontend  │ ──────────────┐
                 └────────────┘               ▼
 ┌─────────────────┐   ┌──────────────────┐  ┌───────────────────┐
 │ application-svc │   │ examination-svc  │  │ evaluation-svc    │
 │ schema: app     │   │ schema: exam     │  │ schema: eval      │
 │ + outbox        │   │ + outbox/inbox   │  │ + outbox/inbox    │
 └───────┬─────────┘   └────────┬─────────┘  └─────────┬─────────┘
         │ outbox relay         │                      │
         ▼                      ▼                      ▼
 ╔════════════════════ RabbitMQ (topic exchange, durable queues, DLQ, retry queues) ═══════╗
 ╚═══╤══════════╤════════════╤═════════════╤═══════════════╤═══════════════════════════════╝
     ▼          ▼            ▼             ▼               ▼
 allocation  admit-card   scanning      scoring       notification
 worker      worker       worker        worker        worker ──► SMS / WhatsApp / Dept simulators
     │          │            │             │
     └─ PostgreSQL (one cluster, 4 schemas, one DB role per schema) ─ Redis (rate limit, locks, cache) ─ MinIO (PDFs, sheet images, photos)
 Payment gateway sim ──signed webhook──► application-svc      Scanning hub sim ──chunks──► examination-svc
```

**Why these boundaries (simple version):** things that change together and need one transaction live together.
Payment and application must commit atomically (never charge twice) → one service. Allocation, seats, admit cards and
attendance all revolve around centre capacity → one service. Scores, keys, objections, normalisation and results form one
versioned chain → one service. Notifications are slow, flaky, and external → isolated workers so they can never block the others.

## 4. Database ownership plan

One PostgreSQL cluster, one Prisma schema file using `multiSchema`, four PG schemas. Each service connects with its own
DB role granted privileges **only** on its schema (this is the real enforcement, not convention).

| Schema | Owner | Tables (from the brief) |
|---|---|---|
| `app` | application-service | User, Role, Permission, CandidateProfile, CandidatePhoto, Application, ApplicationStatus, Payment, PaymentCallback, Refund, IdempotencyRecord, Department, EventOutbox, EventInbox |
| `exam` | examination-service (+ allocation/admit-card/scanning workers) | Exam, District, Centre, CentreShiftCapacity, DistrictPreference, CandidateAllocation, AccessibilityRequirement, AdmitCard, AdmitCardVersion, Attendance, ScanBatch, ScanUploadChunk, AnswerSheet, SheetImage, SheetReview, ProcessingStatus, outbox/inbox |
| `eval` | evaluation-service (+ scoring worker) | AnswerKey, AnswerKeyVersion, AnswerKeyQuestion, Objection, ObjectionDecision, Score, ScoreVersion, NormalisationVersion, ShiftStatistics, MeritList, MeritListRevision, CandidateResult, PublicationSchedule, PublicationRevision, outbox/inbox |
| `notify` | notification-worker | Notification, NotificationAttempt, NotificationDeliveryReceipt, DepartmentEndpoint, DepartmentDelivery, outbox/inbox |

Cross-service data is copied by event into small local projections (e.g. eval keeps a `CandidateSnapshot`), never joined.
Outbox/inbox tables exist per schema (the brief lists one `EventOutbox/EventInbox`; per-schema is needed so the outbox
insert is in the same transaction as the business write — documented deviation).

## 5. First five minimum-level scenarios

1. **#1 Payment timeout + duplicate success callbacks** — one charge, one `PAID`, timeout never = failure.
2. **#2 Large deterministic allocation** — N candidates, run twice, byte-identical, capacity never exceeded.
3. **#4 Admit-card worker killed mid-run** — kill -9, restart, exactly one current card per candidate.
4. **#7 Interrupted + duplicate scan upload** — resume chunks, re-upload same batch, no duplicate sheets.
5. **#10 Revised answer key** — new version → rescore → new normalisation → new result revision, old data untouched.

## 6. Implementation order & rationale

Foundation (events/outbox/inbox are used by everything) → Payments (smallest full vertical slice, proves the pattern) →
Allocation → Admit cards → Scanning → Evaluation → Results → Notifications → Frontend → Verification.
Backend before UI, per the brief. Each phase ends with a test report before the next starts.

## 7. Phase checklist

Legend: ⬜ not started · 🟨 in progress · ✅ done **and tested** · ⚠️ done, unverified

- ⬜ **Phase 0** Inspection — ✅ inspection done; ⬜ Docker missing (blocker)
- ⬜ **Phase 1** Foundation: workspaces, tsconfig strict, compose, Prisma multi-schema + migrations, pino + health, event-contracts, outbox relay + inbox consumer helper, 3 services, first integration test
- ⬜ **Phase 2** Payments + gateway simulator + scenario #1
- ⬜ **Phase 3** Allocation + property tests + scenario #2 (+ #3)
- ⬜ **Phase 4** Admit cards + QR + crash recovery (#4, #5)
- ⬜ **Phase 5** Scanning (#7, #16)
- ⬜ **Phase 6** Evaluation: keys, objections, scoring, rescoring, normalisation (#10, #9, #11)
- ⬜ **Phase 7** Results, read model, publication gate (#12, #14, #18)
- ⬜ **Phase 8** Notifications (#13), department delivery
- ⬜ **Phase 9** Frontend
- ⬜ **Phase 10** Full verification, load test, docs, deployment

## 8. Key early decisions (to be recorded as ADRs)

- **Money:** integer paise in DB (`BigInt`/`Int`), never floats. Fee = 50000 paise, objection fee = 10000.
- **Scores:** Prisma `Decimal` + `decimal.js`; −0.25 per wrong answer is exact in decimal.
- **Zero std-dev in a shift:** normalised = overall_mean (document), flagged in `ShiftStatistics`.
- **Allocation:** greedy by (preference rank, submittedAt, applicationId) with accessibility-first constrained pass; deterministic, no randomness.
- **Publication gate:** single `active_revision_id` row read inside the same query as the result lookup.
- **Clock:** injectable `Clock` interface everywhere time matters.
