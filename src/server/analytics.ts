// Operational analytics and exports (C14).
//
// Every number comes from the immutable work-event history at a fixed "as of" time, so the same
// question asked later gives the same answer. Exports run as jobs: the filter is stored with its
// digest, the CSV is capped at 50,000 rows (and says so when truncated), its SHA-256 is recorded,
// and it expires after 24 hours. Cells that a spreadsheet would run as a formula are neutralized.

import { createHash, randomUUID } from 'node:crypto';
import { ApiError, csvCell, Ctx, Service } from './service.js';
import { tx } from './db.js';
import { canonicalJson } from '../domain/schema.js';
import { dateToDays, daysToDate, localToUtc } from '../domain/time.js';
import { coverageReport } from './rollups.js';

export const METRIC_DEFINITIONS_VERSION = 'eg-metrics-1';
export const EXPORT_ROW_CAP = 50_000;
export const EXPORT_TTL_MS = 24 * 3600_000;

type Row = Record<string, any>;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Per site-local day: created, approved, canceled, due, approved on time, and open backlog at day end. */
export function completionTrend(svc: Service, ctx: Ctx, siteId: string, q: { from?: string; to?: string; asOf?: string } = {}) {
  const { site } = svc.role(ctx, siteId);
  const asOf = q.asOf ? Date.parse(q.asOf) : svc.clock.now();
  if (Number.isNaN(asOf)) throw new ApiError(422, 'invalid_as_of', 'asOf must be an ISO date-time');
  const today = new Date(asOf).toLocaleDateString('en-CA', { timeZone: site.tz });
  const to = q.to ?? today;
  const from = q.from ?? daysToDate(dateToDays(to) - 13);
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) throw new ApiError(422, 'invalid_range', 'from and to are site-local dates (YYYY-MM-DD), from before to');
  if (dateToDays(to) - dateToDays(from) > 366) throw new ApiError(422, 'range_too_long', 'ask for at most 366 days');
  const orders = svc.all('SELECT id, due_at, created_at FROM work_order WHERE site_id = ? AND created_at <= ?', site.id, asOf);
  const events = svc.all('SELECT e.order_id, e.to_status, e.at FROM work_event e JOIN work_order o ON o.id = e.order_id WHERE o.site_id = ? AND e.at <= ? ORDER BY e.order_id, e.seq', site.id, asOf);
  const byOrder = new Map<string, Row[]>();
  for (const e of events) {
    if (!byOrder.has(e.order_id)) byOrder.set(e.order_id, []);
    byOrder.get(e.order_id)!.push(e);
  }
  const statusAt = (id: string, t: number) => {
    let st = 'OPEN';
    for (const e of byOrder.get(id) ?? []) if (e.at <= t) st = e.to_status;
    return st;
  };
  const days: Row[] = [];
  for (let d = dateToDays(from); d <= dateToDays(to); d++) {
    const day = daysToDate(d);
    const start = localToUtc(day, '00:00', site.tz).ms;
    const end = Math.min(localToUtc(daysToDate(d + 1), '00:00', site.tz).ms, asOf + 1);
    if (start > asOf) break;
    let created = 0, approved = 0, canceled = 0, due = 0, onTime = 0, backlogEnd = 0;
    for (const o of orders) {
      if (o.created_at >= start && o.created_at < end) created++;
      for (const e of byOrder.get(o.id) ?? []) {
        if (e.at >= start && e.at < end && e.to_status === 'APPROVED') approved++;
        if (e.at >= start && e.at < end && e.to_status === 'CANCELED') canceled++;
      }
      const stEnd = o.created_at < end ? statusAt(o.id, end - 1) : null;
      if (stEnd && stEnd !== 'APPROVED' && stEnd !== 'CANCELED') backlogEnd++;
      if (o.due_at >= start && o.due_at < end && stEnd !== 'CANCELED') {
        due++;
        const firstApproval = (byOrder.get(o.id) ?? []).find((e) => e.to_status === 'APPROVED');
        if (firstApproval && firstApproval.at <= o.due_at) onTime++;
      }
    }
    days.push({ day, created, approved, canceled, due, approvedOnTime: onTime, compliance: due === 0 ? 'N/A' : (onTime / due).toFixed(3), backlogEnd });
  }
  return {
    site: site.code, zone: site.tz, asOf: new Date(asOf).toISOString(), from, to, definitionsVersion: METRIC_DEFINITIONS_VERSION, days,
    definitions: {
      created: 'orders created that site-local day',
      approved: 'approvals recorded that day (a reopened order approved again counts again)',
      due: 'orders due that day that were not canceled by the end of the day',
      compliance: 'due orders whose first approval was at or before their due time, divided by due orders; N/A when nothing was due',
      backlogEnd: 'orders not approved or canceled at the end of the day',
    },
  };
}

