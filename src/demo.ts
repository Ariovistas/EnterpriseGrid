// Scripted walk-through of the plan's first slice and the scenario from its user-value section:
// create asset -> publish template -> create and assign work -> submit -> approve, then the
// planner, simulated high vibration, an advisory alert and the report. Runs on a virtual clock.

import { openDb } from './server/db.js';
import { ApiError, Service } from './server/service.js';
import { seed } from './server/seed.js';
import { occurrencesBetween } from './domain/recurrence.js';
import { formatLocal } from './domain/time.js';
import { simulate } from './domain/telemetry.js';
import { errorText } from './domain/schema.js';
import { mergeAnswers, resolveConflicts, scalesOf, showSlot } from './domain/merge.js';
import { initialStream, onEvent, onReset, onSnapshot } from './domain/stream.js';
import { missingKeys, t as tr } from './domain/i18n.js';
import { getDraft, saveDraft } from './server/drafts.js';
import { previewPlan, updatePlanCmd } from './server/plans.js';
import { reviewAlert, updateRuleCmd } from './server/rules.js';
import { fullRecompute, reconcileDirty, storedAggregates } from './server/rollups.js';
import { pruneJournal, readStream, snapshot } from './server/streaming.js';
import { completionTrend, downloadExport, requestExport, runExportJob } from './server/analytics.js';
import { createBackup, verifyBackupFile } from './server/admin.js';
import { Jobs } from './server/jobs.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

let now = Date.parse('2026-12-14T03:30:00Z'); // Monday 09:00 at Riverbend (Asia/Kolkata)
const clock = { now: () => now };
const svc = new Service(openDb(), clock);
const s = seed(svc);
const as = (userId: string) => ({ userId, requestId: 'demo' });
const ravi = as('ravi');
const meera = as('meera');
const IST = 'Asia/Kolkata';
const h = (t: string) => console.log(`\n${t}`);
const tryIt = (label: string, fn: () => unknown) => {
  try {
    fn();
    console.log(`  ${label}: allowed (unexpected)`);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    console.log(`  ${label}: ${e.status} ${e.code} (${e.message})`);
  }
};

console.log('EnterpriseGrid 1.0 demo. Fictional sites, simulated telemetry, advisory only.');

h('1. Sites and asset hierarchy');
for (const site of svc.me(as('asha')).sites) {
  console.log(`  ${site.code} ${site.name} [${site.tz}]`);
  const assets = svc.listAssets(as('asha'), site.code);
  const walk = (parent: string | null, depth: number): void => {
    for (const a of assets.filter((x) => x.parent_id === parent).sort((x, y) => x.code.localeCompare(y.code))) {
      console.log(`  ${'  '.repeat(depth + 1)}${a.code}  ${a.name} (${a.kind}, criticality ${a.criticality})`);
      walk(a.id, depth + 1);
    }
  };
  walk(null, 0);
}

h('2. First slice, step 1: create an asset');
const p103 = svc.createAsset(ravi, 'RVB', { code: 'P-103', name: 'Standby pump', kind: 'equipment', parentId: s.assets.pumphouse, class: 'pump', criticality: 'B' });
console.log(`  created ${p103.code} under Pump house (version ${p103.version})`);
tryIt('same code in different case', () => svc.createAsset(ravi, 'RVB', { code: 'p-103', name: 'dup', kind: 'equipment', parentId: s.assets.pumphouse }));

h('3. First slice, step 2: publish an inspection template');
const bad = svc.compile({ version: 1, title: 'Broken', fields: [
  { id: 'a', type: 'number', label: 'A', visibleWhen: { gt: [{ field: 'b' }, { value: '1' }] } },
  { id: 'b', type: 'number', label: 'B', visibleWhen: { gt: [{ field: 'a' }, { value: '1' }] } },
  { id: 'c', type: 'boolean', label: 'C', visibleWhen: { lt: [{ field: 'c2' }, { value: 3 }] }, colour: 'red' },
] });
if (!bad.ok) for (const d of bad.diagnostics) console.log(`  rejected  ${d.path}: ${d.message}`);
const tpl = svc.listTemplates(ravi, 'RVB')[0];
console.log(`  published "${tpl.title}" v${tpl.version}, hash ${tpl.hash.slice(0, 16)}... (immutable; a change makes v${tpl.version + 1})`);

