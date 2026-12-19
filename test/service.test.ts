import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/server/db.js';
import { ApiError, Service, csvCell } from '../src/server/service.js';
import { seed } from '../src/server/seed.js';
import { simulate } from '../src/domain/telemetry.js';

const as = (userId: string) => ({ userId, requestId: 'test' });
const START = Date.parse('2026-12-14T03:30:00Z'); // Monday 09:00 in Asia/Kolkata

function fresh() {
  const clock = { t: START, now() { return this.t; } };
  const svc = new Service(openDb(), clock);
  const s = seed(svc);
  return { svc, s, clock };
}
const fails = (fn: () => unknown, status: number, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof ApiError && e.status === status && e.code === code);
const GOOD = { vibration: '3.20', bearing_temp: '48', seal_leak: false, guard_ok: true };
const act = (svc: Service, user: string, id: string, action: any, body: Record<string, unknown> = {}) => {
  const v = svc.getOrder(as(user), 'RVB', id).version;
  return svc.orderAction(as(user), 'RVB', id, action, v, body).body as any;
};

test('first slice end to end: asset, template, order, assign, submit, approve, history', () => {
  const { svc, s, clock } = fresh();
  const a = svc.createAsset(as('ravi'), 'RVB', { code: 'P-103', name: 'Standby pump', kind: 'equipment', parentId: s.assets.pumphouse });
  const o = svc.createOrder(as('ravi'), 'RVB', { assetId: a.id, templateId: s.templateId, title: 'Commissioning check', dueAt: '2026-12-14T12:30:00Z' });
  act(svc, 'ravi', o.id, 'assign', { technician: 'meera', start: '2026-12-14T05:30:00Z', end: '2026-12-14T06:30:00Z' });
  act(svc, 'meera', o.id, 'start');
  fails(() => act(svc, 'meera', o.id, 'submit', { answers: { ...GOOD, vibration: '8.00' } }), 422, 'inspection_invalid');
  clock.t += 3600_000;
  act(svc, 'meera', o.id, 'submit', { answers: GOOD });
  fails(() => act(svc, 'meera', o.id, 'approve'), 403, 'forbidden');
  const done = act(svc, 'ravi', o.id, 'approve');
  assert.equal(done.status, 'APPROVED');
  const full = svc.getOrder(as('ravi'), 'RVB', o.id);
  assert.deepEqual(full.events.map((e: any) => e.to), ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED', 'APPROVED']);
  assert.deepEqual(full.submissions[0].answers, { vibration: '3.20', bearing_temp: '48.0', seal_leak: false, guard_ok: true });
  assert.throws(() => svc.db.prepare('UPDATE work_event SET actor = ? WHERE order_id = ?').run('x', o.id), /immutable/);
  assert.throws(() => svc.db.prepare('DELETE FROM work_event WHERE order_id = ?').run(o.id), /immutable/);
  const rep = svc.report(as('ravi'), 'RVB');
  assert.equal(rep.metrics.approved, 1);
  assert.equal(rep.metrics.dueEligible, 0); // not due yet, so it does not count toward compliance
});

test('roles and site isolation', () => {
  const { svc, s } = fresh();
  fails(() => svc.createAsset(as('dev'), 'RVB', { code: 'X-1', name: 'x', kind: 'equipment', parentId: s.assets.pumphouse }), 403, 'forbidden');
  fails(() => svc.listOrders(as('lena'), 'RVB'), 404, 'not_found');
  fails(() => svc.listAssets(as('ravi'), 'NGD'), 404, 'not_found');
  fails(() => svc.getOrder(as('ravi'), 'RVB', 'wo_doesnotexist'), 404, 'not_found');
  fails(() => svc.auditLog(as('meera'), 'RVB'), 403, 'forbidden');
});

test('versions: If-Match is required and a stale version is refused', () => {
  const { svc, s } = fresh();
  const asset = svc.listAssets(as('ravi'), 'RVB').find((x: any) => x.id === s.assets.p102)!;
  fails(() => svc.updateAsset(as('ravi'), 'RVB', asset.id, undefined, { name: 'n' }), 428, 'if_match_required');
  svc.updateAsset(as('ravi'), 'RVB', asset.id, asset.version, { name: 'Renamed' });
  fails(() => svc.updateAsset(as('ravi'), 'RVB', asset.id, asset.version, { name: 'Again' }), 412, 'version_conflict');
});

test('asset rules: case-insensitive codes, hierarchy, cycles, archive', () => {
  const { svc, s } = fresh();
  fails(() => svc.createAsset(as('ravi'), 'RVB', { code: 'p-101', name: 'dup', kind: 'equipment', parentId: s.assets.pumphouse }), 409, 'duplicate_code');
  const pumphouse = svc.listAssets(as('ravi'), 'RVB').find((x: any) => x.id === s.assets.pumphouse)!;
  assert.throws(() => svc.updateAsset(as('ravi'), 'RVB', pumphouse.id, pumphouse.version, { parentId: s.assets.p101 }), ApiError);
  const p102 = svc.listAssets(as('ravi'), 'RVB').find((x: any) => x.id === s.assets.p102)!;
  fails(() => svc.archiveAsset(as('ravi'), 'RVB', p102.id, p102.version, ''), 422, 'reason_required');
  svc.archiveAsset(as('ravi'), 'RVB', p102.id, p102.version, 'replaced');
  fails(() => svc.createOrder(as('ravi'), 'RVB', { assetId: p102.id, templateId: s.templateId, title: 't', dueAt: '2026-12-20T00:00:00Z' }), 422, 'asset_archived');
  const ph = svc.listAssets(as('ravi'), 'RVB').find((x: any) => x.id === s.assets.pumphouse)!;
  fails(() => svc.archiveAsset(as('ravi'), 'RVB', ph.id, ph.version, 'closing'), 409, 'has_children');
});

test('idempotency: a repeat replays the first answer, a changed body is refused', () => {
  const { svc, s } = fresh();
  const o = svc.createOrder(as('ravi'), 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: 't', dueAt: '2026-12-20T00:00:00Z' });
  const body = { technician: 'tomas', start: '2026-12-15T04:00:00Z', end: '2026-12-15T05:00:00Z' };
  const run = (b: unknown) => svc.idempotent(as('ravi'), `assign ${o.id}`, 'key-12345678', b, () => svc.orderAction(as('ravi'), 'RVB', o.id, 'assign', 1, body));
  const first = run(body);
  const again = run(body);
  assert.equal(first.replayed, false);
  assert.equal(again.replayed, true);
  assert.deepEqual(again.body, first.body);
  assert.equal(svc.getOrder(as('ravi'), 'RVB', o.id).events.length, 2);
  assert.throws(() => run({ ...body, technician: 'meera' }), (e: unknown) => e instanceof ApiError && e.code === 'idempotency_mismatch');
});

