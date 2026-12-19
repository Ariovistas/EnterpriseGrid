// SQLite stand-in for the plan's PostgreSQL. Same tables and constraints where SQLite allows them;
// write transactions use BEGIN IMMEDIATE so two writers serialize like a row lock would.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type DB = DatabaseSync;

// Migration 1 is the 0.1 beta schema, unchanged, so a beta database file upgrades in place.
const SCHEMA_V1 = `

CREATE TABLE IF NOT EXISTS site (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, tz TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS app_user (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS membership (
  user_id TEXT NOT NULL REFERENCES app_user(id), site_id TEXT NOT NULL REFERENCES site(id),
  role TEXT NOT NULL CHECK (role IN ('admin','manager','technician','viewer')),
  PRIMARY KEY (user_id, site_id)
);
CREATE TABLE IF NOT EXISTS asset (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), parent_id TEXT REFERENCES asset(id),
  code TEXT NOT NULL, code_norm TEXT NOT NULL, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('facility','area','equipment')),
  class TEXT NOT NULL DEFAULT '', criticality TEXT NOT NULL CHECK (criticality IN ('A','B','C')),
  status TEXT NOT NULL CHECK (status IN ('active','archived')), version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (site_id, code_norm)
);
CREATE TABLE IF NOT EXISTS template (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), key TEXT NOT NULL, version INTEGER NOT NULL,
  title TEXT NOT NULL, schema_json TEXT NOT NULL, hash TEXT NOT NULL, published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  UNIQUE (site_id, key, version)
);
CREATE TABLE IF NOT EXISTS work_order (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), asset_id TEXT NOT NULL REFERENCES asset(id),
  template_id TEXT NOT NULL REFERENCES template(id), title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('planned','corrective')),
  status TEXT NOT NULL CHECK (status IN ('OPEN','ASSIGNED','IN_PROGRESS','SUBMITTED','APPROVED','CANCELED')),
  assignee TEXT, due_at INTEGER NOT NULL, plan_id TEXT, created_at INTEGER NOT NULL, closed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS work_event (
  order_id TEXT NOT NULL REFERENCES work_order(id), seq INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  from_status TEXT, to_status TEXT NOT NULL, reason TEXT, answers_hash TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (order_id, seq)
);
CREATE TRIGGER IF NOT EXISTS work_event_immutable_u BEFORE UPDATE ON work_event BEGIN SELECT RAISE(ABORT, 'work events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS work_event_immutable_d BEFORE DELETE ON work_event BEGIN SELECT RAISE(ABORT, 'work events are immutable'); END;
CREATE TABLE IF NOT EXISTS submission (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES work_order(id), revision INTEGER NOT NULL,
  answers_json TEXT NOT NULL, template_hash TEXT NOT NULL, submitted_by TEXT NOT NULL, submitted_at INTEGER NOT NULL,
  UNIQUE (order_id, revision)
);
CREATE TABLE IF NOT EXISTS assignment (
  order_id TEXT PRIMARY KEY REFERENCES work_order(id), technician TEXT NOT NULL REFERENCES app_user(id),
  start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, active INTEGER NOT NULL, CHECK (end_at > start_at)
);
CREATE TABLE IF NOT EXISTS plan (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), asset_id TEXT NOT NULL REFERENCES asset(id),
  template_id TEXT NOT NULL REFERENCES template(id), title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  anchor_date TEXT NOT NULL, time TEXT NOT NULL, zone TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('day','week','month')), interval INTEGER NOT NULL CHECK (interval > 0),
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS occurrence (
  plan_id TEXT NOT NULL REFERENCES plan(id), plan_version INTEGER NOT NULL, local_key TEXT NOT NULL,
  order_id TEXT NOT NULL REFERENCES work_order(id), due_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, plan_version, local_key)
);
CREATE TABLE IF NOT EXISTS source (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), token_hash TEXT NOT NULL, label TEXT NOT NULL, simulated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), asset_id TEXT NOT NULL REFERENCES asset(id),
  source_id TEXT NOT NULL REFERENCES source(id), name TEXT NOT NULL, unit TEXT NOT NULL, stale_after_sec INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sample (
  source_id TEXT NOT NULL, sample_id TEXT NOT NULL, channel_id TEXT NOT NULL REFERENCES channel(id),
  event_ms INTEGER NOT NULL, receive_ms INTEGER NOT NULL, source_seq INTEGER NOT NULL, value TEXT NOT NULL,
  hash TEXT NOT NULL, simulated INTEGER NOT NULL,
  PRIMARY KEY (source_id, sample_id)
);
CREATE INDEX IF NOT EXISTS sample_channel_time ON sample(channel_id, event_ms);
CREATE TABLE IF NOT EXISTS alert_rule (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), channel_id TEXT NOT NULL REFERENCES channel(id),
  name TEXT NOT NULL, version INTEGER NOT NULL, direction TEXT NOT NULL, activation TEXT NOT NULL, clear TEXT NOT NULL,
  dwell_sec INTEGER NOT NULL, max_gap_sec INTEGER NOT NULL, state_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS alert_episode (
  key TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), rule_id TEXT NOT NULL REFERENCES alert_rule(id),
  rule_version INTEGER NOT NULL, channel_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ACTIVE','RESOLVED')),
  condition TEXT, first_breach_at INTEGER NOT NULL, activated_at INTEGER NOT NULL, activated_value TEXT NOT NULL,
  resolved_at INTEGER, ack_by TEXT, ack_note TEXT, ack_at INTEGER, simulated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, site_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  resource TEXT NOT NULL, resource_id TEXT NOT NULL, version INTEGER, reason TEXT, request_id TEXT, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  site_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, resource_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (site_id, seq)
);
CREATE TABLE IF NOT EXISTS idempotency (
  actor TEXT NOT NULL, route TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
  status INTEGER NOT NULL, response_json TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (actor, route, key)
);
`;

