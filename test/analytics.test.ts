import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { completionTrend, downloadExport, expireExports, exportMeta, listExports, requestExport, runExportJob, EXPORT_TTL_MS } from '../src/server/analytics.js';
import { act, as, assignedOrder, fails, fresh, GOOD, START } from './helpers.js';

const ravi = as('ravi');

test('trend: work due later today is not counted as due yet', () => {
  const { svc, s } = fresh();
  assignedOrder(svc, s);
  const tr = completionTrend(svc, ravi, 'RVB', { from: '2026-12-14', to: '2026-12-14' });
  assert.equal(tr.days[0].due, 0);
  assert.equal(tr.days[0].backlogEnd, 1);
});

test('trend: an approved-on-time order counts toward compliance on its due day', () => {
  const { svc, s, clock } = fresh();
  const o = assignedOrder(svc, s);
  act(svc, 'meera', o.id, 'start');
  act(svc, 'meera', o.id, 'submit', { answers: GOOD });
  clock.t += 60_000;
  act(svc, 'ravi', o.id, 'approve');
  const tr = completionTrend(svc, ravi, 'RVB', { from: '2026-12-14', to: '2026-12-14', asOf: '2026-12-14T18:29:00Z' });
  assert.equal(tr.definitionsVersion, 'eg-metrics-1');
  const d = tr.days[0];
  assert.equal(d.day, '2026-12-14');
  assert.ok(d.created >= 1);
  assert.equal(d.approved, 1);
  assert.equal(d.due, 1);
  assert.equal(d.approvedOnTime, 1);
  assert.equal(d.compliance, '1.000');
});

test('trend: a late approval is due but not on time, and no due work reads N/A', () => {
  // Due work only counts once its due time has passed (or the day has ended) as of the report time.
  const { svc, s, clock } = fresh();
  const o = assignedOrder(svc, s);
  act(svc, 'meera', o.id, 'start');
  act(svc, 'meera', o.id, 'submit', { answers: GOOD });
  clock.t = Date.parse('2026-12-14T13:00:00Z');
  act(svc, 'ravi', o.id, 'approve');
  const tr = completionTrend(svc, ravi, 'RVB', { from: '2026-12-13', to: '2026-12-14' });
  assert.equal(tr.days[0].compliance, 'N/A');
  assert.equal(tr.days[1].approvedOnTime, 0);
  assert.equal(tr.days[1].compliance, '0.000');
});

test('trend: asOf replays the past and days after asOf are not reported', () => {
  const { svc, s } = fresh();
  const o = assignedOrder(svc, s);
  act(svc, 'ravi', o.id, 'cancel', { reason: 'Duplicate work' });
  const early = completionTrend(svc, ravi, 'RVB', { asOf: new Date(START - 3600_000).toISOString(), from: '2026-12-13', to: '2026-12-20' });
  assert.ok(early.days.length <= 2);
  assert.equal(early.days.reduce((n, d) => n + d.canceled, 0), 0);
  const now = completionTrend(svc, ravi, 'RVB', { from: '2026-12-14', to: '2026-12-14', asOf: '2026-12-14T18:29:00Z' });
  assert.equal(now.days[0].canceled, 1);
  assert.equal(now.days[0].due, 0, 'a canceled order is not counted as due');
});

test('trend: input checks', () => {
  const { svc } = fresh();
  fails(() => completionTrend(svc, ravi, 'RVB', { from: '2026-12-20', to: '2026-12-01' }), 422, 'invalid_range');
  fails(() => completionTrend(svc, ravi, 'RVB', { from: '14/12/2026' }), 422, 'invalid_range');
  fails(() => completionTrend(svc, ravi, 'RVB', { from: '2024-01-01', to: '2026-12-01' }), 422, 'range_too_long');
  fails(() => completionTrend(svc, ravi, 'RVB', { asOf: 'yesterday' }), 422, 'invalid_as_of');
  fails(() => completionTrend(svc, as('lena'), 'RVB'), 404, 'not_found');
});

