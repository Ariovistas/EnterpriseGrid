import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/domain/telemetry.js';
import { createRuleCmd, listRulesV2, reviewAlert, updateRuleCmd } from '../src/server/rules.js';
import { listPlansV2, previewPlan, updatePlanCmd } from '../src/server/plans.js';
import { as, fails, fresh, START } from './helpers.js';

const ravi = as('ravi');

function withAlert(clockOffsetMin = 30, faultTo = 125) {
  const f = fresh();
  const start = START - clockOffsetMin * 60_000;
  const vib = simulate({ seed: 69, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: 10, count: 180, base: 3.2, noise: 0.4, faults: [{ from: 80, to: faultTo, delta: 5.1 }] });
  f.svc.ingest(f.svc.sourceForToken(f.s.sourceTokens['sim-rvb-01']), vib);
  return f;
}

test('rules: create, list with history and evaluation lag', () => {
  const { svc } = fresh();
  const r = createRuleCmd(svc, ravi, 'RVB', { channelId: 'p101-temp', name: 'Bearing hot', direction: 'high', activation: '70.0', clear: '65.0', dwellSec: 60, maxGapSec: 30 });
  assert.equal(r.version, 1);
  const all = listRulesV2(svc, ravi, 'RVB');
  assert.equal(all.length, 2);
  assert.equal(all.find((x: any) => x.id === r.id)!.history.length, 1);
});

test('rules: invalid levels and foreign channels are refused', () => {
  const { svc } = fresh();
  fails(() => createRuleCmd(svc, ravi, 'RVB', { channelId: 'p101-temp', name: 'x', direction: 'high', activation: '60', clear: '65', dwellSec: 60, maxGapSec: 30 }), 422, 'invalid_rule');
  fails(() => createRuleCmd(svc, ravi, 'RVB', { channelId: 'nope', name: 'x', direction: 'high', activation: '70', clear: '65', dwellSec: 60, maxGapSec: 30 }), 422, 'invalid_channel');
  fails(() => createRuleCmd(svc, as('meera'), 'RVB', { channelId: 'p101-temp', name: 'x', direction: 'high', activation: '70', clear: '65', dwellSec: 60, maxGapSec: 30 }), 403, 'forbidden');
});

test('rules: an update needs a reason and the current version, and makes a new version', () => {
  const { svc } = fresh();
  const r = listRulesV2(svc, ravi, 'RVB')[0] as any;
  fails(() => updateRuleCmd(svc, ravi, 'RVB', r.id, r.version, { activation: '7.000' }), 422, 'reason_required');
  fails(() => updateRuleCmd(svc, ravi, 'RVB', r.id, r.version + 5, { activation: '7.000', reason: 'tighter' }), 412, 'version_conflict');
  const u = updateRuleCmd(svc, ravi, 'RVB', r.id, r.version, { activation: '7.000', reason: 'tighter' });
  assert.equal(u.version, 2);
  assert.equal(u.history.length, 2);
  assert.equal(u.history[0].reason, 'tighter');
  fails(() => updateRuleCmd(svc, ravi, 'RVB', r.id, 2, { channelId: 'p101-temp', reason: 'move it' }), 422, 'invalid_channel');
});

test('rules: changing a rule with an active alert needs closeActive, which closes it as rule_changed', () => {
  const { svc } = withAlert(30, 180);
  const alert = svc.listAlerts(ravi, 'RVB')[0];
  assert.equal(alert.status, 'ACTIVE');
  const r = listRulesV2(svc, ravi, 'RVB')[0] as any;
  fails(() => updateRuleCmd(svc, ravi, 'RVB', r.id, r.version, { activation: '9.000', reason: 'noise' }), 409, 'active_episode');
  updateRuleCmd(svc, ravi, 'RVB', r.id, r.version, { activation: '9.000', clear: '5.000', reason: 'noise', closeActive: true });
  const after = svc.listAlerts(ravi, 'RVB')[0];
  assert.equal(after.status, 'RESOLVED');
  assert.equal(after.closedReason, 'rule_changed');
  assert.equal(after.ruleVersion, 1, 'the episode keeps the version that raised it');
});