h('4. First slice, step 3: create work and assign it');
const planned = svc.runPlanner(ravi, 'RVB');
const again = svc.runPlanner(ravi, 'RVB'); // e.g. a restart or a second worker
const weekly = svc.listOrders(ravi, 'RVB').find((o) => o.title.startsWith('Weekly P-101') && o.dueAt === '2026-12-14T03:30:00.000Z')!;
svc.orderAction(ravi, 'RVB', weekly.id, 'assign', weekly.version, { technician: 'meera', start: '2026-12-14T03:30:00Z', end: '2026-12-14T04:30:00Z' });
console.log(`  planner made ${planned.created} weekly orders; Meera has "${weekly.title}" 09:00-10:00`);
const wo = svc.createOrder(ravi, 'RVB', { assetId: p103.id, templateId: tpl.id, title: 'Commissioning check P-103', dueAt: '2026-12-14T11:30:00Z' });
console.log(`  created ${wo.id} "${wo.title}" due ${formatLocal(Date.parse(wo.dueAt), IST)}`);
const pv = svc.previewSlot(ravi, 'RVB', { technician: 'meera', start: '2026-12-14T04:00:00Z', end: '2026-12-14T05:00:00Z' });
console.log(`  propose Meera 09:30-10:30: ${pv.ok ? 'free' : 'conflict with ' + pv.conflicts.map((c) => c.title).join(', ')}`);
console.log(`  suggested free 1-hour slots that day: ${pv.suggestions.map((x) => x.local.slice(11, 16)).join(', ')}`);
let cur = svc.orderAction(ravi, 'RVB', wo.id, 'assign', wo.version, { technician: 'meera', start: '2026-12-14T04:30:00Z', end: '2026-12-14T05:30:00Z' }).body as any;
console.log(`  assigned 10:00-11:00 (touches the 09:00-10:00 slot, which is allowed) -> ${cur.status} v${cur.version}`);

h('5. First slice, step 4: technician submits the inspection');
now = Date.parse('2026-12-14T04:40:00Z');
cur = svc.orderAction(meera, 'RVB', wo.id, 'start', cur.version, {}).body;
const firstTry = { vibration: '8.40', bearing_temp: '61.5', seal_leak: true, guard_ok: true };
try {
  svc.orderAction(meera, 'RVB', wo.id, 'submit', cur.version, { answers: firstTry });
} catch (e) {
  const err = e as ApiError;
  console.log(`  first try refused (${err.status}):`);
  for (const fe of err.extra.errors as any[]) console.log(`    ${fe.fieldId}: ${errorText(fe)}`);
}
const answers = { ...firstTry, leak_rate: 'drip', next_check: '2026-12-21', notes: 'Bearing noise on drive end. Rechecking next week.' };
const key = 'demo-submit-0001';
const sub1 = svc.idempotent(meera, `submit ${wo.id}`, key, { answers }, () => svc.orderAction(meera, 'RVB', wo.id, 'submit', cur.version, { answers }));
const sub2 = svc.idempotent(meera, `submit ${wo.id}`, key, { answers }, () => svc.orderAction(meera, 'RVB', wo.id, 'submit', cur.version, { answers }));
cur = sub1.body;
console.log(`  submitted -> ${cur.status}; retry with the same Idempotency-Key replayed=${sub2.replayed}, no second submission`);

h('6. First slice, step 5: manager approves');
tryIt('viewer Dev tries to approve', () => svc.orderAction(as('dev'), 'RVB', wo.id, 'approve', cur.version, {}));
tryIt('Ravi approves with a stale version', () => svc.orderAction(ravi, 'RVB', wo.id, 'approve', cur.version - 1, {}));
cur = svc.orderAction(ravi, 'RVB', wo.id, 'approve', cur.version, {}).body;
const full = svc.getOrder(ravi, 'RVB', wo.id);
console.log(`  approved. History (immutable):`);
for (const e of full.events) console.log(`    #${e.seq} ${e.at.slice(11, 16)}Z ${e.actor.padEnd(6)} ${e.action.padEnd(7)} ${(e.from ?? '-').padEnd(11)} -> ${e.to}`);
tryIt('Lena (Northgate manager) opens a Riverbend order', () => svc.getOrder(as('lena'), 'RVB', wo.id));