export type ExportKind = 'orders' | 'trend' | 'coverage';

/** Queue an export. The job runs right away in this process (see runExportJob) and is also safe to retry. */
export function requestExport(svc: Service, ctx: Ctx, siteId: string, b: { kind?: string; asOf?: string; from?: string; to?: string }) {
  const { site } = svc.need(ctx, siteId, ['admin', 'manager', 'viewer', 'technician']);
  const kind = (b.kind ?? 'orders') as ExportKind;
  if (!['orders', 'trend', 'coverage'].includes(kind)) throw new ApiError(422, 'invalid_kind', 'kind must be orders, trend or coverage');
  const asOf = b.asOf ? Date.parse(b.asOf) : svc.clock.now();
  if (Number.isNaN(asOf)) throw new ApiError(422, 'invalid_as_of', 'asOf must be an ISO date-time');
  const filter = { site: site.code, kind, asOf: new Date(asOf).toISOString(), from: b.from ?? null, to: b.to ?? null };
  const now = svc.clock.now();
  const id = `exp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  tx(svc.db, () => {
    svc.run('INSERT INTO export_job (id, site_id, actor, kind, filter_json, filter_digest, as_of, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, site.id, ctx.userId, kind, canonicalJson(filter), sha256(canonicalJson(filter)), asOf, 'PENDING', now, now + EXPORT_TTL_MS);
    svc.audit(ctx, site.id, 'export.request', 'export', id, 1, kind);
  });
  svc.jobs.enqueue('export', site.id, { exportId: id });
  return id;
}

/** Build the CSV for one export job. Idempotent: a READY export is left alone. */
export function runExportJob(svc: Service, exportId: string) {
  const job = svc.one('SELECT * FROM export_job WHERE id = ?', exportId);
  if (!job || job.status !== 'PENDING') return { skipped: true };
  const filter = JSON.parse(job.filter_json);
  const ctx = { userId: job.actor, requestId: `export:${exportId}` };
  // Re-check access at run time: a revoked membership stops the export.
  svc.role(ctx, job.site_id);
  const header = [
    `# EnterpriseGrid export ${job.kind}; site ${filter.site}; as of ${filter.asOf}; definitions ${METRIC_DEFINITIONS_VERSION}`,
    `# filter digest ${job.filter_digest}; times are UTC unless a column says local; telemetry from labeled simulators is flagged`,
  ];
  let lines: string[] = [];
  if (job.kind === 'orders') {
    lines.push(['order_id', 'asset', 'title', 'kind', 'status_as_of', 'assignee', 'due_at_utc', 'overdue_as_of', 'first_approved_at_utc'].join(','));
    const rows = svc.all('SELECT o.*, a.code FROM work_order o JOIN asset a ON a.id = o.asset_id WHERE o.site_id = ? AND o.created_at <= ? ORDER BY o.due_at, o.id LIMIT ?', job.site_id, job.as_of, EXPORT_ROW_CAP + 1);
    for (const r of rows.slice(0, EXPORT_ROW_CAP)) {
      const ev = svc.one('SELECT to_status FROM work_event WHERE order_id = ? AND at <= ? ORDER BY seq DESC LIMIT 1', r.id, job.as_of) as Row;
      const appr = svc.one("SELECT min(at) AS t FROM work_event WHERE order_id = ? AND to_status = 'APPROVED' AND at <= ?", r.id, job.as_of) as Row;
      const st = ev?.to_status ?? 'OPEN';
      const overdue = r.due_at < job.as_of && st !== 'APPROVED' && st !== 'CANCELED';
      lines.push([r.id, r.code, r.title, r.kind, st, r.assignee ?? '', new Date(r.due_at).toISOString(), overdue ? 'yes' : 'no', appr.t ? new Date(appr.t).toISOString() : ''].map((v) => csvCell(String(v))).join(','));
    }
    if (rows.length > EXPORT_ROW_CAP) svc.run('UPDATE export_job SET truncated = 1 WHERE id = ?', exportId);
  } else if (job.kind === 'trend') {
    const tr = completionTrend(svc, ctx, job.site_id, { asOf: filter.asOf, from: filter.from ?? undefined, to: filter.to ?? undefined });
    lines.push(['site_local_day', 'created', 'approved', 'canceled', 'due', 'approved_on_time', 'compliance', 'backlog_end'].join(','));
    for (const d of tr.days) lines.push([d.day, d.created, d.approved, d.canceled, d.due, d.approvedOnTime, d.compliance, d.backlogEnd].map((v) => csvCell(String(v))).join(','));
  } else {
    const cv = coverageReport(svc, ctx, job.site_id, 7);
    lines.push(['channel', 'unit', 'simulated', 'site_local_day', 'received', 'coverage'].join(','));
    for (const c of cv.channels) for (const d of c.perDay) lines.push([c.name, c.unit, c.simulated ? 'yes' : 'no', d.day, d.received, d.coverage ?? 'N/A'].map((v) => csvCell(String(v))).join(','));
  }
  const rowCount = lines.length - 1;
  lines = [...header, ...lines];
  const csv = lines.join('\r\n') + '\r\n';
  svc.run("UPDATE export_job SET status = 'READY', artifact = ?, artifact_hash = ?, row_count = ? WHERE id = ? AND status = 'PENDING'", csv, sha256(csv), rowCount, exportId);
  svc.emit(job.site_id, 'export', exportId);
  return { exportId, rows: rowCount };
}