test('a technician cannot be double-booked, and another site\'s booking shows no details', () => {
  const { svc, s } = fresh();
  const ngdOrder = svc.createOrder(as('lena'), 'NGD', { assetId: s.assets.f301, templateId: svc.listTemplates(as('lena'), 'NGD')[0].id, title: 'Secret NGD job', dueAt: '2026-12-20T00:00:00Z' });
  svc.orderAction(as('lena'), 'NGD', ngdOrder.id, 'assign', 1, { technician: 'meera', start: '2026-12-15T04:00:00Z', end: '2026-12-15T05:00:00Z' });
  const o = svc.createOrder(as('ravi'), 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: 't', dueAt: '2026-12-20T00:00:00Z' });
  try {
    svc.orderAction(as('ravi'), 'RVB', o.id, 'assign', 1, { technician: 'meera', start: '2026-12-15T04:30:00Z', end: '2026-12-15T05:30:00Z' });
    assert.fail('should conflict');
  } catch (e) {
    assert.ok(e instanceof ApiError && e.code === 'slot_conflict');
    assert.deepEqual((e.extra.conflicts as any[]).map((c) => c.title), ['Busy (another site)']);
    assert.equal((e.extra.conflicts as any[])[0].orderId, null);
  }
  // touching end-to-start is not a conflict (half-open intervals)
  svc.orderAction(as('ravi'), 'RVB', o.id, 'assign', 1, { technician: 'meera', start: '2026-12-15T05:00:00Z', end: '2026-12-15T06:00:00Z' });
});

