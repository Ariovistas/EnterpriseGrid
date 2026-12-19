import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ABSENT, mergeAnswers, nextSyncState, resolveConflicts, sameValue, scalesOf, showSlot, SyncState } from '../src/domain/merge.js';

const S = { v: 2, t: 1 };

test('merge: untouched fields keep the base value', () => {
  const r = mergeAnswers({ a: 1 }, { a: 1 }, { a: 1 });
  assert.deepEqual(r.merged, { a: 1 });
  assert.equal(r.origin.a, 'unchanged');
  assert.equal(r.conflicts.length, 0);
});

test('merge: a change on one side wins', () => {
  assert.deepEqual(mergeAnswers({ a: 1 }, { a: 2 }, { a: 1 }).merged, { a: 2 });
  assert.equal(mergeAnswers({ a: 1 }, { a: 2 }, { a: 1 }).origin.a, 'local');
  assert.deepEqual(mergeAnswers({ a: 1 }, { a: 1 }, { a: 3 }).merged, { a: 3 });
  assert.equal(mergeAnswers({ a: 1 }, { a: 1 }, { a: 3 }).origin.a, 'remote');
});

test('merge: the same change on both sides is not a conflict', () => {
  const r = mergeAnswers({ a: 1 }, { a: 5 }, { a: 5 });
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.origin.a, 'both');
});

test('merge: different changes on both sides conflict', () => {
  const r = mergeAnswers({ a: 1 }, { a: 2 }, { a: 3 });
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].field, 'a');
  assert.equal(r.conflicts[0].local, 2);
  assert.equal(r.conflicts[0].remote, 3);
});

test('merge: a deleted field (absent) differs from an explicit null', () => {
  const del = mergeAnswers({ a: 1 }, {}, { a: 1 });
  assert.equal('a' in del.merged, false, 'local delete applies');
  const nul = mergeAnswers({ a: 1 }, { a: null }, { a: 1 });
  assert.equal(nul.merged.a, null);
  const both = mergeAnswers({ a: 1 }, {}, { a: null });
  assert.equal(both.conflicts.length, 1, 'delete vs null is a real disagreement');
  assert.equal(both.conflicts[0].local, ABSENT);
});

test('merge: field added on one side only', () => {
  assert.deepEqual(mergeAnswers({}, { n: 'x' }, {}).merged, { n: 'x' });
  assert.deepEqual(mergeAnswers({}, {}, { n: 'y' }).merged, { n: 'y' });
  assert.equal(mergeAnswers({}, { n: 'x' }, { n: 'y' }).conflicts.length, 1);
});

test('merge: decimals compare by value at the field scale', () => {
  assert.equal(sameValue('3.1', '3.10', 2), true);
  assert.equal(sameValue('3.1', '3.11', 2), false);
  assert.equal(sameValue('-0.0', '0', 1), true);
  const r = mergeAnswers({ v: '3.1' }, { v: '3.10' }, { v: '3.1' }, S);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.origin.v, 'unchanged');
});

test('merge: without a scale, strings compare exactly', () => {
  assert.equal(sameValue('3.1', '3.10'), false);
  assert.equal(sameValue(ABSENT, ABSENT), true);
  assert.equal(sameValue(ABSENT, null), false);
});

test('merge: objects and arrays compare canonically', () => {
  assert.equal(sameValue({ b: 1, a: 2 }, { a: 2, b: 1 }), true);
  assert.equal(sameValue([1, 2], [2, 1]), false);
});

test('merge: resolveConflicts applies each choice', () => {
  const r = mergeAnswers({ a: 1, b: 1, c: 1 }, { a: 2, b: 2, c: 2 }, { a: 3, b: 3, c: 3 });
  assert.deepEqual(resolveConflicts(r, { a: 'local', b: 'remote', c: 'base' }), { a: 2, b: 3, c: 1 });
});

test('merge: resolving to an absent side removes the field', () => {
  const r = mergeAnswers({ a: 1 }, {}, { a: 2 });
  assert.equal('a' in resolveConflicts(r, { a: 'local' }), false);
  assert.equal(resolveConflicts(r, { a: 'remote' }).a, 2);
});

test('merge: an unresolved conflict refuses to produce a result', () => {
  const r = mergeAnswers({ a: 1 }, { a: 2 }, { a: 3 });
  assert.throws(() => resolveConflicts(r, {}));
});

test('merge: scalesOf reads number fields only', () => {
  assert.deepEqual(scalesOf({ fields: [{ id: 'x', type: 'number', scale: 2 }, { id: 'y', type: 'text' }, { id: 'z', type: 'number' }] as any }), { x: 2, z: 0 });
});

test('merge: showSlot makes ABSENT JSON-safe', () => {
  assert.deepEqual(showSlot(ABSENT), { present: false });
  assert.deepEqual(showSlot(null), { present: true, value: null });
});

test('merge: is symmetric in local and remote (conflicts and merged keys)', () => {
  const base = { a: 1, b: 2, c: 3, d: 4 };
  const l = { a: 1, b: 9, c: 7 };
  const r = { a: 5, b: 2, c: 8, d: 4, e: 1 };
  const x = mergeAnswers(base, l, r);
  const y = mergeAnswers(base, r, l);
  assert.deepEqual(x.conflicts.map((c) => c.field), y.conflicts.map((c) => c.field));
  assert.deepEqual(Object.keys(x.merged).sort(), Object.keys(y.merged).sort());
});

test('sync lifecycle: happy path and stale upload', () => {
  const path: [SyncState, any, SyncState][] = [
    ['LOCAL_DRAFT', 'reconnect', 'REAUTH_REQUIRED'],
    ['REAUTH_REQUIRED', 'session_ok', 'FETCH_CURRENT'],
    ['FETCH_CURRENT', 'fetched_conflicts', 'MERGE_REQUIRED'],
    ['MERGE_REQUIRED', 'choices_made', 'READY'],
    ['READY', 'upload', 'SUBMIT_PENDING'],
    ['SUBMIT_PENDING', 'upload', 'SUBMIT_PENDING'],
    ['SUBMIT_PENDING', 'upload_stale', 'CONFLICT'],
    ['CONFLICT', 'session_ok', 'FETCH_CURRENT'],
    ['FETCH_CURRENT', 'fetched_clean', 'READY'],
    ['READY', 'upload', 'SUBMIT_PENDING'],
    ['SUBMIT_PENDING', 'upload_ok', 'ACKNOWLEDGED'],
  ];
  for (const [from, input, to] of path) assert.equal(nextSyncState(from, input), to, `${from} --${input}-->`);
});

test('sync lifecycle: no shortcut from a local draft to an upload, and REJECTED is final', () => {
  assert.equal(nextSyncState('LOCAL_DRAFT', 'upload'), null);
  assert.equal(nextSyncState('FETCH_CURRENT', 'template_changed'), 'REJECTED');
  for (const i of ['reconnect', 'session_ok', 'upload', 'edit'] as const) assert.equal(nextSyncState('REJECTED', i), null);
});
