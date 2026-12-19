// Administration and operations (C03 membership, C17 diagnostics, C18 backups).
//
// Membership changes are admin-only, audited and emitted on the site stream, and a site can never
// lose its last admin. Diagnostics read counters the server already keeps; nothing here exposes a
// secret or another site's data. Backups use SQLite's VACUUM INTO, which writes a consistent copy
// while the server keeps running, plus a manifest of table counts and canonical content hashes so
// a restore can be checked row for row before anyone trusts it.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiError, Ctx, Service } from './service.js';
import { schemaVersion, SCHEMA_VERSION, tx } from './db.js';

type Row = Record<string, any>;
const ROLES = ['admin', 'manager', 'technician', 'viewer'] as const;
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

// ---------- members ----------

export function listMembers(svc: Service, ctx: Ctx, siteId: string) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  return svc.all('SELECT u.id, u.name, m.role FROM membership m JOIN app_user u ON u.id = m.user_id WHERE m.site_id = ? ORDER BY u.id', site.id);
}

export function setMemberRole(svc: Service, ctx: Ctx, siteId: string, userId: string, role: string, reason: string) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  if (!(ROLES as readonly string[]).includes(role)) throw new ApiError(422, 'invalid_role', `role must be one of: ${ROLES.join(', ')}`);
  if (!reason?.trim()) throw new ApiError(422, 'reason_required', 'say why the role is changing');
  if (!svc.one('SELECT 1 FROM app_user WHERE id = ?', userId)) throw new ApiError(404, 'not_found', 'user not found');
  return tx(svc.db, () => {
    const prev = svc.one('SELECT role FROM membership WHERE user_id = ? AND site_id = ?', userId, site.id);
    if (prev?.role === 'admin' && role !== 'admin') guardLastAdmin(svc, site.id);
    if (prev) svc.run('UPDATE membership SET role = ? WHERE user_id = ? AND site_id = ?', role, userId, site.id);
    else svc.run('INSERT INTO membership (user_id, site_id, role) VALUES (?,?,?)', userId, site.id, role);
    svc.audit(ctx, site.id, prev ? 'member.role' : 'member.add', 'membership', userId, null, `${prev?.role ?? 'none'} -> ${role}: ${reason.trim()}`);
    svc.emit(site.id, 'membership', userId);
    return { userId, site: site.code, role, previous: prev?.role ?? null };
  });
}

export function removeMember(svc: Service, ctx: Ctx, siteId: string, userId: string, reason: string) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  if (!reason?.trim()) throw new ApiError(422, 'reason_required', 'say why access is being removed');
  return tx(svc.db, () => {
    const prev = svc.one('SELECT role FROM membership WHERE user_id = ? AND site_id = ?', userId, site.id);
    if (!prev) throw new ApiError(404, 'not_found', 'not a member of this site');
    if (prev.role === 'admin') guardLastAdmin(svc, site.id);
    svc.run('DELETE FROM membership WHERE user_id = ? AND site_id = ?', userId, site.id);
    // Open assignments for that person go back to the queue so nothing waits on someone who left.
    const orders = svc.all("SELECT id FROM work_order WHERE site_id = ? AND assignee = ? AND status IN ('ASSIGNED','IN_PROGRESS')", site.id, userId);
    for (const o of orders) {
      svc.run("UPDATE work_order SET assignee = NULL, status = 'OPEN', version = version + 1 WHERE id = ?", o.id);
      svc.run('DELETE FROM assignment WHERE order_id = ?', o.id);
      svc.run('DELETE FROM order_draft WHERE order_id = ?', o.id);
      svc.emit(site.id, 'work_order', o.id);
    }
    svc.audit(ctx, site.id, 'member.remove', 'membership', userId, null, `${prev.role}: ${reason.trim()}; ${orders.length} open order(s) returned to the queue`);
    svc.emit(site.id, 'membership', userId);
    return { userId, site: site.code, removed: true, ordersReturned: orders.length };
  });
}

function guardLastAdmin(svc: Service, siteId: string) {
  const n = (svc.one("SELECT count(*) AS n FROM membership WHERE site_id = ? AND role = 'admin'", siteId) as Row).n;
  if (n <= 1) throw new ApiError(409, 'last_admin', 'a site must keep at least one admin');
}

// ---------- diagnostics ----------

const COUNTED = ['site', 'asset', 'template', 'work_order', 'work_event', 'submission', 'plan', 'occurrence', 'channel', 'sample', 'aggregate', 'alert_episode', 'audit', 'outbox', 'job', 'export_job'];

