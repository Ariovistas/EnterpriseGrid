# Changelog

All notable changes to EnterpriseGrid. The format follows [Keep a Changelog](https://keepachangelog.com/),
and versions follow [Semantic Versioning](https://semver.org/).

## 1.0.0 (2026-12-18)

A large build-out of the design plan, from 9 to all 18 capabilities in some form.

### Added
- **Angular 22 web app** (`web/`): standalone components, signals, zoneless change detection, lazy
  routes. Pages for overview, assets, work orders, inspection, planner, telemetry, reports and admin;
  site switcher, light and dark theme, English and Hindi. The 0.1 page stays at `/classic/`.
- **Offline inspection drafts** with `If-Match`, a local copy, and a three-way merge that asks only
  about real conflicts (C13).
- **Plan versions** with a preview of the next dates; a new version replans untouched future work
  and keeps assigned work (C07).
- **Alert rule versions** and post-incident review of resolved episodes (C12).
- **Stored rollups** (minute and hour) kept current through dirty buckets, plus raw-data retention (C10).
- **Snapshot + cursor streaming** with a pruned journal, a floor and a `reset` for clients that fall
  behind (C11).
- **Trend, compliance and coverage analytics** as of any time; export jobs with a digest, a row cap
  and 24-hour expiry (C14).
- **Administration**: members and roles with a last-admin guard, diagnostics, backups with hashed
  manifests and tamper detection (C03, C17).
- **Leased and fenced job queue** and an in-process worker for planner, rollups, retention, journal
  pruning, exports and housekeeping.
- **Schema migrations** (v1 → v2) and a CLI: `migrate`, `seed`, `status`, `backup`, `verify` (C18).
- **API v1**: `/api/v1` with `/api` as alias, `application/problem+json` errors, rate limits, sliding
  sessions, module switches with `503`, signed keyset paging, and a generated OpenAPI document checked
  against the router (C02, C03).
- Showcase seed with three weeks of fictional history and work in progress today.
- Dockerfile (multi-stage, non-root, health check), `compose.yaml`, `.env.example`, Makefile.
- GitHub Actions CI: lint, tests and demo on Node 22 and 24, OpenAPI drift check, CLI smoke test,
  Angular build, Docker build and health check.
- ESLint (typescript-eslint). Screenshot script using Qt WebEngine.
- Docs: architecture, API, operations, metrics and definitions, i18n.
- Tests: from 41 to 147.

### Changed
- The demo grew from 9 to 18 sections.
- `openDb()` creates the folder for a database file.

## 0.1.0-beta (2026-12-17)

First beta of the EnterpriseGrid plan: asset hierarchy, inspection template compiler and
shared validator, work order lifecycle with audit, If-Match and idempotency, preventive planner
(month ends and DST), cross-site scheduling conflicts, simulated telemetry with rollups and
freshness, advisory alerts with dwell and hysteresis, as-of report with CSV, a no-build web UI,
a scripted demo and 41 tests.
