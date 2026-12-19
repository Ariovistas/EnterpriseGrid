# Architecture

EnterpriseGrid is one Node process (API, background worker, labeled simulator) in front of one
SQLite database, plus an Angular single-page app. The shared rules in `src/domain` run on both sides.

## Layers

| Layer | Where | Job |
|---|---|---|
| Domain | `src/domain/*` | Pure functions, no I/O: decimals, template compiler and evaluator, work-order state machine, time zones and recurrence, slot intervals, telemetry checks and buckets, alert state machine, three-way merge, stream cursor logic, i18n. The Angular app imports these files directly (its `tsconfig.app.json` includes `../src/domain`), and the classic UI loads the compiled copies from `/lib`. |
| Service | `src/server/service.ts` and its helpers | Every business operation. Each checks the caller's role at the site, runs in a `BEGIN IMMEDIATE` transaction, and writes an audit row and an outbox (journal) row with a per-site sequence. |
| HTTP | `src/server/app.ts` | Session cookie, CSRF header, `If-Match`, `Idempotency-Key`, rate limits, feature switches, `application/problem+json` errors, SSE stream, static UI with a strict CSP. |
| Worker | `src/server/worker.ts`, `jobs.ts` | A leased, fenced job queue: planner, rollups, retention, journal pruning, export rendering and housekeeping. |
| UI | `web/` | Angular 22, standalone components, signals, zoneless change detection, lazy routes per area. |

## Data rules that matter

| Rule | Enforced by |
|---|---|
| Work events can't be edited or deleted | SQLite triggers on `work_event` |
| One order per plan occurrence | Key `(plan_id, plan_version, local_key)` on `occurrence` |
| One sample per source sample id | Key `(source_id, sample_id)` plus a content hash (duplicate vs conflict) |
| Asset codes unique per site, any case | Unique `(site_id, code_norm)` with NFKC + lower case |
| Template versions immutable | Unique `(site_id, key, version)`; publishing the same hash is a no-op |
| Stale edits refused | `UPDATE ... WHERE version = ?` behind an `If-Match` check |
| A finished job can't be finished by an old worker | Completion requires the current `fence` |

## Schema migrations

`db.ts` keeps an ordered list of migrations and records each applied one in `schema_migration`.
`openDb()` applies what is missing, each in its own transaction. Diagnostics and `cli status` show
the database's version next to the version the code expects. Version 2 added drafts,
rule and plan versions, stored rollups, the job queue, exports and backups. The tests open a real
version-1 file and migrate it.

## Time

Times are stored as UTC milliseconds; each site has an IANA zone. Recurrence is computed from the
plan's anchor date and local time in that zone with `Intl` only: a time inside a spring-forward gap
moves to the first valid instant (`gap_shifted`), a repeated time in the fall-back hour takes the
earlier instant (`fold_earlier`). The occurrence key is the intended local time, so re-running the
planner, or two planners at once, find the same keys.

A new plan version previews its next dates first. Saving it cancels future occurrences of the old
version that nobody has touched yet and leaves assigned or started work alone.

## Telemetry and rollups

Ingest checks unit, channel ownership, timestamps, retention and clock skew per sample. Each accepted
sample marks its 1-minute and 1-hour buckets dirty; the rollup job rebuilds dirty buckets, so late data
corrects history. A test compares stored buckets with a full recompute after random late arrivals.
Retention deletes raw samples only in whole hours that are older than the window and have no dirty
buckets left, so hourly aggregates outlive raw data. Series queries pick raw, minute or hour data
from the range (`resolution=auto`) and say which they used.

## Alerts

`src/domain/alerts.ts` is a small state machine (NORMAL → PENDING → ACTIVE) fed readings in event
time; each episode is stored as ACTIVE and later RESOLVED. Dwell time must pass before an alert opens; it clears only below the separate clear
level. A gap longer than the rule's maximum marks an active alert's condition `UNKNOWN`. Rules are
versioned; an episode stays on the version that opened it, and a manager can close a resolved episode
with a review note. Acknowledging never clears anything.

## Realtime stream

Every change adds a journal row with a per-site sequence. `GET /sites/{site}/snapshot` returns the
current state and the cursor it reflects; `GET /sites/{site}/stream` (SSE) sends later rows. The
client (`src/domain/stream.ts`) applies rows in order, ignores repeats and reconnects with backoff.
Pruning keeps at least the newest rows per site and records a floor; a client whose cursor is below
the floor gets a `reset` and takes a new snapshot, so it can never silently miss a change.

## Offline drafts and merge

A draft is stored per order (written by its assigned technician) with its own version. The UI keeps a local copy when the
"keep drafts on this device" box is on. Saving with a stale version returns `412` with the server's
copy; `src/domain/merge.ts` merges base, local and server field by field (exact decimal comparison,
so `3.1` equals `3.10`), and the form lists only true conflicts for the technician to resolve. A
template change since the draft started is refused with `409 template_changed`.

## Jobs

States: `PENDING → LEASED → SUCCEEDED`, or `RETRY_WAIT` with backoff and `FAILED` after the maximum
attempts, or `CANCELED`. A lease has an expiry and a fence number that grows on every lease; a worker
whose lease ran out can't complete the job. Singleton kinds (planner per site, rollup, retention,
journal pruning, housekeeping) are never queued twice.

## Moving toward the full plan

The service maps one to one onto the plan's BFF routes. Moving to PostgreSQL means porting `db.ts`
and adding an exclusion constraint for assignment slots; the domain code doesn't change. The Angular
pages are already split by area along the plan's remote boundaries, so each could become a federated
remote.
