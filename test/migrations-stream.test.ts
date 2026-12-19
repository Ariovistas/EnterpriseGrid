import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, MIGRATIONS, openDb, schemaVersion, SCHEMA_VERSION } from '../src/server/db.js';
import { Service } from '../src/server/service.js';
import { seed } from '../src/server/seed.js';
import { pruneJournal, readStream, snapshot } from '../src/server/streaming.js';
import { tick } from '../src/server/worker.js';
import { as, fresh, START } from './helpers.js';

const ravi = as('ravi');

test('migrations: a 0.1 (v1) database upgrades in place and keeps its data', () => {
  const db = openDb(':memory:', { migrateTo: 1 });
  assert.equal(schemaVersion(db), 1);
  const clock = { t: START, now() { return this.t; } };
  db.exec("INSERT INTO site (id, code, name, tz) VALUES ('site_x', 'X', 'Old site', 'UTC')");
  assert.deepEqual(migrate(db), [2]);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.deepEqual(migrate(db), [], 'running again does nothing');
  const row = db.prepare("SELECT code, journal_floor FROM site WHERE id = 'site_x'").get() as any;
  assert.deepEqual([row.code, row.journal_floor], ['X', 0]);
  for (const t of ['aggregate', 'job', 'order_draft', 'export_job', 'backup_record']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t), t);
  }
  assert.ok(new Service(db, clock));
  assert.equal(MIGRATIONS.map((m) => m.version).join(), '1,2');
});

test('migrations: a fresh database is at the latest version and seeds', () => {
  const svc = new Service(openDb());
  seed(svc);
  assert.equal(schemaVersion(svc.db), SCHEMA_VERSION);
});

test('stream: snapshot cursor + events after it are exactly the later changes', () => {
  const { svc, s } = fresh();
  const snap = snapshot(svc, ravi, 'RVB', 'maintenance');
  assert.ok(Array.isArray((snap.data as any).orders));
  const o = svc.createOrder(ravi, 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: 'After snapshot', dueAt: '2026-12-15T00:00:00Z' });
  const r = readStream(svc, ravi, 'RVB', snap.cursor);
  assert.equal(r.kind, 'events');
  if (r.kind === 'events') assert.ok(r.events.some((e) => e.resourceId === o.id));
  const empty = readStream(svc, ravi, 'RVB', (r as any).last);
  assert.equal(empty.kind === 'events' && empty.events.length, 0);
});

test('stream: a cursor below the journal floor gets a reset, not a silent gap', () => {
  const { svc, s, clock } = fresh();
  for (let i = 0; i < 3; i++) svc.createOrder(ravi, 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: `n${i}`, dueAt: '2026-12-15T00:00:00Z' });
  clock.t += 2 * 3600_000;
  const pruned = pruneJournal(svc, 3600_000);
  const rvb = pruned.find((p) => p.site === 'RVB')!;
  assert.ok(rvb.deleted > 0 && rvb.floor > 0);
  const r = readStream(svc, ravi, 'RVB', 0);
  assert.equal(r.kind, 'reset');
  const fromFloor = readStream(svc, ravi, 'RVB', rvb.floor);
  assert.equal(fromFloor.kind, 'events');
  assert.equal(readStream(svc, ravi, 'RVB', 10 ** 9).kind, 'reset', 'a cursor from the future also resets');
});

test('stream: prune keeps the newest entries when asked', () => {
  const { svc, clock } = fresh();
  clock.t += 48 * 3600_000;
  const before = (svc.one("SELECT last_seq FROM site WHERE code='RVB'") as any).last_seq;
  const p = pruneJournal(svc, 3600_000, 5).find((x) => x.site === 'RVB')!;
  assert.equal(p.floor, before - 5);
  assert.equal(readStream(svc, ravi, 'RVB', before - 5).kind, 'events');
});

test('worker tick: queues periodic jobs once and runs them', () => {
  const { svc, clock } = fresh();
  const first = tick(svc, 'w1');
  assert.ok(first.length >= 5 && first.every((j) => j.state === 'SUCCEEDED'), JSON.stringify(first));
  const second = tick(svc, 'w1');
  assert.equal(second.length, 0, 'nothing is due again straight away');
  clock.t += 20_000;
  assert.deepEqual(tick(svc, 'w1').map((j) => j.kind), ['rollup'], 'only the 15-second rollup comes due');
  const ran = svc.all("SELECT kind, state FROM job ORDER BY created_at");
  assert.ok(ran.every((j: any) => j.state === 'SUCCEEDED'), JSON.stringify(ran));
  assert.ok(svc.auditLog(as('asha'), 'RVB').some((a: any) => a.action === 'planner.run'));
});
