import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflicts, freeSlots, overlaps } from '../src/domain/intervals.js';
import { mulberry32 } from '../src/domain/telemetry.js';

test('adjacent half-open slots do not conflict; enclosing and partial ones do', () => {
  assert.equal(overlaps({ start: 0, end: 10 }, { start: 10, end: 20 }), false);
  assert.equal(overlaps({ start: 0, end: 30 }, { start: 10, end: 20 }), true);
  assert.equal(overlaps({ start: 5, end: 15 }, { start: 10, end: 20 }), true);
  assert.throws(() => conflicts({ start: 5, end: 5 }, []), RangeError);
  assert.throws(() => conflicts({ start: 6, end: 5 }, []), RangeError);
});

test('sorted conflict scan agrees with the naive pairwise oracle on 2000 random cases', () => {
  const rnd = mulberry32(7);
  const r = (n: number) => Math.floor(rnd() * n);
  for (let c = 0; c < 2000; c++) {
    const existing = Array.from({ length: r(8) }, (_, i) => {
      const s = r(100);
      return { id: i, start: s, end: s + 1 + r(20) };
    });
    const s = r(100);
    const cand = { start: s, end: s + 1 + r(20) };
    const naive = existing.filter((e) => e.start < cand.end && cand.start < e.end).map((e) => e.id).sort();
    assert.deepEqual(conflicts(cand, existing).map((e) => e.id).sort(), naive);
  }
});

test('free slots match a brute-force unit grid', () => {
  const rnd = mulberry32(11);
  const r = (n: number) => Math.floor(rnd() * n);
  for (let c = 0; c < 500; c++) {
    const shift = { start: 10, end: 10 + 20 + r(40) };
    const busy = Array.from({ length: r(6) }, () => {
      const s = r(80);
      return { start: s, end: s + 1 + r(15) };
    });
    const dur = 1 + r(6);
    // brute force: maximal runs of free unit cells inside the shift
    const runs: { start: number; end: number }[] = [];
    let runStart: number | null = null;
    for (let t = shift.start; t <= shift.end; t++) {
      const free = t < shift.end && !busy.some((b) => b.start <= t && t < b.end);
      if (free && runStart === null) runStart = t;
      if (!free && runStart !== null) {
        runs.push({ start: runStart, end: t });
        runStart = null;
      }
    }
    assert.deepEqual(freeSlots([shift], busy, dur), runs.filter((x) => x.end - x.start >= dur));
  }
});
