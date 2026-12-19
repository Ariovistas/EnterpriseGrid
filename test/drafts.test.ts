import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearDraft, getDraft, previewMerge, saveDraft } from '../src/server/drafts.js';
import { act, as, assignedOrder, fails, fresh, GOOD } from './helpers.js';

function setup() {
  const f = fresh();
  const o = assignedOrder(f.svc, f.s);
  const hash = f.svc.getTemplate(as('meera'), 'RVB', o.templateId).hash as string;
  return { ...f, o, hash };
}

test('drafts: create with If-Match 0, then update with the returned version', () => {
  const { svc, o, hash } = setup();
  assert.equal(getDraft(svc, as('meera'), 'RVB', o.id).version, 0);
  const d1 = saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: { vibration: '3.1' }, templateHash: hash });
  assert.equal(d1.version, 1);
  const d2 = saveDraft(svc, as('meera'), 'RVB', o.id, 1, { answers: { vibration: '3.2' }, templateHash: hash });
  assert.equal(d2.version, 2);
  assert.deepEqual(getDraft(svc, as('ravi'), 'RVB', o.id).answers, { vibration: '3.2' });
});

test('drafts: a stale version gets 412 with the current draft attached', () => {
  const { svc, o, hash } = setup();
  saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: { a: 1 }, templateHash: hash });
  try {
    saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: { a: 2 }, templateHash: hash });
    assert.fail('expected 412');
  } catch (e: any) {
    assert.equal(e.status, 412);
    assert.deepEqual(e.extra.current.answers, { a: 1 });
  }
});

test('drafts: If-Match is required', () => {
  const { svc, o, hash } = setup();
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, undefined, { answers: {}, templateHash: hash }), 428, 'if_match_required');
});

test('drafts: only the assignee writes; managers read; other technicians cannot read', () => {
  const { svc, o, hash } = setup();
  fails(() => saveDraft(svc, as('tomas'), 'RVB', o.id, 0, { answers: {}, templateHash: hash }), 403, 'forbidden');
  fails(() => saveDraft(svc, as('ravi'), 'RVB', o.id, 0, { answers: {}, templateHash: hash }), 403, 'forbidden');
  fails(() => getDraft(svc, as('tomas'), 'RVB', o.id), 403, 'forbidden');
  fails(() => getDraft(svc, as('lena'), 'RVB', o.id), 404, 'not_found');
  assert.equal(getDraft(svc, as('ravi'), 'RVB', o.id).version, 0);
});

test('drafts: a different template version is refused', () => {
  const { svc, o } = setup();
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: {}, templateHash: 'x'.repeat(64) }), 409, 'template_changed');
});

test('drafts: bad answers and oversize drafts are refused', () => {
  const { svc, o, hash } = setup();
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: [1] as any, templateHash: hash }), 422, 'invalid_answers');
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: { notes: 'x'.repeat(70_000) }, templateHash: hash }), 413, 'draft_too_large');
});

test('drafts: submit clears the draft and a closed order takes no new draft', () => {
  const { svc, o, hash } = setup();
  act(svc, 'meera', o.id, 'start');
  saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: GOOD, templateHash: hash });
  act(svc, 'meera', o.id, 'submit', { answers: GOOD });
  assert.equal(getDraft(svc, as('meera'), 'RVB', o.id).version, 0);
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: GOOD, templateHash: hash }), 409, 'invalid_state');
});

test('drafts: reopen restores the last submission with a version above any older device copy', () => {
  const { svc, o, hash } = setup();
  act(svc, 'meera', o.id, 'start');
  for (let v = 0; v < 3; v++) saveDraft(svc, as('meera'), 'RVB', o.id, v, { answers: { ...GOOD, notes: `v${v}` }, templateHash: hash });
  act(svc, 'meera', o.id, 'submit', { answers: GOOD });
  act(svc, 'ravi', o.id, 'reopen', { reason: 'Please add notes' });
  const d = getDraft(svc, as('meera'), 'RVB', o.id);
  assert.ok(d.version > 3, `version ${d.version}`);
  assert.equal(d.answers.vibration, '3.20');
  fails(() => saveDraft(svc, as('meera'), 'RVB', o.id, 3, { answers: {}, templateHash: hash }), 412, 'version_conflict');
});

test('drafts: merge preview against the server copy', () => {
  const { svc, o, hash } = setup();
  saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: { vibration: '3.10', notes: 'server' }, templateHash: hash });
  const p = previewMerge(svc, as('meera'), 'RVB', o.id, { base: { vibration: '3.1' }, local: { vibration: '3.1', notes: 'tablet' } });
  assert.equal(p.remoteVersion, 1);
  assert.deepEqual(p.conflicts.map((c) => c.field), ['notes']);
  assert.equal(p.origin.vibration, 'unchanged', '3.1 and 3.10 are the same at scale 2');
});

test('drafts: clearDraft removes it', () => {
  const { svc, o, hash } = setup();
  saveDraft(svc, as('meera'), 'RVB', o.id, 0, { answers: {}, templateHash: hash });
  clearDraft(svc, o.id);
  assert.equal(getDraft(svc, as('meera'), 'RVB', o.id).version, 0);
});
