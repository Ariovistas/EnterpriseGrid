# Operations

## Configuration

All settings are environment variables; [.env.example](../.env.example) lists them with example
values. `node --env-file=.env` or `docker compose` (which reads `.env` if present) load the file.

| Variable | Default | Notes |
|---|---|---|
| `PORT`, `HOST` | `8790`, `127.0.0.1` | The Docker image sets `HOST=0.0.0.0`. |
| `EG_DB` | `:memory:` | A path keeps data; its folder is created. SQLite runs in WAL mode with a busy timeout. |
| `EG_BACKUP_DIR` | `./backups` | Backup files and manifests. |
| `EG_SEED_DAYS`, `EG_SEED_HOURS` | `21`, `24` | History the showcase seed creates in an empty database. |
| `EG_SIM_TOKEN` | printed at first start | Source token to use with a kept database (tokens are stored only as hashes). |
| `EG_SIMULATOR`, `EG_WORKER` | on | `off` turns off the labeled simulator or the in-process worker. |
| `EG_DISABLE_FEATURES` | none | Comma list of `maintenance`, `telemetry`, `reports`, `admin`. |
| `EG_SESSION_TTL_MIN` | `480` | Sliding idle timeout. |
| `EG_CURSOR_KEY` | random per start | Key for signing list cursors; set it to keep cursors valid across restarts. |

## Command line

Build first (`npm run build`), then:

```bash
npm run cli -- migrate --db ./data/enterprisegrid.db   # apply pending migrations, print the version
npm run cli -- seed    --db ./data/enterprisegrid.db   # fictional sites into an empty database
npm run cli -- status  --db ./data/enterprisegrid.db   # version, row counts, job queue, recent failures
npm run cli -- backup  --db ./data/enterprisegrid.db --dir ./backups
npm run cli -- verify  ./backups/bak_<stamp>.db        # exit 1 if anything differs
```

Exit codes: `0` success, `1` a check failed, `2` usage error.

## Backups and restore

A backup is `VACUUM INTO`, a consistent copy taken while the server runs, plus a manifest with the
file's SHA-256 and, for each record table (sites, users, assets, orders, events, submissions, plans,
samples, aggregates, rules, alerts, audit), its row count and a hash over its rows in key order.
The job queue and event journal are operational and not hashed.

`verify` (or **Admin → Backups → Verify**) recomputes both and lists every difference, for example
`file hash does not match the manifest` and `work_event: row content differs from the manifest`.
A missing file is reported as `410 backup_missing`.

To restore: stop the server, verify the backup, copy it over the database file (remove any
`-wal` and `-shm` files next to it), start the server, and check **Admin → System health**.

## Background jobs

The worker runs inside the server every 5 seconds (`EG_WORKER=off` to stop it). It queues and runs:

| Job | Every | What it does |
|---|---|---|
| `planner` | 10 min per site | Creates due occurrences of enabled plans (idempotent) |
| `rollup` | 15 s | Rebuilds dirty minute and hour buckets |
| `retention` | 1 h | Deletes raw samples past the retention window in fully rebuilt hours |
| `journal_prune` | 1 h | Drops journal rows older than a day, keeping the newest 1,000 per site |
| `housekeeping` | 1 h | Expires exports after 24 h and prunes old finished jobs |
| `export` | on request | Renders a requested CSV export |

Jobs are leased with a fence number; a crashed worker's lease expires and another worker takes over.
Failures retry with backoff and end as `FAILED` after the last attempt; **Admin → System health**
and `cli status` show the queue and recent failures.

## Migrations

`openDb()` applies missing migrations on start; `cli migrate` does the same without starting the
server. Each migration runs in its own transaction and is recorded in `schema_migration`.

## Docker

```bash
docker compose up --build -d     # builds the UI and server, starts on :8790, data in volume grid-data
docker compose logs -f
docker compose exec enterprisegrid node dist/src/cli.js backup --db /data/enterprisegrid.db --dir /data/backups
```

The container runs as user `grid` (uid 10001) and checks `/api/v1/health` every 30 seconds.

## Health and diagnostics

- `GET /api/v1/health`: status and row counts, no sign-in needed.
- **Admin → System health** (`GET /sites/{site}/diagnostics`): schema version, storage, job queue
  age, stream lag and journal floor, dirty rollup buckets, planner lag.
