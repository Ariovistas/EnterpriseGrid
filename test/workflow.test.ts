import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, checkTransition, Role, STATUSES } from '../src/domain/workflow.js';

// Independent expectation table: action -> [allowed from-states, resulting state, manager-only?]
const EXPECT: Record<string, [string[], string, boolean]> = {
  assign: [['OPEN', 'ASSIGNED'], 'ASSIGNED', true],
  unassign: [['ASSIGNED'], 'OPEN', true],
  start: [['ASSIGNED'], 'IN_PROGRESS', false],
  submit: [['IN_PROGRESS'], 'SUBMITTED', false],
  approve: [['SUBMITTED'], 'APPROVED', true],
  reopen: [['SUBMITTED', 'APPROVED'], 'IN_PROGRESS', true],
  cancel: [['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED'], 'CANCELED', true],
};
const ROLES: Role[] = ['admin', 'manager', 'technician', 'viewer'];

test('every state x action x role x assignee combination matches the table', () => {
  let n = 0;
  for (const s of STATUSES) for (const a of ACTIONS) for (const role of ROLES) for (const isAssignee of [true, false]) {
    n++;
    const r = checkTransition(s, a, { role, isAssignee, reason: 'because' });
    const [from, to, mgr] = EXPECT[a];
    const roleOk = mgr ? role === 'admin' || role === 'manager' : role === 'technician' && isAssignee;
    if (!from.includes(s)) assert.equal(r.ok ? 'ok' : r.code, 'invalid_transition', `${s} ${a}`);
    else if (!roleOk) assert.equal(r.ok ? 'ok' : r.code, 'forbidden', `${s} ${a} ${role}`);
    else assert.deepEqual(r, { ok: true, to });
  }
  assert.equal(n, 6 * 7 * 4 * 2);
});

test('closed states only leave through reopen; cancel and reopen need a reason', () => {
  for (const a of ACTIONS) {
    const r = checkTransition('CANCELED', a, { role: 'admin', isAssignee: true, reason: 'x y z' });
    assert.equal(r.ok, false);
  }
  assert.equal((checkTransition('OPEN', 'cancel', { role: 'manager', isAssignee: false }) as any).code, 'reason_required');
  assert.equal((checkTransition('APPROVED', 'reopen', { role: 'manager', isAssignee: false, reason: '  ' }) as any).code, 'reason_required');
});