test('alerts: review only after the condition clears, once, by a manager', () => {
  const { svc } = withAlert();
  const a = svc.listAlerts(ravi, 'RVB')[0];
  assert.equal(a.status, 'RESOLVED');
  fails(() => reviewAlert(svc, as('meera'), 'RVB', a.key, 'looked at it'), 403, 'forbidden');
  fails(() => reviewAlert(svc, ravi, 'RVB', a.key, ''), 422, 'note_required');
  const r = reviewAlert(svc, ravi, 'RVB', a.key, 'Bearing replaced.') as any;
  assert.equal(r.review.by, 'ravi');
  fails(() => reviewAlert(svc, ravi, 'RVB', a.key, 'again'), 409, 'already_reviewed');
  const active = withAlert(30, 180);
  const k = active.svc.listAlerts(ravi, 'RVB')[0].key;
  fails(() => reviewAlert(active.svc, ravi, 'RVB', k, 'too early'), 409, 'condition_active');
});

test('plans: preview shows local times without writing anything', () => {
  const { svc } = fresh();
  const p = listPlansV2(svc, ravi, 'RVB')[0] as any;
  const before = (svc.one('SELECT count(*) AS n FROM work_order') as any).n;
  const pv = previewPlan(svc, ravi, 'RVB', p.id, { time: '07:45' }, 3);
  assert.equal(pv.items.length, 3);
  assert.ok(pv.items.every((i) => i.localKey.endsWith('07:45')));
  assert.equal((svc.one('SELECT count(*) AS n FROM work_order') as any).n, before);
  fails(() => previewPlan(svc, ravi, 'RVB', p.id, { time: '25:00' }), 422, 'invalid_plan');
});

test('plans: a new version cancels untouched future work of the old version and keeps assigned work', () => {
  const { svc } = fresh();
  svc.runPlanner(ravi, 'RVB');
  const p = listPlansV2(svc, ravi, 'RVB')[0] as any;
  const orders = svc.listOrders(ravi, 'RVB').filter((o) => o.planId === p.id);
  const keep = orders[1];
  svc.orderAction(ravi, 'RVB', keep.id, 'assign', keep.version, { technician: 'tomas', start: keep.dueAt, end: new Date(Date.parse(keep.dueAt) + 3600_000).toISOString() });
  const u = updatePlanCmd(svc, ravi, 'RVB', p.id, p.version, { time: '08:00', reason: 'Earlier start' });
  assert.equal(u.plan.version, 2);
  const after = svc.listOrders(ravi, 'RVB').filter((o) => o.planId === p.id);
  assert.equal(after.find((o) => o.id === keep.id)!.status, 'ASSIGNED');
  assert.ok(u.canceledOrders >= orders.length - 2);
  const pastDue = after.filter((o) => Date.parse(o.dueAt) < START);
  assert.ok(pastDue.every((o) => o.status !== 'CANCELED'), 'past work is left alone');
  const run = svc.runPlanner(ravi, 'RVB');
  assert.ok(run.created > 0);
  const v2 = svc.listOrders(ravi, 'RVB').filter((o) => o.planId === p.id && o.status === 'OPEN' && Date.parse(o.dueAt) > START);
  assert.ok(v2.every((o) => o.title.endsWith('08:00)')), 'new orders use the new time');
  assert.equal(svc.runPlanner(ravi, 'RVB').created, 0, 'still idempotent');
});

test('plans: update checks reason, version and role', () => {
  const { svc } = fresh();
  const p = listPlansV2(svc, ravi, 'RVB')[0] as any;
  fails(() => updatePlanCmd(svc, ravi, 'RVB', p.id, p.version, { time: '08:00' }), 422, 'reason_required');
  fails(() => updatePlanCmd(svc, ravi, 'RVB', p.id, 99, { time: '08:00', reason: 'x y z' }), 412, 'version_conflict');
  fails(() => updatePlanCmd(svc, as('meera'), 'RVB', p.id, p.version, { time: '08:00', reason: 'x y z' }), 403, 'forbidden');
  fails(() => updatePlanCmd(svc, ravi, 'RVB', p.id, p.version, { unit: 'year', reason: 'x y z' }), 422, 'invalid_plan');
  const h = updatePlanCmd(svc, ravi, 'RVB', p.id, p.version, { enabled: false, reason: 'Pump retired' });
  assert.equal(h.plan.enabled, false);
  assert.equal(svc.runPlanner(ravi, 'RVB').created, 0, 'a disabled plan makes nothing');
});