// Migration 2 (1.0): rollups, jobs, drafts, rule and plan history, export jobs, backups, stream journal floor.
const SCHEMA_V2 = `
CREATE TABLE aggregate (
  channel_id TEXT NOT NULL REFERENCES channel(id), resolution_sec INTEGER NOT NULL CHECK (resolution_sec IN (60, 3600)),
  bucket_start INTEGER NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), sum TEXT NOT NULL, min TEXT NOT NULL, max TEXT NOT NULL,
  last_event_ms INTEGER NOT NULL, last_seq INTEGER NOT NULL, last_sample_id TEXT NOT NULL, last_value TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, quality TEXT NOT NULL CHECK (quality IN ('complete','partial')),
  PRIMARY KEY (channel_id, resolution_sec, bucket_start)
);
CREATE TABLE dirty_bucket (
  channel_id TEXT NOT NULL, resolution_sec INTEGER NOT NULL, bucket_start INTEGER NOT NULL, marked_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, resolution_sec, bucket_start)
);
CREATE TABLE job (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, site_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('PENDING','LEASED','SUCCEEDED','RETRY_WAIT','FAILED','CANCELED')),
  lease_owner TEXT, lease_until INTEGER, fence INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3, next_run INTEGER NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX job_due ON job(state, next_run);
CREATE TABLE order_draft (
  order_id TEXT PRIMARY KEY REFERENCES work_order(id), site_id TEXT NOT NULL REFERENCES site(id), actor TEXT NOT NULL,
  template_hash TEXT NOT NULL, answers_json TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE alert_rule_history (
  rule_id TEXT NOT NULL REFERENCES alert_rule(id), version INTEGER NOT NULL, def_json TEXT NOT NULL,
  changed_by TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL, PRIMARY KEY (rule_id, version)
);
ALTER TABLE alert_episode ADD COLUMN closed_reason TEXT;
ALTER TABLE alert_episode ADD COLUMN review_by TEXT;
ALTER TABLE alert_episode ADD COLUMN review_note TEXT;
ALTER TABLE alert_episode ADD COLUMN review_at INTEGER;
CREATE TABLE plan_history (
  plan_id TEXT NOT NULL REFERENCES plan(id), version INTEGER NOT NULL, def_json TEXT NOT NULL, effective_from INTEGER NOT NULL,
  changed_by TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL, PRIMARY KEY (plan_id, version)
);
ALTER TABLE plan ADD COLUMN effective_from INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channel ADD COLUMN expected_interval_sec INTEGER NOT NULL DEFAULT 10;
ALTER TABLE site ADD COLUMN journal_floor INTEGER NOT NULL DEFAULT 0;
CREATE TABLE export_job (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES site(id), actor TEXT NOT NULL, kind TEXT NOT NULL,
  filter_json TEXT NOT NULL, filter_digest TEXT NOT NULL, as_of INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','READY','FAILED','EXPIRED')),
  row_count INTEGER, truncated INTEGER NOT NULL DEFAULT 0, artifact TEXT, artifact_hash TEXT,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE backup_record (
  id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, manifest_json TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, verified_at INTEGER, verify_ok INTEGER
);
CREATE INDEX audit_site ON audit(site_id, id);
CREATE INDEX work_order_site_due ON work_order(site_id, due_at, id);
CREATE INDEX work_event_at ON work_event(order_id, at);
CREATE INDEX outbox_at ON outbox(site_id, at);
`;

export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  { version: 1, name: 'beta schema (0.1)', sql: SCHEMA_V1 },
  { version: 2, name: 'rollups, jobs, drafts, history, exports, backups (1.0)', sql: SCHEMA_V2 },
];
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Apply pending migrations in order, each in its own transaction. Returns the versions applied. */
export function migrate(db: DB, upTo = SCHEMA_VERSION): number[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migration (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const done = new Set((db.prepare('SELECT version FROM schema_migration').all() as { version: number }[]).map((r) => r.version));
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    if (m.version > upTo || done.has(m.version)) continue;
    tx(db, () => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migration (version, name, applied_at) VALUES (?,?,?)').run(m.version, m.name, new Date().toISOString());
    });
    applied.push(m.version);
  }
  return applied;
}

export function schemaVersion(db: DB): number {
  const r = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'").get();
  if (!r) return 0;
  return ((db.prepare('SELECT max(version) AS v FROM schema_migration').get() as { v: number | null }).v ?? 0);
}

export function openDb(path = ':memory:', opts: { migrateTo?: number; readOnly?: boolean } = {}): DB {
  if (path !== ':memory:' && !opts.readOnly) mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path, opts.readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA foreign_keys = ON');
  if (opts.readOnly) return db;
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db, opts.migrateTo);
  return db;
}

/** Run fn in a write transaction; roll back on any throw. Nested calls join the outer transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** A read-only snapshot: every read inside sees one consistent state of the database. */
export function readTx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    db.exec('COMMIT');
  }
}
