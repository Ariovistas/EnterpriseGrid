import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBackup, diagnostics, listBackups, listMembers, removeMember, setMemberRole, verifyBackup, verifyBackupFile } from '../src/server/admin.js';
import { getDraft, saveDraft } from '../src/server/drafts.js';
import { as, assignedOrder, fails, fresh } from './helpers.js';

const asha = as('asha');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'eg-bak-'));

test('members: only admins manage; roles need a reason; the last admin stays', () => {
  const { svc } = fresh();
  assert.ok(listMembers(svc, asha, 'RVB').some((m: any) => m.id === 'ravi' && m.role === 'manager'));
  fails(() => listMembers(svc, as('ravi'), 'RVB'), 403, 'forbidden');
  fails(() => setMemberRole(svc, asha, 'RVB', 'dev', 'manager', ''), 422, 'reason_required');
  fails(() => setMemberRole(svc, asha, 'RVB', 'dev', 'owner', 'x'), 422, 'invalid_role');
  fails(() => setMemberRole(svc, asha, 'RVB', 'nobody', 'viewer', 'x'), 404, 'not_found');
  fails(() => setMemberRole(svc, asha, 'RVB', 'asha', 'viewer', 'stepping down'), 409, 'last_admin');
  const r = setMemberRole(svc, asha, 'RVB', 'dev', 'manager', 'Covering for Ravi');
  assert.deepEqual([r.previous, r.role], ['viewer', 'manager']);
  const add = setMemberRole(svc, asha, 'NGD', 'tomas', 'technician', 'Helping at Northgate');
  assert.equal(add.previous, null);
  assert.ok(svc.auditLog(asha, 'RVB').some((a: any) => a.action === 'member.role'));
});

test('members: removing someone returns their open work to the queue and drops their drafts', () => {
  const { svc, s } = fresh();
  const o = assignedOrder(svc, s, 'tomas');
  const hash = svc.getTemplate(as('tomas'), 'RVB', o.templateId).hash as string;
  saveDraft(svc, as('tomas'), 'RVB', o.id, 0, { answers: { notes: 'half done' }, templateHash: hash });
  const r = removeMember(svc, asha, 'RVB', 'tomas', 'Moved to another plant');
  assert.equal(r.ordersReturned, 1);
  const after = svc.getOrder(as('ravi'), 'RVB', o.id);
  assert.equal(after.status, 'OPEN');
  assert.equal(after.assignee, null);
  assert.equal(getDraft(svc, as('ravi'), 'RVB', o.id).version, 0);
  fails(() => svc.listOrders(as('tomas'), 'RVB'), 404, 'not_found');
  fails(() => removeMember(svc, asha, 'RVB', 'tomas', 'again'), 404, 'not_found');
  fails(() => removeMember(svc, asha, 'RVB', 'asha', 'leaving'), 409, 'last_admin');
});

test('diagnostics: admin only, with schema, storage, jobs and stream', () => {
  const { svc } = fresh();
  fails(() => diagnostics(svc, as('ravi'), 'RVB'), 403, 'forbidden');
  const d: any = diagnostics(svc, asha, 'RVB');
  assert.equal(d.schemaVersion, 2);
  assert.equal(typeof d.storage.rows.work_order, 'number');
  assert.ok(d.storage.databaseBytes > 0);
  assert.equal(d.planner.enabledPlans, 1);
  assert.ok('jobs' in d && 'stream' in d && 'rollups' in d);
});

test('backups: write, list and verify a consistent copy', () => {
  const { svc } = fresh();
  const dir = tmp();
  fails(() => createBackup(svc, as('ravi'), 'RVB', dir), 403, 'forbidden');
  const b = createBackup(svc, asha, 'RVB', dir);
  assert.equal(b.schemaVersion, 2);
  assert.ok(fs.existsSync(path.join(dir, `${b.id}.manifest.json`)));
  const v = verifyBackup(svc, asha, 'RVB', b.id, dir);
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(listBackups(svc, asha, 'RVB')[0].verified, true);
  fails(() => verifyBackup(svc, asha, 'RVB', 'bak_nope', dir), 404, 'not_found');
});

test('backups: a changed row or a changed file is caught', () => {
  const { svc } = fresh();
  const dir = tmp();
  const b = createBackup(svc, asha, 'RVB', dir);
  const file = path.join(dir, b.file);
  const db = new DatabaseSync(file);
  db.exec("UPDATE asset SET name = 'tampered' WHERE id = (SELECT id FROM asset ORDER BY id LIMIT 1)");
  db.close();
  const v = verifyBackupFile(file, path.join(dir, `${b.id}.manifest.json`));
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes('file hash')));
  assert.ok(v.problems.some((p) => p.startsWith('asset: row content')));
  fs.rmSync(file);
  fails(() => verifyBackup(svc, asha, 'RVB', b.id, dir), 410, 'backup_missing');
});