h('7. Preventive planner: idempotent, calendar-correct, DST-aware');
console.log(`  RVB weekly plan, run again right after the first: created ${again.created}, already there ${again.existing}`);
const monthly = occurrencesBetween({ anchorDate: '2026-01-31', time: '02:30', zone: 'Europe/Berlin', unit: 'month', interval: 1 }, Date.parse('2027-01-01T00:00:00Z'), Date.parse('2027-05-01T00:00:00Z')).items;
console.log(`  NGD "monthly on the 31st" (from the anchor, not the last clamped date): ${monthly.map((o) => o.localKey.slice(0, 10)).join(', ')}`);
for (const [label, from] of [['spring forward', '2027-03-27T00:00:00Z'], ['fall back', '2027-10-30T00:00:00Z']] as const) {
  const d = occurrencesBetween({ anchorDate: '2027-01-01', time: '02:30', zone: 'Europe/Berlin', unit: 'day', interval: 1 }, Date.parse(from), Date.parse(from) + 3 * 86_400_000).items;
  console.log(`  daily 02:30 Berlin around ${label}: ${d.map((o) => `${formatLocal(o.dueMs, 'Europe/Berlin').slice(5, 16)}${o.resolution === 'exact' ? '' : ' [' + o.resolution + ']'}`).join(' | ')}`);
}

h('8. Simulated telemetry and an advisory alert (P-101 vibration)');
now = Date.parse('2026-12-14T05:30:00Z');
const start = now - 30 * 60_000;
const vib = simulate({ seed: 69, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: 10, count: 180, base: 3.2, noise: 0.4, faults: [{ from: 80, to: 125, delta: 5.1 }], dropouts: [{ from: 100, to: 104 }] });
const src = svc.sourceForToken(s.sourceTokens['sim-rvb-01']);
now = start + 1030_000; // 40 s after the last reading before the dropout
const ing = svc.ingest(src, vib.slice(0, 100));
const replay = svc.ingest(src, vib.slice(0, 5));
const tampered = svc.ingest(src, [{ ...vib[0], value: '99.000' }]);
console.log(`  ingest ${ing.accepted} samples; resend 5: duplicate ${replay.duplicate}; same id with a new value: conflict ${tampered.conflict}`);
const show = (a: any) => `${a.status}, condition ${a.condition ?? '-'}, acknowledged ${a.acknowledged}`;
let alert = svc.listAlerts(ravi, 'RVB')[0];
console.log(`  "${alert.rule}": first breach ${formatLocal(Date.parse(alert.firstBreachAt), IST).slice(11, 16)}, active ${formatLocal(Date.parse(alert.activatedAt), IST).slice(11, 16)} after the 60 s dwell (value ${alert.activatedValue})`);
console.log(`  sensor goes quiet for 40 s (max gap 30 s): ${show(alert)}`);
alert = svc.ackAlert(meera, 'RVB', alert.key, 'Saw it on the trend; inspection already raised.')!;
console.log(`  Meera acknowledges: ${show(alert)} (an ack never clears the condition)`);
now = start + 30 * 60_000;
svc.ingest(src, vib.slice(100));
alert = svc.listAlerts(ravi, 'RVB')[0];
console.log(`  readings return, then fall below the 5.000 clear level: ${show(alert)} at ${formatLocal(Date.parse(alert.resolvedAt!), IST).slice(11, 16)}`);
const series = svc.series(ravi, 'RVB', 'p101-vib', new Date(start).toISOString(), new Date(now).toISOString(), 6);
console.log(`  5-minute buckets (${series.channel.unit}, simulated=${series.channel.simulated}; empty time shows as a gap, never zero):`);
for (const bk of series.buckets) console.log(`    ${formatLocal(Date.parse(bk.bucketStart), IST).slice(11, 16)}  n=${String(bk.count).padStart(2)}  min ${bk.min}  mean ${bk.mean}  max ${bk.max}`);
now += 5 * 60_000;
console.log(`  five minutes with no data: channel is ${svc.listChannels(ravi, 'RVB').find((c) => c.id === 'p101-vib')!.freshness}`);

h('9. Report as of now');
const rep = svc.report(ravi, 'RVB');
console.log(`  ${JSON.stringify(rep.metrics)}`);
console.log('  CSV (first 3 lines):');
for (const line of svc.reportCsv(ravi, 'RVB').split('\r\n').slice(0, 3)) console.log(`    ${line}`);