export function diagnostics(svc: Service, ctx: Ctx, siteId: string) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  const now = svc.clock.now();
  const one = (sql: string, ...a: unknown[]) => svc.one(sql, ...a) as Row;
  const pageCount = (svc.db.prepare('PRAGMA page_count').get() as Row).page_count;
  const pageSize = (svc.db.prepare('PRAGMA page_size').get() as Row).page_size;
  const siteRow = one('SELECT last_seq, journal_floor FROM site WHERE id = ?', site.id);
  const oldestOutbox = one('SELECT min(at) AS t FROM outbox WHERE site_id = ?', site.id).t;
  const latestSample = one('SELECT max(s.event_ms) AS t FROM sample s JOIN channel c ON c.id = s.channel_id WHERE c.site_id = ?', site.id).t;
  const rules = svc.all('SELECT id, name, state_json FROM alert_rule WHERE site_id = ?', site.id).map((r) => {
    const st = JSON.parse(r.state_json || '{}');
    return { id: r.id, name: r.name, evaluationLagSec: latestSample && st.lastMs ? Math.max(0, Math.round((latestSample - st.lastMs) / 1000)) : 0 };
  });
  const lastBackup = one('SELECT id, created_at, sha256, bytes, verified_at, verify_ok FROM backup_record ORDER BY created_at DESC LIMIT 1');
  const mem = process.memoryUsage();
  return {
    asOf: new Date(now).toISOString(),
    site: site.code,
    schemaVersion: schemaVersion(svc.db),
    expectedSchemaVersion: SCHEMA_VERSION,
    uptimeSec: Math.round((now - svc.startedAt) / 1000),
    memoryMb: { rss: Math.round(mem.rss / 1e6), heapUsed: Math.round(mem.heapUsed / 1e6) },
    storage: {
      databaseBytes: pageCount * pageSize,
      rows: Object.fromEntries(COUNTED.map((t) => [t, one(`SELECT count(*) AS n FROM ${t}`).n])),
    },
    stream: { lastSeq: siteRow.last_seq, journalFloor: siteRow.journal_floor, retainedEvents: one('SELECT count(*) AS n FROM outbox WHERE site_id = ?', site.id).n, oldestRetained: oldestOutbox ? new Date(oldestOutbox).toISOString() : null },
    rollups: {
      dirtyBuckets: one('SELECT count(*) AS n FROM dirty_bucket d JOIN channel c ON c.id = d.channel_id WHERE c.site_id = ?', site.id).n,
      oldestDirtySec: (() => {
        const t = one('SELECT min(d.marked_at) AS t FROM dirty_bucket d JOIN channel c ON c.id = d.channel_id WHERE c.site_id = ?', site.id).t;
        return t ? Math.round((now - t) / 1000) : 0;
      })(),
      partialAggregates: one("SELECT count(*) AS n FROM aggregate a JOIN channel c ON c.id = a.channel_id WHERE c.site_id = ? AND a.quality = 'partial'", site.id).n,
    },
    planner: {
      lastRun: (() => {
        const t = one("SELECT max(at) AS t FROM audit WHERE site_id = ? AND action = 'planner.run'", site.id).t;
        return t ? new Date(t).toISOString() : null;
      })(),
      enabledPlans: one('SELECT count(*) AS n FROM plan WHERE site_id = ? AND enabled = 1', site.id).n,
    },
    alerts: { rules, openEpisodes: one("SELECT count(*) AS n FROM alert_episode WHERE site_id = ? AND status = 'ACTIVE'", site.id).n },
    jobs: svc.jobs.stats(),
    backup: lastBackup
      ? { id: lastBackup.id, at: new Date(lastBackup.created_at).toISOString(), sha256: lastBackup.sha256, bytes: lastBackup.bytes, verified: lastBackup.verified_at ? !!lastBackup.verify_ok : null }
      : null,
  };
}

// ---------- backups ----------

/** Tables whose rows a backup manifest hashes. The journal and job queue are operational, not records. */
export const BACKUP_TABLES = ['site', 'app_user', 'membership', 'asset', 'template', 'work_order', 'work_event', 'submission', 'assignment', 'plan', 'plan_history', 'occurrence', 'source', 'channel', 'sample', 'aggregate', 'alert_rule', 'alert_rule_history', 'alert_episode', 'audit'];

