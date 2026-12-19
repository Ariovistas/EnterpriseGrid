import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSample, freshness, mulberry32, pickBucketMs, rollup, simulate } from '../src/domain/telemetry.js';

const spec = { seed: 5, sourceId: 'src', channelId: 'ch', unit: 'mm/s', startMs: Date.parse('2027-01-01T00:00:00Z'), stepSec: 10, count: 50, base: 3, noise: 0.5 };

test('the simulator is repeatable for a seed and labels its samples', () => {
  assert.deepEqual(simulate(spec), simulate(spec));
  assert.notDeepEqual(simulate(spec), simulate({ ...spec, seed: 6 }));
  assert.ok(simulate(spec).every((s) => s.simulated && /^\d+\.\d{3}$/.test(s.value)));
  assert.equal(simulate({ ...spec, dropouts: [{ from: 10, to: 20 }] }).length, 40);
});

test('sample checks: unit, channel ownership, timestamps, retention and future skew', () => {
  const ch = { id: 'ch', unit: 'mm/s', sourceId: 'src' };
  const now = Date.parse('2027-01-01T00:10:00Z');
  const ok = simulate(spec)[0];
  assert.equal(checkSample(ok, ch, now, 86_400_000), null);
  assert.equal(checkSample({ ...ok, unit: 'in/s' }, ch, now, 86_400_000), 'unit_mismatch');
  assert.equal(checkSample(ok, undefined, now, 86_400_000), 'unknown_channel');
  assert.equal(checkSample({ ...ok, sourceId: 'other' }, ch, now, 86_400_000), 'source_not_registered_for_channel');
  assert.equal(checkSample({ ...ok, eventAt: '2027-01-01 00:00' }, ch, now, 86_400_000), 'bad_timestamp');
  assert.equal(checkSample({ ...ok, eventAt: '2027-01-01T00:13:00Z' }, ch, now, 86_400_000), 'too_far_in_future');
  assert.equal(checkSample({ ...ok, eventAt: '2026-12-01T00:00:00+05:30' }, ch, now, 86_400_000), 'older_than_retention');
  assert.equal(checkSample({ ...ok, value: 'NaN' }, ch, now, 86_400_000), 'bad_value');
});

test('rollup matches a naive recomputation, ignores input order, and keeps gaps as gaps', () => {
  const rnd = mulberry32(3);
  for (let c = 0; c < 200; c++) {
    const rows = Array.from({ length: 1 + Math.floor(rnd() * 80) }, (_, i) => ({ eventMs: Math.floor(rnd() * 600) * 1000, sourceSeq: i, sampleId: `s${i}`, value: (rnd() * 20).toFixed(3) }));
    const shuffled = [...rows].sort(() => rnd() - 0.5);
    const got = rollup(shuffled, 60_000);
    assert.deepEqual(got, rollup(rows, 60_000));
    for (const b of got) {
      const inB = rows.filter((r) => Math.floor(r.eventMs / 60_000) * 60_000 === Date.parse(b.bucketStart));
      const milli = inB.map((r) => Math.round(Number(r.value) * 1000));
      assert.equal(b.count, inB.length);
      assert.equal(Math.round(Number(b.min) * 1000), Math.min(...milli));
      assert.equal(Math.round(Number(b.max) * 1000), Math.max(...milli));
      const sum = milli.reduce((s, x) => s + x, 0);
      assert.ok(Math.abs(Number(b.mean) * 1000 - sum / inB.length) <= 0.5 + 1e-6);
      const latest = [...inB].sort((x, y) => x.eventMs - y.eventMs || x.sourceSeq - y.sourceSeq).pop()!;
      assert.equal(b.last, latest.value);
    }
    const starts = got.map((b) => Date.parse(b.bucketStart));
    assert.ok(starts.every((s, i) => i === 0 || s > starts[i - 1]));
  }
});

test('bucket ladder and freshness', () => {
  assert.equal(pickBucketMs(3600_000, 300), 60_000);
  assert.equal(pickBucketMs(1800_000, 6), 300_000);
  assert.equal(freshness(null, 60, 0), 'NO_DATA');
  assert.equal(freshness(0, 60, 60_000), 'FRESH');
  assert.equal(freshness(0, 60, 60_001), 'STALE');
});
