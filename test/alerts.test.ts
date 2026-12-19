import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AlertRule, initialState, replay, step, validateRule } from '../src/domain/alerts.js';
import { mulberry32 } from '../src/domain/telemetry.js';

const HIGH: AlertRule = { id: 'r', version: 1, direction: 'high', activation: '7.100', clear: '5.000', dwellSec: 60, maxGapSec: 30 };
const series = (vals: (number | null)[], stepSec = 10) =>
  vals.flatMap((v, i) => (v === null ? [] : [{ eventMs: i * stepSec * 1000, sampleId: `s${i}`, value: v.toFixed(3) }]));
const kinds = (evs: { kind: string }[]) => evs.map((e) => e.kind);

test('rule validation demands a hysteresis band in the right direction', () => {
  assert.deepEqual(validateRule(HIGH), []);
  assert.equal(validateRule({ ...HIGH, clear: '7.100' }).length, 1);
  assert.equal(validateRule({ ...HIGH, direction: 'low', activation: '2', clear: '1' }).length, 1);
  assert.deepEqual(validateRule({ ...HIGH, direction: 'low', activation: '2', clear: '3' }), []);
});

test('the activation value itself breaches, and dwell must be met by consecutive breaching readings', () => {
  // 7.1 at t=0..60 s -> active at 60 s exactly
  const { state, events } = replay(HIGH, series([7.1, 7.1, 7.1, 7.1, 7.1, 7.1, 7.1]));
  assert.deepEqual(kinds(events), ['activated']);
  assert.equal((events[0] as any).atMs, 60_000);
  assert.equal(state.phase, 'ACTIVE');
  // a dip below activation resets the pending timer
  const r2 = replay(HIGH, series([8, 8, 8, 6, 8, 8, 8, 8, 8, 8, 8]));
  assert.deepEqual(kinds(r2.events), ['pending_reset', 'activated']);
  assert.equal((r2.events[1] as any).atMs, 100_000);
});

test('hysteresis: the alert stays active between clear and activation and resolves at the clear level', () => {
  const { events, state } = replay(HIGH, series([8, 8, 8, 8, 8, 8, 8, 6, 5.5, 5.001, 5.0, 3]));
  assert.deepEqual(kinds(events), ['activated', 'resolved']);
  assert.equal((events[1] as any).atMs, 100_000);
  assert.equal(state.phase, 'NORMAL');
});

test('a gap resets a pending breach and marks an active one UNKNOWN', () => {
  const r1 = replay(HIGH, series([8, 8, 8, null, null, null, 8, 8]));
  assert.deepEqual(kinds(r1.events), ['pending_reset']);
  assert.equal(r1.state.phase, 'PENDING');
  const r2 = replay(HIGH, series([8, 8, 8, 8, 8, 8, 8, null, null, null, 8]));
  assert.deepEqual(kinds(r2.events), ['activated', 'condition_unknown', 'condition_true']);
});

test('late and duplicate readings cannot open a second episode', () => {
  const s = series([8, 8, 8, 8, 8, 8, 8, 8]);
  const once = replay(HIGH, s);
  const twice = replay(HIGH, s, once.state);
  assert.deepEqual(kinds(twice.events), Array(s.length).fill('late_sample'));
  assert.deepEqual(twice.state.episodeKey, once.state.episodeKey);
  const late = step(HIGH, once.state, { eventMs: 5_000, sampleId: 'late', value: '1.000' });
  assert.equal(late.state.phase, 'ACTIVE');
});

test('low alarms mirror high alarms', () => {
  const LOW: AlertRule = { ...HIGH, direction: 'low', activation: '1.000', clear: '2.000' };
  assert.deepEqual(kinds(replay(LOW, series([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 1.5, 2.0])).events), ['activated', 'resolved']);
});

test('feeding random batches gives the same result as one ordered replay (500 traces)', () => {
  const rnd = mulberry32(99);
  for (let c = 0; c < 500; c++) {
    const vals = Array.from({ length: 60 }, () => (rnd() < 0.08 ? null : 2 + rnd() * 8));
    const s = series(vals);
    const full = replay(HIGH, s);
    let state = initialState();
    const events = [];
    for (let i = 0; i < s.length; ) {
      const n = 1 + Math.floor(rnd() * 7);
      const out = replay(HIGH, s.slice(i, i + n), state);
      state = out.state;
      events.push(...out.events);
      i += n;
    }
    assert.deepEqual(events, full.events);
    assert.deepEqual(state, full.state);
  }
});
