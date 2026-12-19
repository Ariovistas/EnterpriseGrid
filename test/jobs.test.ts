import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/server/db.js';
import { Jobs } from '../src/server/jobs.js';

function setup(leaseMs = 1000) {
  const clock = { t: 1_000_000, now() { return this.t; } };
  const jobs = new Jobs(openDb(), clock, leaseMs);
  return { jobs, clock };
}

test('jobs: enqueue, lease, complete', () => {
  const { jobs } = setup();
  const id = jobs.enqueue('rollup', null, { x: 1 });
  const l = jobs.lease('a')!;
  assert.equal(l.job.id, id);
  assert.equal(l.fence, 1);
  assert.equal(jobs.lease('b'), null, 'a leased job is not handed out twice');
  assert.equal(jobs.complete(l, { ok: true }), true);
  assert.equal(jobs.get(id)!.state, 'SUCCEEDED');
});

test('jobs: a job is not run before its time', () => {
  const { jobs, clock } = setup();
  jobs.enqueue('export', 's1', {}, { runAt: clock.t + 5000 });
  assert.equal(jobs.lease('a'), null);
  clock.t += 5000;
  assert.ok(jobs.lease('a'));
});

test('jobs: an expired lease is taken over with a higher fence and the old owner cannot finish', () => {
  const { jobs, clock } = setup(1000);
  jobs.enqueue('planner', 's1');
  const a = jobs.lease('a')!;
  clock.t += 1001;
  const b = jobs.lease('b')!;
  assert.equal(b.fence, a.fence + 1);
  assert.equal(jobs.complete(a, {}), false);
  assert.equal(jobs.fail(a, 'late'), null);
  assert.equal(jobs.complete(b, {}), true);
});

test('jobs: failures back off and then give up after max attempts', () => {
  const { jobs, clock } = setup();
  const id = jobs.enqueue('export', null, {}, { maxAttempts: 2 });
  const l1 = jobs.lease('a')!;
  assert.equal(jobs.fail(l1, 'boom'), 'RETRY_WAIT');
  assert.equal(jobs.lease('a'), null, 'waits for the backoff');
  clock.t += 60_000;
  const l2 = jobs.lease('a')!;
  assert.equal(l2.job.attempt, 2);
  assert.equal(jobs.fail(l2, 'boom again'), 'FAILED');
  assert.equal(jobs.get(id)!.error, 'boom again');
  clock.t += 3600_000;
  assert.equal(jobs.lease('a'), null);
});

test('jobs: singleton reuses an unfinished job of the same kind and site', () => {
  const { jobs } = setup();
  const a = jobs.enqueue('planner', 's1', {}, { singleton: true });
  assert.equal(jobs.enqueue('planner', 's1', {}, { singleton: true }), a);
  assert.notEqual(jobs.enqueue('planner', 's2', {}, { singleton: true }), a);
  const l = jobs.lease('w', ['planner'])!;
  jobs.complete(l, {});
  const l2 = jobs.lease('w', ['planner'])!;
  jobs.complete(l2, {});
  assert.notEqual(jobs.enqueue('planner', 's1', {}, { singleton: true }), a, 'a finished job is not reused');
});

test('jobs: runDue runs handlers and records failures', () => {
  const { jobs } = setup();
  jobs.enqueue('ok', null);
  jobs.enqueue('bad', null);
  const out = jobs.runDue('w', { ok: () => 1, bad: () => { throw new Error('nope'); } });
  assert.deepEqual(out.map((o) => `${o.kind}:${o.state}`).sort(), ['bad:RETRY_WAIT', 'ok:SUCCEEDED']);
  const st = jobs.stats();
  assert.equal(st.byState.SUCCEEDED, 1);
  assert.equal(st.queueDepth, 1);
});

test('jobs: kinds filter and cancel', () => {
  const { jobs } = setup();
  const id = jobs.enqueue('export', null);
  assert.equal(jobs.lease('w', ['planner']), null);
  assert.equal(jobs.cancel(id), true);
  assert.equal(jobs.lease('w'), null);
  assert.equal(jobs.cancel(id), false);
});

test('jobs: prune drops old finished jobs only', () => {
  const { jobs, clock } = setup();
  jobs.enqueue('a', null);
  const l = jobs.lease('w')!;
  jobs.complete(l, {});
  jobs.enqueue('b', null);
  clock.t += 8 * 86_400_000;
  assert.equal(jobs.prune(), 1);
  assert.ok(jobs.lease('w'), 'pending job survives');
});