/** Count and a hash over every row in primary-key/rowid order, so two copies compare exactly. */
export function tableManifest(db: DatabaseSync) {
  const out: Record<string, { rows: number; sha256: string }> = {};
  for (const t of BACKUP_TABLES) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!exists) continue;
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as Row[]).map((c) => c.name as string);
    const pk = (db.prepare(`PRAGMA table_info(${t})`).all() as Row[]).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const order = pk.length ? pk.join(', ') : 'rowid';
    const h = createHash('sha256');
    let n = 0;
    for (const r of db.prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY ${order}`).iterate() as Iterable<Row>) {
      h.update(JSON.stringify(cols.map((c) => (typeof r[c] === 'bigint' ? String(r[c]) : r[c]))));
      h.update('\n');
      n++;
    }
    out[t] = { rows: n, sha256: h.digest('hex') };
  }
  return out;
}

export function backupDir(): string {
  return path.resolve(process.env.EG_BACKUP_DIR ?? path.join(process.cwd(), 'backups'));
}

/** Write a consistent copy of the live database and its manifest. Admin of any site. */
export function createBackup(svc: Service, ctx: Ctx, siteId: string, dir = backupDir()) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  fs.mkdirSync(dir, { recursive: true });
  const id = `bak_${new Date(svc.clock.now()).toISOString().replace(/[-:]/g, '').slice(0, 15)}_${randomUUID().slice(0, 6)}`;
  const file = path.join(dir, `${id}.db`);
  svc.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const copy = new DatabaseSync(file, { readOnly: true });
  const manifest = { id, format: 'enterprisegrid-backup-1', schemaVersion: schemaVersion(copy), createdAt: new Date(svc.clock.now()).toISOString(), tables: tableManifest(copy) };
  copy.close();
  const bytes = fs.statSync(file).size;
  const digest = sha256(fs.readFileSync(file));
  fs.writeFileSync(path.join(dir, `${id}.manifest.json`), JSON.stringify({ ...manifest, sha256: digest, bytes }, null, 2));
  tx(svc.db, () => {
    svc.run('INSERT INTO backup_record (id, path, sha256, bytes, manifest_json, created_by, created_at) VALUES (?,?,?,?,?,?,?)', id, path.basename(file), digest, bytes, JSON.stringify(manifest), ctx.userId, svc.clock.now());
    svc.audit(ctx, site.id, 'backup.create', 'backup', id, null, `${bytes} bytes`);
  });
  return { id, file: path.basename(file), sha256: digest, bytes, schemaVersion: manifest.schemaVersion, tables: Object.keys(manifest.tables).length };
}

/** Open a backup copy read-only and check it against its manifest: file hash, integrity, foreign keys, counts and row hashes. */
export function verifyBackupFile(file: string, manifestFile: string) {
  const problems: string[] = [];
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const digest = sha256(fs.readFileSync(file));
  if (digest !== manifest.sha256) problems.push('file hash does not match the manifest');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = (db.prepare('PRAGMA integrity_check').all() as Row[]).map((r) => r.integrity_check);
    if (integrity.join() !== 'ok') problems.push(`integrity_check: ${integrity.slice(0, 3).join('; ')}`);
    const fk = db.prepare('PRAGMA foreign_key_check').all() as Row[];
    if (fk.length) problems.push(`${fk.length} foreign key problem(s)`);
    const ver = schemaVersion(db);
    if (ver !== manifest.schemaVersion) problems.push(`schema version ${ver}, manifest says ${manifest.schemaVersion}`);
    const now = tableManifest(db);
    for (const [t, m] of Object.entries(manifest.tables as Record<string, { rows: number; sha256: string }>)) {
      if (!now[t]) problems.push(`table ${t} missing`);
      else if (now[t].rows !== m.rows) problems.push(`${t}: ${now[t].rows} rows, manifest says ${m.rows}`);
      else if (now[t].sha256 !== m.sha256) problems.push(`${t}: row content differs from the manifest`);
    }
  } finally {
    db.close();
  }
  return { ok: problems.length === 0, problems, schemaVersion: manifest.schemaVersion, tables: Object.keys(manifest.tables).length };
}

export function verifyBackup(svc: Service, ctx: Ctx, siteId: string, backupId: string, dir = backupDir()) {
  const { site } = svc.need(ctx, siteId, ['admin']);
  const rec = svc.one('SELECT * FROM backup_record WHERE id = ?', backupId);
  if (!rec) throw new ApiError(404, 'not_found', 'backup not found');
  const file = path.join(dir, rec.path);
  if (!fs.existsSync(file)) throw new ApiError(410, 'backup_missing', 'the backup file is no longer in the backup folder');
  const res = verifyBackupFile(file, path.join(dir, `${rec.id}.manifest.json`));
  tx(svc.db, () => {
    svc.run('UPDATE backup_record SET verified_at = ?, verify_ok = ? WHERE id = ?', svc.clock.now(), res.ok ? 1 : 0, backupId);
    svc.audit(ctx, site.id, 'backup.verify', 'backup', backupId, null, res.ok ? 'ok' : res.problems.join('; ').slice(0, 300));
  });
  return { id: backupId, ...res };
}

export function listBackups(svc: Service, ctx: Ctx, siteId: string) {
  svc.need(ctx, siteId, ['admin']);
  return svc.all('SELECT id, sha256, bytes, created_by, created_at, verified_at, verify_ok FROM backup_record ORDER BY created_at DESC LIMIT 20').map((r) => ({
    id: r.id, sha256: r.sha256, bytes: r.bytes, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString(),
    verified: r.verified_at ? !!r.verify_ok : null, verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null,
  }));
}