h('10. Offline inspection draft and a three-way merge');
const weeklyNow = svc.getOrder(meera, 'RVB', weekly.id);
const tplRow = svc.getTemplate(meera, 'RVB', weeklyNow.templateId);
const base = { vibration: '3.1', bearing_temp: '47.0', seal_leak: false, guard_ok: true };
let d0 = saveDraft(svc, meera, 'RVB', weekly.id, 0, { answers: base, templateHash: tplRow.hash });
console.log(`  Meera saves a draft on "${weeklyNow.title}" -> draft v${d0.version}`);
// Her tablet goes offline with v1. Meanwhile the same draft is edited on her phone.
const phone = { ...base, bearing_temp: '52.5', notes: 'Grease nipple missing.' };
d0 = saveDraft(svc, meera, 'RVB', weekly.id, d0.version, { answers: phone, templateHash: tplRow.hash });
const tablet = { ...base, vibration: '3.10', bearing_temp: '49.0', guard_ok: false };
tryIt('tablet saves its offline copy over v1', () => saveDraft(svc, meera, 'RVB', weekly.id, 1, { answers: tablet, templateHash: tplRow.hash }));
const m = mergeAnswers(base, tablet, getDraft(svc, meera, 'RVB', weekly.id).answers, scalesOf(svc.compiledFor(svc.one('SELECT * FROM template WHERE id = ?', weeklyNow.templateId)!)));
console.log(`  merge: vibration "3.1" vs "3.10" is the same decimal, not a conflict; origins ${JSON.stringify(m.origin)}`);
for (const c of m.conflicts) console.log(`  conflict on ${c.field}: base ${JSON.stringify(showSlot(c.base))}, tablet ${JSON.stringify(showSlot(c.local))}, phone ${JSON.stringify(showSlot(c.remote))}`);
const resolved = resolveConflicts(m, Object.fromEntries(m.conflicts.map((c) => [c.field, 'local'])));
d0 = saveDraft(svc, meera, 'RVB', weekly.id, d0.version, { answers: resolved, templateHash: tplRow.hash });
console.log(`  Meera keeps her tablet values for conflicts -> draft v${d0.version}: ${JSON.stringify(d0.answers)}`);

h('11. Plan versions: change the weekly time, see the next dates first');
const plan = svc.listPlans(ravi, 'RVB')[0] as any;
const pre = previewPlan(svc, ravi, 'RVB', plan.id, { time: '08:00' }, 3);
console.log(`  preview at 08:00: ${pre.items.map((o: any) => o.local).join(', ')}`);
tryIt('change without a reason', () => updatePlanCmd(svc, ravi, 'RVB', plan.id, plan.version, { time: '08:00' }));
const upd = updatePlanCmd(svc, ravi, 'RVB', plan.id, plan.version, { time: '08:00', reason: 'Start before the morning shift change' });
console.log(`  plan is now v${upd.plan.version}; ${upd.canceledOrders} future unassigned order(s) from v1 canceled ("replaced by plan version ${upd.plan.version}"), assigned work kept`);
const rerun = svc.runPlanner(ravi, 'RVB');
console.log(`  planner after the change: created ${rerun.created} at the new time; history keeps ${upd.plan.history.length} versions`);

h('12. Alert rule versions and post-incident review');
const rule = svc.listRules(ravi, 'RVB')[0] as any;
const ru = updateRuleCmd(svc, ravi, 'RVB', rule.id, rule.version, { activation: '6.800', reason: 'Vendor bulletin lowers the alarm level' });
console.log(`  "${ru.name}" v${ru.version}: activation ${ru.activation}; history ${ru.history.map((x: any) => `v${x.version} ${x.reason}`).join(' | ')}`);
const closedAlert = svc.listAlerts(ravi, 'RVB').find((a) => a.status === 'RESOLVED')!;
const rev = reviewAlert(svc, ravi, 'RVB', closedAlert.key, 'Bearing replaced under WO P-103; trend normal since.') as any;
console.log(`  Ravi reviews the resolved episode (it stays on rule v${rev.ruleVersion}): by ${rev.review.by}`);
tryIt('second review', () => reviewAlert(svc, ravi, 'RVB', closedAlert.key, 'again'));

h('13. Rollups: incremental buckets agree with a full recompute, also after late data');
reconcileDirty(svc);
const same = (a: Map<number, any>, b: Map<number, any>) => a.size === b.size && [...a].every(([k, v]) => b.has(k) && b.get(k).count === v.count && b.get(k).sum === v.sum && b.get(k).min === v.min && b.get(k).max === v.max);
console.log(`  1-minute buckets for P-101 vibration: ${storedAggregates(svc, 'p101-vib', 60).size}, equal to full recompute: ${same(fullRecompute(svc, 'p101-vib', 60), storedAggregates(svc, 'p101-vib', 60))}`);
const late = { sourceId: 'sim-rvb-01', sampleId: 'late-0001', channelId: 'p101-vib', eventAt: new Date(start + 101 * 10_000 + 5_000).toISOString(), sourceSeq: 999_001, value: '4.400', unit: 'mm/s' };
svc.ingest(src, [late]);
const dirty = (svc.one('SELECT count(*) AS n FROM dirty_bucket') as any).n;
const rc = reconcileDirty(svc);
console.log(`  a late reading arrives inside the old dropout: ${dirty} bucket(s) marked dirty, rebuilt ${rc.rebuilt}; still equal: ${same(fullRecompute(svc, 'p101-vib', 60), storedAggregates(svc, 'p101-vib', 60))}`);