test('exports: CSV with header, digest and hash; formula cells neutralized', () => {
  const { svc, s } = fresh();
  svc.createOrder(ravi, 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: '=HYPERLINK("x")', dueAt: '2026-12-15T00:00:00Z' });
  const id = requestExport(svc, ravi, 'RVB', { kind: 'orders' });
  assert.equal(exportMeta(svc, ravi, 'RVB', id).status, 'PENDING');
  fails(() => downloadExport(svc, ravi, 'RVB', id), 409, 'not_ready');
  const r = runExportJob(svc, id);
  assert.ok(r.rows! >= 1);
  assert.deepEqual(runExportJob(svc, id), { skipped: true }, 'running again is a no-op');
  const out = downloadExport(svc, ravi, 'RVB', id);
  const lines = out.csv.split('\r\n');
  assert.match(lines[0], /^# EnterpriseGrid export orders; site RVB/);
  assert.match(lines[1], /filter digest [0-9a-f]{64}/);
  assert.equal(lines[2].split(',')[0], 'order_id');
  assert.ok(out.csv.includes(`"'=HYPERLINK(""x"")"`), 'formula is prefixed so a spreadsheet will not run it');
  assert.equal(out.sha256, createHash('sha256').update(out.csv).digest('hex'));
  assert.match(out.filename, /^enterprisegrid-orders-exp_/);
  assert.ok(svc.auditLog(ravi, 'RVB').some((a: any) => a.action === 'export.download'));
});

test('exports: the same filter gives the same digest; trend and coverage kinds work', () => {
  const { svc } = fresh();
  const asOf = new Date(START).toISOString();
  const a = requestExport(svc, ravi, 'RVB', { kind: 'trend', asOf });
  const b = requestExport(svc, ravi, 'RVB', { kind: 'trend', asOf });
  runExportJob(svc, a);
  runExportJob(svc, b);
  const ma = exportMeta(svc, ravi, 'RVB', a), mb = exportMeta(svc, ravi, 'RVB', b);
  assert.equal(ma.filterDigest, mb.filterDigest);
  assert.equal(ma.sha256, mb.sha256, 'same data, same bytes');
  const c = requestExport(svc, ravi, 'RVB', { kind: 'coverage' });
  runExportJob(svc, c);
  assert.match(downloadExport(svc, ravi, 'RVB', c).csv, /channel,unit,simulated,site_local_day/);
  fails(() => requestExport(svc, ravi, 'RVB', { kind: 'secrets' }), 422, 'invalid_kind');
});

test('exports: expire after 24 hours with 410, and the artifact is dropped', () => {
  const { svc, clock } = fresh();
  const id = requestExport(svc, ravi, 'RVB', {});
  runExportJob(svc, id);
  clock.t += EXPORT_TTL_MS + 1;
  assert.equal(exportMeta(svc, ravi, 'RVB', id).status, 'EXPIRED');
  fails(() => downloadExport(svc, ravi, 'RVB', id), 410, 'expired');
  assert.equal(expireExports(svc), 1);
  assert.equal(expireExports(svc), 0);
});

test('exports: technicians and viewers see only their own; other sites see none', () => {
  const { svc } = fresh();
  const mine = requestExport(svc, as('dev'), 'RVB', {});
  const theirs = requestExport(svc, ravi, 'RVB', {});
  assert.deepEqual(listExports(svc, as('dev'), 'RVB').map((e) => e.id), [mine]);
  assert.equal(listExports(svc, ravi, 'RVB').length, 2);
  fails(() => exportMeta(svc, as('dev'), 'RVB', theirs), 404, 'not_found');
  fails(() => exportMeta(svc, as('asha'), 'NGD', theirs), 404, 'not_found');
});

test('exports: queued as a job that the worker can run', () => {
  const { svc } = fresh();
  const id = requestExport(svc, ravi, 'RVB', {});
  const stats = svc.jobs.stats();
  assert.ok(JSON.stringify(stats).includes('export'));
  svc.jobs.runDue('t', { export: (j) => runExportJob(svc, JSON.parse(j.payload_json).exportId) });
  assert.equal(exportMeta(svc, ravi, 'RVB', id).status, 'READY');
});