test('planner runs twice without duplicates, also from two services on one database file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'));
  try {
    const file = join(dir, 'eg.db');
    const clock = { now: () => START };
    const a = new Service(openDb(file), clock);
    seed(a);
    const b = new Service(openDb(file), clock);
    const first = a.runPlanner(as('ravi'), 'RVB');
    const second = b.runPlanner(as('ravi'), 'RVB');
    assert.ok(first.created > 0);
    assert.equal(second.created, 0);
    assert.equal(second.existing, first.created);
    const n = a.db.prepare("SELECT count(*) AS n FROM work_order WHERE plan_id IS NOT NULL AND site_id = 'site_rvb'").get() as any;
    assert.equal(n.n, first.created);
    a.db.close();
    b.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ingest: duplicates, conflicts, foreign channels and bad samples are reported per item', () => {
  const { svc, s } = fresh();
  const src = svc.sourceForToken(s.sourceTokens['sim-rvb-01']);
  const batch = simulate({ seed: 1, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: START - 600_000, stepSec: 10, count: 10, base: 3, noise: 0.3 });
  assert.equal(svc.ingest(src, batch).accepted, 10);
  const out = svc.ingest(src, [
    batch[0],
    { ...batch[1], value: '99.000' },
    { ...batch[2], sampleId: 'new-1', channelId: 'no-such-channel' },
    { ...batch[3], sampleId: 'new-2', unit: 'in/s' },
  ]);
  assert.deepEqual(out.results.map((r) => r.status), ['duplicate', 'conflict', 'rejected', 'rejected']);
  assert.deepEqual(out.results.slice(2).map((r) => r.reason), ['unknown_channel', 'unit_mismatch']);
  fails(() => svc.sourceForToken('egs_wrong'), 401, 'unauthenticated');
  fails(() => svc.ingest(src, []), 422, 'invalid_batch');
});

test('alerts: dwell, unknown during a gap, acknowledgment kept apart from the condition', () => {
  const { svc, s, clock } = fresh();
  const src = svc.sourceForToken(s.sourceTokens['sim-rvb-01']);
  const high = simulate({ seed: 2, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: START, stepSec: 10, count: 8, base: 9, noise: 0.1 });
  clock.t = START + 80_000;
  svc.ingest(src, high);
  let [alert] = svc.listAlerts(as('ravi'), 'RVB');
  assert.equal(alert.status, 'ACTIVE');
  assert.equal(alert.condition, 'TRUE');
  clock.t += 60_000;
  [alert] = svc.listAlerts(as('ravi'), 'RVB');
  assert.equal(alert.condition, 'UNKNOWN');
  fails(() => svc.ackAlert(as('dev'), 'RVB', alert.key, 'seen it'), 403, 'forbidden');
  fails(() => svc.ackAlert(as('meera'), 'RVB', alert.key, ''), 422, 'note_required');
  const acked = svc.ackAlert(as('meera'), 'RVB', alert.key, 'checking pump')!;
  assert.equal(acked.status, 'ACTIVE');
  assert.equal(acked.acknowledged, true);
  fails(() => svc.ackAlert(as('ravi'), 'RVB', alert.key, 'again'), 409, 'already_acknowledged');
  const low = simulate({ seed: 3, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: clock.t - 20_000, stepSec: 10, count: 2, base: 3, noise: 0.1, firstSeq: 100 });
  svc.ingest(src, low.map((x, i) => ({ ...x, sampleId: `low-${i}` })));
  assert.equal(svc.listAlerts(as('ravi'), 'RVB')[0].status, 'RESOLVED');
  assert.equal(svc.listAlerts(as('ravi'), 'RVB').length, 1);
});

test('report: canceled orders are left out, an empty denominator is N/A, CSV cells are neutralized', () => {
  const { svc, s, clock } = fresh();
  const empty = svc.report(as('ravi'), 'RVB');
  assert.equal(empty.metrics.compliance, 'N/A');
  assert.equal(empty.metrics.overdueRatio, 'N/A');
  const mk = (title: string, due: string) => svc.createOrder(as('ravi'), 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title, dueAt: due });
  const late = mk('=HYPERLINK("x")', '2026-12-14T04:00:00Z');
  const gone = mk('canceled', '2026-12-14T04:00:00Z');
  act(svc, 'ravi', gone.id, 'cancel', { reason: 'not needed' });
  clock.t = Date.parse('2026-12-15T00:00:00Z');
  const rep = svc.report(as('ravi'), 'RVB');
  assert.equal(rep.metrics.canceled, 1);
  assert.equal(rep.metrics.backlog, 1);
  assert.equal(rep.metrics.overdue, 1);
  assert.equal(rep.metrics.compliance, '0.000');
  const asOfBefore = svc.report(as('ravi'), 'RVB', '2026-12-14T03:00:00Z');
  assert.equal(asOfBefore.metrics.orders, 0);
  const csv = svc.reportCsv(as('ravi'), 'RVB');
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(!csv.split('\r\n').some((line) => /(^|,)=/.test(line)));
  assert.equal(csvCell('@SUM(1)'), "'@SUM(1)");
  assert.equal(csvCell('-5'), "'-5");
  assert.equal(csvCell('plain'), 'plain');
  void late;
});