h('14. Snapshot + cursor, and a reset when a client falls too far behind');
const snap = snapshot(svc, ravi, 'RVB', 'maintenance');
let st = onSnapshot(initialStream(0), snap.cursor);
console.log(`  snapshot at cursor ${snap.cursor} with ${(snap.data.orders as any[]).length} orders`);
svc.createOrder(ravi, 'RVB', { assetId: s.assets.p102, templateId: tpl.id, title: 'Check P-102 coupling', dueAt: '2026-12-16T05:30:00Z' });
const r1 = readStream(svc, ravi, 'RVB', st.cursor);
if (r1.kind === 'events') for (const e of r1.events) st = onEvent(st, { seq: e.seq, kind: e.kind, resourceId: e.resourceId }).state;
console.log(`  one change later: applied ${st.applied}, cursor ${st.cursor}; a replayed event is a duplicate: ${onEvent(st, { seq: st.cursor, kind: 'work_order', resourceId: 'x' }).outcome}`);
now += 2 * 86_400_000;
const pruned = pruneJournal(svc, 86_400_000).find((p) => p.site === 'RVB')!;
const r2 = readStream(svc, ravi, 'RVB', snap.cursor - 5);
console.log(`  journal pruned up to ${pruned.floor}; a client at cursor ${snap.cursor - 5} gets: ${r2.kind}${r2.kind === 'reset' ? ` (take a new snapshot; status ${onReset(st).status})` : ''}`);

h('15. Trend and a reproducible export');
const trend = completionTrend(svc, ravi, 'RVB', { from: '2026-12-14', to: '2026-12-16' });
for (const d of trend.days) console.log(`  ${d.day}: created ${d.created}, approved ${d.approved}, due ${d.due}, on time ${d.approvedOnTime}, compliance ${d.compliance}, backlog ${d.backlogEnd}`);
const expId = requestExport(svc, ravi, 'RVB', { kind: 'orders' });
runExportJob(svc, expId);
const dl = downloadExport(svc, ravi, 'RVB', expId);
const rehash = createHash('sha256').update(dl.csv).digest('hex');
console.log(`  export ${dl.filename}: ${dl.csv.split('\r\n').length - 4} rows, sha256 ${dl.sha256.slice(0, 16)}..., recomputed hash matches: ${rehash === dl.sha256}`);
now += 25 * 3600_000;
tryIt('download after 24 hours', () => downloadExport(svc, ravi, 'RVB', expId));

h('16. Backup and verify');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-demo-'));
const bk = createBackup(svc, as('asha'), 'RVB', dir);
const ok = verifyBackupFile(path.join(dir, bk.file), path.join(dir, `${bk.id}.manifest.json`));
console.log(`  ${bk.file}: ${bk.bytes} bytes, ${bk.tables} tables hashed, verify ok=${ok.ok}`);
const copy = path.join(dir, 'tampered.db');
fs.copyFileSync(path.join(dir, bk.file), copy);
const w = new DatabaseSync(copy);
w.exec("DROP TRIGGER work_event_immutable_u; UPDATE work_event SET actor = 'mallory' WHERE seq = 2");
w.close();
fs.copyFileSync(path.join(dir, `${bk.id}.manifest.json`), path.join(dir, 'tampered.manifest.json'));
const bad2 = verifyBackupFile(copy, path.join(dir, 'tampered.manifest.json'));
console.log(`  a copy with one edited history row: ok=${bad2.ok}; ${bad2.problems.join('; ')}`);
fs.rmSync(dir, { recursive: true, force: true });

h('17. Background jobs: a lost lease cannot finish the job');
const jobs = new Jobs(svc.db, clock, 30_000);
const jid = jobs.enqueue('rollup', null, {});
const l1 = jobs.lease('worker-a')!;
now += 31_000; // worker A stalls past its lease
const l2 = jobs.lease('worker-b')!;
console.log(`  worker A leased ${jid} with fence ${l1.fence}; after its lease ran out worker B took it with fence ${l2.fence}`);
console.log(`  A tries to complete: ${jobs.complete(l1, {})}; B completes: ${jobs.complete(l2, {})}`);

h('18. Languages');
console.log(`  hi: ${tr('hi', 'nav.maintenance')} / ${tr('hi', 'nav.telemetry')}; missing Hindi keys: ${missingKeys('hi').length} (translations need a native review before release)`);

console.log(`\nAudit rows written: ${svc.auditLog(as('asha'), 'RVB').length}. Done.`);
