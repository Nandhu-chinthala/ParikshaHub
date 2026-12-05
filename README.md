# ParikshaHub

Examination platform for the (fictional) Saptagiri State Recruitment Board: applications and fees, centre allocation, admit
cards, answer-sheet scanning, scoring with versioned answer keys, and numbered result revisions.
Built for the Algohire take-home assessment (minimum level: scenarios 1, 2, 4, 7, 10).

* Live URL: _not deployed yet_  ·  Video: _not recorded yet_
* **Read first:** [docs/solution.md](docs/solution.md) (requirements, decisions, scenario table, limitations) · [docs/events.md](docs/events.md) · [docs/operations.md](docs/operations.md) · [docs/openapi.yaml](docs/openapi.yaml) · [docs/plan.md](docs/plan.md)

## Honest status

| Area | State |
|---|---|
| Business rules as pure functions (payment state machine, allocation, scoring, normalisation, merit) | **Unit + property tested** |
| Event contracts, auth/RBAC, signatures, upload validation, API guards, gateway simulator | **Tested** |
| 3 services + 3 workers + 2 simulators + outbox/inbox + RabbitMQ + migrations + compose | **Run for real in Docker**; all containers healthy |
| Scenario runner: scenarios 1, 2, 4, 7, 10 | **All five PASSED** on the live stack (see `docs/solution.md` §7, §9 for sizes, seeds and the bugs found) |
| Notifications, department delivery, k6 load test, public deployment, OpenAPI | **Not built** |

Passing means `npm run scenario` printed PASS for that seed and size on the author's laptop. Not run: scenarios 3, 5, 6, 8, 9, 11-18, any load test, 9-lakh scale.

## Prerequisites
Docker (Compose v2) to run the platform. Node 22 + npm 10 only for the checks below and the scenario runner.

## One-command start
```bash
cp .env.example .env
docker compose up -d --build        # PostgreSQL, Redis, RabbitMQ, MinIO, migrations+seed, 3 services, 3 workers, gateway simulator, frontend
```
UI http://localhost:8080 · API ports 4001 (application) 4002 (examination) 4003 (evaluation) · RabbitMQ UI http://localhost:15672 · MinIO console http://localhost:9001

## Demo logins (password `Demo-Passw0rd!x`, from `SEED_PASSWORD`)
| Role | Login |
|---|---|
| Candidate / candidate with fee waiver | `candidate@demo.local` / `waiver@demo.local` |
| Examination administrator | `exam@demo.local` |
| Finance administrator | `finance@demo.local` |
| Scanning operator | `scan@demo.local` |
| Evaluator | `evaluator@demo.local` |
| Controller of examinations | `controller@demo.local` |
| Department officer | `dept@demo.local` |
| System administrator | `admin@demo.local` |

## Tests and scenarios
```bash
npm install && npm run build
npm run typecheck && npm test               # no Docker needed: unit, property-based, API-guard, simulator tests

npm run scenario -- list                    # the five scenarios
npm run scenario -- setup-demo              # creates a demo exam via the examination service
npm run scenario -- run all --seed 42       # needs the running stack; exit 0 = all passed, 1 = failure, 2 = stack not reachable
npm run scenario -- run 4 --cards 1500      # kills the admit-card worker mid-run (docker compose kill) and restarts it
npm run scenario -- run 2,7,10 --seed 7
npm run test:integration                    # HTTP integration test of payments (reports BLOCKED if the stack is down)
```
Scenario 4 kills a container, so run it where `docker compose` works from the repo root (override with `WORKER_KILL_CMD`/`WORKER_START_CMD`).
For a clear "kill halfway" use `ADMIT_CONCURRENCY=1 ADMIT_LEASE_SECONDS=10` in `.env`. Results of the last run: `tests/scenarios/last-run.json`.

## Scale or stop a single component
```bash
docker compose up -d --scale admit-card-worker=4 --no-recreate
docker compose up -d --scale scoring-worker=3 --no-recreate
docker compose kill allocation-worker && docker compose start allocation-worker
docker compose stop redis            # /ready of the services reports it; cached reads fall back to PostgreSQL
```

## Layout
```
apps/application-service   identity, applications, payments, refunds          (schema app)
apps/examination-service   exams/centres, allocation, admit cards, scans       (schema exam)
apps/evaluation-service    keys, objections, scoring workflow, results         (schema eval)
workers/{allocation,admit-card,scoring}-worker
simulators/{payment-gateway,scanning-hub}
packages/{domain,event-contracts,database,platform,shared}
prisma/ (schema + migration SQL + constraints.sql + roles.sql)   tests/{scenarios,integration}   docs/
```

## Known limitations
See `docs/solution.md` §8. Most important: the distributed system has not been run end-to-end yet; no notification service; no load test; not deployed.
