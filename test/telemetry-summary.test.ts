import { test } from 'node:test';
import assert from 'node:assert/strict';
import { combine, coverage, meanOf, summarize } from '../src/domain/telemetry.js';

const rows = (vals: string[], t0 = 0) => vals.map((value, i) => ({ value, eventMs: t0 + i * 10_000, sourceSeq: i + 1, sampleId: `s${t0 + i}` }));

test('summary: count, sum, min, max and last in exact decimals', () => {
  const s = summarize(rows(['1.100', '2.200', '0.300']) as any)!;
  assert.equal(s.count, 3);
  assert.equal(s.sum, '3.600');
  assert.equal(s.min, '0.300');
  assert.equal(s.max, '2.200');
  assert.equal(meanOf(s), '1.200');
});

test('summary: empty input is null, never zero', () => {
  assert.equal(summarize([]), null);
  assert.equal(combine([]), null);
});

test('summary: combining parts equals summarizing everything (any split)', () => {
  const vals = Array.from({ length: 37 }, (_, i) => ((i * 7919) % 1000 / 100).toFixed(3));
  const all = summarize(rows(vals) as any)!;
  for (const cut of [1, 5, 18, 36]) {
    const a = summarize(rows(vals.slice(0, cut)) as any)!;
    const b = summarize(rows(vals.slice(cut), cut * 10_000) as any)!;
    const c = combine([a, b])!;
    assert.equal(c.count, all.count);
    assert.equal(c.sum, all.sum);
    assert.equal(c.min, all.min);
    assert.equal(c.max, all.max);
  }
});

test('summary: 0.1 + 0.2 is exactly 0.3', () => {
  assert.equal(summarize(rows(['0.100', '0.200']) as any)!.sum, '0.300');
});

test('coverage: received over expected, capped at 1', () => {
  assert.equal(coverage(30, 300_000, 10), 1);
  assert.equal(coverage(15, 300_000, 10), 0.5);
  assert.equal(coverage(99, 300_000, 10), 1);
  assert.equal(coverage(1, 5_000, 10), 0);
});
