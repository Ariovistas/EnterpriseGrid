# EnterpriseGrid

**Self-hosted maintenance, inspection and telemetry workspace for small facilities.**
EnterpriseGrid keeps an asset hierarchy, turns inspection checklists into typed and validated
forms, runs work orders from creation to approval, plans preventive work that survives month ends
and daylight-saving changes, and shows simulated sensor readings with advisory threshold alerts.
Technicians can keep working through a dropped connection and merge their draft when it comes back.
Every change is versioned and audited, and nothing in it can control equipment.

![CI](https://img.shields.io/badge/CI-GitHub_Actions-2088FF) ![Node 22](https://img.shields.io/badge/Node-22%2B-339933) ![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6) ![Angular 22](https://img.shields.io/badge/Angular-22-DD0031) ![Express 5](https://img.shields.io/badge/Express-5-lightgrey) ![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57) ![Tests 147](https://img.shields.io/badge/tests-147-brightgreen) ![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)

> **Version 1.0.0.** Built from the EnterpriseGrid design plan.
> All 18 plan capabilities are present at least in part; see [Plan coverage](#plan-coverage) for
> what is done and what is simplified. All sites, people and readings in this repository are
> fictional or simulated.

![Site overview](docs/screenshots/overview.png)

## Contents

- [Highlights](#highlights) · [Screenshots](#screenshots) · [Architecture](#architecture)
- [Quick start](#quick-start) · [Docker](#docker) · [Demo](#demo) · [Using the app](#using-the-app)
- [API](#api) · [Tests](#tests) · [Project layout](#project-layout) · [Plan coverage](#plan-coverage)
- [Docs](#docs) · [Security](#security) · [License](#license)

## Highlights

- **One validator in two places.** Inspection templates are JSON, compiled and hashed on publish.
  The Angular form imports the same `evaluate()` the server runs, so it shows live the exact errors
  the server enforces. Decimals are exact (`0.30` meets a `0.3` limit, `0.301` is not a 2-place value).
- **A strict work-order state machine.** `OPEN → ASSIGNED → IN_PROGRESS → SUBMITTED → APPROVED`, plus
  unassign, reopen and cancel with reasons. Every step writes an immutable event (database triggers
  refuse edits), an audit row and an outbox row. `If-Match` versions and `Idempotency-Key` replays
  make retries safe.
- **Offline drafts with a three-way merge.** A technician's draft is saved with `If-Match`. When two
  devices edit the same inspection, a `412` brings back the server copy, the merge keeps every
  non-conflicting change (and treats `3.1` and `3.10` as the same reading), and the form asks only
  about real conflicts.
- **A planner you can run twice.** Recurrence is computed from the anchor in the site's time zone:
  "monthly on the 31st" gives Jan 31, Feb 28, Mar 31, Apr 30; a 02:30 job in a spring-forward gap
  moves to 03:00. Occurrence keys make re-runs and two parallel planners create nothing twice. A new
  plan version cancels untouched future work and keeps anything already assigned.
- **No double booking.** Slots are half-open intervals checked across every site a technician works
  at; a clash at another site shows as "busy" without details, with free slots suggested.
- **Telemetry, read only.** Sources post batches with a bearer token; every sample is checked, and
  repeats are told apart from conflicts. Rollups are kept incrementally in dirty buckets and agree
  with a full recompute, also after late data. Charts draw min/mean/max bands and leave gaps as gaps.
- **Advisory alerts.** Threshold rules with dwell time, hysteresis and a maximum gap; when readings
  stop, an active alert becomes `UNKNOWN` rather than quietly clearing. Rules are versioned, and
  resolved episodes get a post-incident review.
- **Realtime with a safety net.** Server-sent events carry a cursor; a client that falls behind the
  journal floor is told to take a fresh snapshot instead of silently missing changes.
- **Reports you can reproduce.** Trend, compliance and coverage worked out "as of" any time. Exports
  run as background jobs, carry a SHA-256 digest, neutralize spreadsheet formulas and expire after 24 h.
- **Operations built in.** Schema migrations, a leased and fenced job queue, retention, consistent
  backups with a hashed manifest and tamper detection, diagnostics, a CLI, and an OpenAPI document
  that is checked against the router in the tests.
- **English and Hindi**, light and dark theme, keyboard-friendly forms.

## Screenshots

Taken from the running app with fictional data (`npm run screenshots`).

| | |
|---|---|
| ![Inspection form](docs/screenshots/order-inspection.png) **Inspection** with live checks for the assigned technician | ![Telemetry](docs/screenshots/telemetry.png) **Telemetry** with min/max bands, thresholds and alerts |
| ![Work orders](docs/screenshots/orders.png) **Work orders** with status, overdue and planner badges | ![Planner](docs/screenshots/planner.png) **Planner** with next dates previewed before saving a new version |
| ![Reports](docs/screenshots/reports.png) **Reports**: trend, definitions, coverage and exports | ![Admin](docs/screenshots/admin.png) **Admin**: health, members, backups and audit |
| ![Dark theme](docs/screenshots/telemetry-dark.png) **Dark theme** | ![Hindi](docs/screenshots/overview-hindi.png) **Hindi** interface |

More: [sign-in](docs/screenshots/signin.png), [assets](docs/screenshots/assets.png).

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser: Angular 22 (standalone, signals, zoneless)"]
    UI["Pages: overview, assets, work orders,<br/>inspection, planner, telemetry, reports, admin"]
    Draft["Offline draft<br/>(localStorage + 3-way merge)"]
    Stream["SSE client<br/>(cursor, backoff, reset)"]
  end
  Domain["src/domain (shared, no I/O)<br/>decimal · schema · workflow · recurrence<br/>intervals · telemetry · alerts · merge · stream · i18n"]
  subgraph Server["Node 22 + Express 5"]
    API["/api/v1 BFF<br/>session · CSRF · If-Match · Idempotency-Key<br/>problem+json · rate limit · feature flags"]
    Svc["Service layer<br/>roles per site · audit · outbox"]
    Worker["Job worker<br/>planner · rollups · retention · exports · pruning"]
  end
  DB[("SQLite (node:sqlite, WAL)<br/>assets · orders · events · drafts<br/>samples · buckets · alerts · jobs · audit")]
  Sim["Labeled simulator /<br/>sensor sources"] -- "POST /api/v1/ingest<br/>(bearer token)" --> API
  UI --> API
  Draft --> API
  API -- "events + snapshot" --> Stream
  UI -. imports .-> Domain
  Svc -. imports .-> Domain
  API --> Svc --> DB
  Worker --> DB
  CLI["CLI: migrate · seed · status<br/>backup · verify"] --> DB
```

The request path is thin: the HTTP layer parses headers and maps errors to `application/problem+json`;
every business rule lives in the service, which checks the caller's role at the site, runs in one
`BEGIN IMMEDIATE` transaction and writes an audit row plus an outbox row. The outbox feeds the event
journal that the SSE stream and snapshots read. Details: [docs/architecture.md](docs/architecture.md).

## Quick start

You need **Node.js 22.13 or newer** (the built-in `node:sqlite` module means no database to install).
No accounts, API keys or AI models.

```bash
npm ci                 # server dependencies
npm --prefix web ci    # Angular UI dependencies
npm run web:build      # build the UI into web/dist (served by the API at /)
npm start              # build the server, seed fictional data, serve http://127.0.0.1:8790
```

Or with make: `make install && make dev`. Open <http://127.0.0.1:8790> and pick a demo user (there
are no passwords; this stands in for the plan's single sign-on). Without a UI build, `/` falls back to
the original no-build page at `/classic/`.

For UI work, run the API with `npm start` and the Angular dev server with `npm --prefix web start`
(it proxies `/api` to port 8790).

Settings are environment variables; see [.env.example](.env.example). The main ones:

| Setting | Default | What it does |
|---|---|---|
| `PORT`, `HOST` | `8790`, `127.0.0.1` | Where to listen. Keep it local: the demo sign-in has no passwords. |
| `EG_DB` | `:memory:` | SQLite file to keep data, e.g. `./data/enterprisegrid.db` (folder is created) |
| `EG_BACKUP_DIR` | `./backups` | Where backups and manifests go |
| `EG_SEED_DAYS`, `EG_SEED_HOURS` | `21`, `24` | Fictional history created on first start |
| `EG_DISABLE_FEATURES` | (none) | e.g. `telemetry,reports`: those modules answer `503` and hide in the UI |
| `EG_SIMULATOR`, `EG_WORKER` | on | `off` stops the simulator or the in-process job worker |
| `EG_SESSION_TTL_MIN` | `480` | Sliding session idle timeout |

## Docker

```bash
docker compose up --build        # http://localhost:8790, data kept in the grid-data volume
# or
docker build -t enterprisegrid . && docker run -p 8790:8790 -v grid-data:/data enterprisegrid
```

The image is multi-stage (Angular build, server build, slim runtime), runs as a non-root user, keeps
its database and backups in `/data`, and has a health check on `/api/v1/health`.

## Demo

`npm run demo` plays the plan's scenarios on a virtual clock against an in-memory database, in 18
sections. Abridged:

```text
5. First slice, step 4: technician submits the inspection
  first try refused (422):
    leak_rate: This field is required.
    notes: Vibration is 7.10 mm/s or more: describe what you found.
  submitted -> SUBMITTED; retry with the same Idempotency-Key replayed=true, no second submission

7. Preventive planner: idempotent, calendar-correct, DST-aware
  RVB weekly plan, run again right after the first: created 0, already there 14
  NGD "monthly on the 31st": 2027-01-31, 2027-02-28, 2027-03-31, 2027-04-30
  daily 02:30 Berlin around spring forward: 03-27 02:30 | 03-28 03:00 [gap_shifted] | 03-29 02:30

8. Simulated telemetry and an advisory alert (P-101 vibration)
  ingest 100 samples; resend 5: duplicate 5; same id with a new value: conflict 1
  sensor goes quiet for 40 s (max gap 30 s): ACTIVE, condition UNKNOWN, acknowledged false
  Meera acknowledges: ACTIVE, condition UNKNOWN, acknowledged true (an ack never clears the condition)

10. Offline inspection draft and a three-way merge
  tablet saves its offline copy over v1: 412 version_conflict (the draft changed on the server; merge first)
  merge: vibration "3.1" vs "3.10" is the same decimal, not a conflict
  Meera keeps her tablet values for conflicts -> draft v3

11. Plan versions: change the weekly time, see the next dates first
  plan is now v2; 12 future unassigned order(s) from v1 canceled ("replaced by plan version 2"), assigned work kept

13. Rollups: incremental buckets agree with a full recompute, also after late data
  a late reading arrives inside the old dropout: 2 bucket(s) marked dirty, rebuilt 2; still equal: true

14. Snapshot + cursor, and a reset when a client falls too far behind
  journal pruned up to 68; a client at cursor 62 gets: reset (take a new snapshot; status resync)

15. Trend and a reproducible export
  export enterprisegrid-orders-….csv: 28 rows, sha256 899558169caba3c4..., recomputed hash matches: true
  download after 24 hours: 410 expired (this export has expired; request a new one)

16. Backup and verify
  a copy with one edited history row: ok=false; work_event: row content differs from the manifest

17. Background jobs: a lost lease cannot finish the job
  worker A leased the job with fence 1; after its lease ran out worker B took it with fence 2
  A tries to complete: false; B completes: true
```

## Using the app

| User | Role | Try this |
|---|---|---|
| Ravi | Manager, Riverbend | Create and assign work (with slot suggestions), approve, edit the weekly plan, review alerts, export a report |
| Meera | Technician, Riverbend and Northgate | Open "Condition check (today)", fill the inspection, save a draft, go offline and back |
| Tomas | Technician, Riverbend | A second technician for scheduling clashes |
| Dev | Viewer, Riverbend | Everything read-only |
| Lena | Manager, Northgate | Sees Northgate only (Riverbend answers 404) |
| Asha | Admin, both sites | Members and roles, diagnostics, backups and verify, audit log |

The labeled simulator adds P-101 readings every 10 seconds. On **Telemetry**, a manager can start a
simulated vibration fault; after the 60 s dwell the high-vibration alert opens, and every open tab
updates through the event stream.

To post readings yourself, use the source token printed at start-up:

```bash
curl -s http://127.0.0.1:8790/api/v1/ingest \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"samples":[{"sampleId":"my-1","sourceSeq":1,"channelId":"p101-vib","unit":"mm/s",
       "eventAt":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","value":"3.250"}]}'
```

The CLI works on a database file: `npm run cli -- status --db ./data/enterprisegrid.db`
(commands: `migrate`, `seed`, `status`, `backup`, `verify <file>`). See [docs/operations.md](docs/operations.md).

## API

62 operations under `/api/v1` (`/api` is kept as an alias), described in
[docs/openapi.json](docs/openapi.json) and served at `/api/v1/openapi.json`. Conventions: cookie
session plus an `X-EG-CSRF: 1` header on writes, `If-Match` on every change (`428` if missing,
`412` with the current copy if stale), `Idempotency-Key` on actions, signed keyset cursors for long
lists, and `application/problem+json` errors with a stable `code`. Overview: [docs/api.md](docs/api.md).

## Tests

```bash
npm run lint      # ESLint (typescript-eslint)
npm test          # 147 tests (node:test)
make check        # lint + tests + Angular build, as CI does
```

Several suites are property-style: thousands of random inspections, schedules, slot checks and alert
traces compared with simple oracles.

| Suite | Tests | What it checks |
|---|---:|---|
| `schema`, `decimal` | 9 | Template compiler errors, canonical hash, missing vs false/0, hidden fields, exact decimals, 3,000 random inspections vs a separate evaluator |
| `workflow`, `service`, `api` | 13 | Every status × action × role combination, the first slice end to end, site isolation, If-Match, idempotency, cross-site booking privacy, two planners on one file |
| `recurrence`, `intervals` | 8 | 3,000+ occurrences across time zones vs a minute-by-minute oracle, DST gap and fold, 2,000 slot checks vs a pairwise oracle |
| `telemetry`, `telemetry-summary`, `alerts`, `rollups` | 24 | Sample checks, dirty-bucket rollups vs recompute (with late data), freshness, dwell, hysteresis, gaps, 500 random traces |
| `drafts`, `merge` | 27 | Draft If-Match, 412 with the server copy, assignee rules, size limits, template changes, submit and reopen, three-way merge cases |
| `versions` | 8 | Rule and plan versions, alert review rules, plan preview, future work replanned |
| `analytics` | 10 | Due and on-time definitions, as-of replay, N/A, CSV safety, stable digests, 24 h expiry, export job |
| `jobs`, `migrations-stream`, `stream-i18n` | 28 | Leases and fencing, retries, migration v1 → v2, snapshot cursor and reset, journal pruning, worker tick, i18n keys and formatting |
| `admin`, `cli` | 6 | Membership rules (last admin), diagnostics, backup, verify and tamper detection, CLI exit codes |
| `api-v1`, `spa-seed` | 14 | problem+json, CSRF, rate limit, sliding sessions, feature 503, signed paging, exports over HTTP, OpenAPI matches the router, SPA serving and CSP, showcase seed |

## Project layout

```text
src/domain/      shared rules with no I/O (also served to the browser): decimal, schema compiler and
                 evaluator, workflow, time and recurrence, intervals, telemetry, alerts, merge, stream, i18n
src/server/      db.ts (schema + migrations), service.ts, jobs.ts, worker.ts, rollups.ts, drafts.ts,
                 streaming.ts, rules.ts, plans.ts, analytics.ts, admin.ts, paging.ts, app.ts, seed.ts, main.ts
src/cli.ts       operations CLI           src/demo.ts       scripted walkthrough
src/tools/       OpenAPI generator         test/             node:test suites
web/             Angular 22 app (core/ services, pages/, charts)
public/          the original no-build UI, served at /classic/
scripts/         screenshots.py (Qt WebEngine, no browser download needed)
docs/            architecture, API, operations, metrics, i18n, OpenAPI, screenshots
```

## Plan coverage

| # | Capability | Status in 1.0.0 |
|---|---|---|
| C01 | Shell, navigation and context | Done: Angular shell, site switcher, deep links, guarded lazy routes |
| C02 | Federated feature deployment | Simplified: modules can be switched off (503 + hidden in UI); no separate remote bundles |
| C03 | Identity and site membership | Done with a stand-in sign-in: roles per site, sliding sessions, member admin, last-admin guard |
| C04 | Asset inventory and hierarchy | Done: hierarchy, case-insensitive codes, loop and archive checks |
| C05 | Inspection schema compiler and forms | Done: compiler, hash, shared evaluator, live form |
| C06 | Work-order lifecycle and evidence | Done: state machine, immutable events, reopen with history; photo uploads not included |
| C07 | Preventive maintenance planner | Done: anchor recurrence, DST, idempotent runs, plan versions with preview |
| C08 | Assignment and maintenance calendar | Done: cross-site conflicts, suggestions, calendar list |
| C09 | Telemetry ingestion and simulator | Done: token ingest, checks, labeled simulator with a fault switch |
| C10 | Time-series aggregation and freshness | Done: dirty-bucket rollups, retention, auto resolution, freshness |
| C11 | Realtime stream reconciliation | Done: SSE with cursor, snapshot, journal floor and reset |
| C12 | Operational threshold alerts | Done: dwell, hysteresis, gaps, ack, rule versions, review |
| C13 | Offline inspection drafts and conflict merge | Done: server drafts with If-Match, local copy, three-way merge UI (localStorage, not IndexedDB) |
| C14 | Operational analytics and export | Done: as-of trend and compliance, coverage, export jobs with digest and expiry |
| C15 | Angular component system and complex grids | Partly: shared charts, tables and forms; no virtual-scroll grid |
| C16 | Internationalization and time/unit display | Done for English and Hindi (Hindi needs a native review) |
| C17 | Audit, diagnostics and data lifecycle | Done: audit log, diagnostics, retention, backups with tamper check |
| C18 | Packaging, migration and release | Done: migrations, Dockerfile, compose, CI, CLI; no SBOM or signed releases |

What the full plan adds beyond this: Keycloak/OIDC, PostgreSQL with exclusion constraints and
partitions, module-federation remotes, IndexedDB, real sensor adapters, Playwright and axe browser
suites, SBOM and release signing.

## Docs

- [Architecture](docs/architecture.md): layers, data rules, time, alerts, jobs, streaming
- [API](docs/api.md): conventions, errors, paging, main routes
- [Operations](docs/operations.md): configuration, CLI, backups and restore, migrations, Docker
- [Metrics and definitions](docs/metrics.md): what "due", "on time" and "compliance" mean
- [Internationalization](docs/i18n.md): adding a language, time zones and units
- [CHANGELOG](CHANGELOG.md) · [SECURITY](SECURITY.md)

## Security

Telemetry here is simulated and advisory. EnterpriseGrid never sends commands to equipment, and an
alert is a prompt for a person to look, not a safety system. The demo sign-in has no passwords, so
keep the server on your own machine. See [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).

---

Part of [my software portfolio](https://ariovistas.github.io): projects across AI, security, cloud, DevOps, backend and web.