function exportView(e: Row, now: number) {
  const expired = e.expires_at <= now;
  return {
    id: e.id, kind: e.kind, status: expired && e.status === 'READY' ? 'EXPIRED' : e.status, filter: JSON.parse(e.filter_json), filterDigest: e.filter_digest,
    asOf: new Date(e.as_of).toISOString(), rows: e.row_count, truncated: !!e.truncated, sha256: e.artifact_hash, requestedBy: e.actor,
    createdAt: new Date(e.created_at).toISOString(), expiresAt: new Date(e.expires_at).toISOString(),
  };
}

export function listExports(svc: Service, ctx: Ctx, siteId: string) {
  const { site, role } = svc.role(ctx, siteId);
  const mineOnly = role === 'technician' || role === 'viewer';
  const now = svc.clock.now();
  return svc.all(`SELECT * FROM export_job WHERE site_id = ? ${mineOnly ? 'AND actor = ?' : ''} ORDER BY created_at DESC LIMIT 50`, ...[site.id, ...(mineOnly ? [ctx.userId] : [])]).map((e) => exportView(e, now));
}

export function getExport(svc: Service, ctx: Ctx, siteId: string, id: string) {
  const { site, role } = svc.role(ctx, siteId);
  const e = svc.one('SELECT * FROM export_job WHERE id = ? AND site_id = ?', id, site.id);
  if (!e || ((role === 'technician' || role === 'viewer') && e.actor !== ctx.userId)) throw new ApiError(404, 'not_found', 'export not found');
  return e;
}

export function exportMeta(svc: Service, ctx: Ctx, siteId: string, id: string) {
  return exportView(getExport(svc, ctx, siteId, id), svc.clock.now());
}

export function downloadExport(svc: Service, ctx: Ctx, siteId: string, id: string) {
  const e = getExport(svc, ctx, siteId, id);
  if (e.expires_at <= svc.clock.now()) throw new ApiError(410, 'expired', 'this export has expired; request a new one');
  if (e.status !== 'READY') throw new ApiError(409, 'not_ready', `export is ${e.status}`);
  svc.audit(ctx, e.site_id, 'export.download', 'export', id, null);
  return { csv: e.artifact as string, sha256: e.artifact_hash as string, filename: `enterprisegrid-${e.kind}-${id}.csv` };
}

/** Drop artifacts past their expiry (the metadata row stays for the audit trail). */
export function expireExports(svc: Service) {
  const res = svc.run("UPDATE export_job SET status = 'EXPIRED', artifact = NULL WHERE status = 'READY' AND expires_at <= ?", svc.clock.now());
  return Number(res.changes);
}
