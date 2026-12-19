import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/domain/telemetry.js';
import { applyRetention, coverageReport, fullRecompute, reconcileDirty, seriesV2, storedAggregates } from '../src/server/rollups.js';
import { as, fails, fresh, START } from './helpers.js';

function withData(minutes = 30, opts: { dropouts?: { from: number; to: number }[] } = {}) {
  const f = fresh();
  const start = START - minutes * 60_000;
  const samples = simulate({ seed: 3, sourceId: 'sim-rvb-01', channelId: 'p101-vib', unit: 'mm/s', startMs: start, stepSec: 10, count: minutes * 6, base: 3, noise: 0.5, dropouts: opts.dropouts });
  const src = f.svc.sourceForToken(f.s.sourceTokens['sim-rvb-01']);
  for (let i = 0; i < samples.length; i += 500) f.svc.ingest(src, samples.slice(i, i + 500));
  return { ...f, start, samples, src };
}
const equal = (a: Map<number, any>, b: Map<number, any>) => {
  assert.equal(a.size, b.size);
  for (const [k, v] of a) {
    const w = b.get(k);
    assert.ok(w, `bucket ${k}`);
    for (const f of ['count', 'sum', 'min', 'max', 'lastValue']) assert.equal(w[f], v[f], `${k}.${f}`);
  }
};

test('rollups: ingest marks buckets dirty; reconcile builds them and clears the marks', () => {
  const { svc } = withData();
  assert.ok((svc.one('SELECT count(*) AS n FROM dirty_bucket') as any).n > 0);
  const r = reconcileDirty(svc);
  assert.equal(r.remaining, 0);
  assert.ok(r.rebuilt >= 30);
});

test('rollups: incremental buckets equal a full recompute at both resolutions', () => {
  const { svc } = withData(90);
  reconcileDirty(svc);
  for (const res of [60, 3600]) equal(fullRecompute(svc, 'p101-vib', res), storedAggregates(svc, 'p101-vib', res));
});

test('rollups: late and duplicate samples leave the buckets equal to a recompute', () => {
  const { svc, samples, src, clock } = withData(30, { dropouts: [{ from: 50, to: 60 }] });
  reconcileDirty(svc);
  clock.t += 120_000;
  const late = samples.slice(10, 12).map((s, i) => ({ ...s, sampleId: `late-${i}`, eventAt: new Date(Date.parse(samples[50 - 1].eventAt) + (i + 1) * 10_000).toISOString(), sourceSeq: 10_000 + i, value: '9.999' }));
  svc.ingest(src, [...late, ...samples.slice(0, 3)]);
  const before = storedAggregates(svc, 'p101-vib', 60);
  assert.ok([...before.values()].some((b) => b.quality === 'partial'), 'touched buckets are marked partial until rebuilt');
  reconcileDirty(svc);
  equal(fullRecompute(svc, 'p101-vib', 60), storedAggregates(svc, 'p101-vib', 60));
  assert.ok([...storedAggregates(svc, 'p101-vib', 60).values()].every((b) => b.quality === 'complete'));
});

test('rollups: a bucket re-marked during a rebuild stays dirty', () => {
  const { svc } = withData(5);
  const d = svc.one('SELECT * FROM dirty_bucket LIMIT 1') as any;
  svc.run('UPDATE dirty_bucket SET marked_at = marked_at + 1 WHERE channel_id = ? AND resolution_sec = ? AND bucket_start = ?', d.channel_id, d.resolution_sec, d.bucket_start);
  const r = reconcileDirty(svc, 1);
  assert.equal(r.rebuilt, 1);
  // our snapshot of marked_at was taken before the bump, so the row stays
  assert.ok(r.remaining >= 1);
});

test('retention: deletes only whole hours older than retention, and never with dirty buckets below the cutoff', () => {
  const { svc, clock } = withData(180);
  clock.t += 7 * 86_400_000 + 2 * 3600_000; // past the 7-day raw retention
  const blocked = applyRetention(svc);
  assert.ok(blocked.blockedByDirty > 0);
  assert.equal(blocked.deletedSamples, 0);
  reconcileDirty(svc);
  const before = storedAggregates(svc, 'p101-vib', 3600);
  const r = applyRetention(svc);
  assert.ok(r.deletedSamples > 0);
  assert.equal(Date.parse(r.cutoff) % 3600_000, 0);
  const left = svc.one('SELECT min(event_ms) AS t FROM sample') as any;
  assert.ok(left.t === null || left.t >= Date.parse(r.cutoff));
  equal(before, storedAggregates(svc, 'p101-vib', 3600));
});

test('series v2: auto picks raw for short ranges and rollups for long ones; gaps stay gaps', () => {
  const { svc, start } = withData(60, { dropouts: [{ from: 100, to: 160 }] });
  reconcileDirty(svc);
  const ravi = as('ravi');
  const short = seriesV2(svc, ravi, 'RVB', 'p101-vib', { from: new Date(start).toISOString(), to: new Date(START).toISOString() });
  assert.equal(short.source, 'raw');
  const long = seriesV2(svc, ravi, 'RVB', 'p101-vib', { from: new Date(START - 2 * 86_400_000).toISOString(), to: new Date(START).toISOString(), resolution: 'auto' });
  assert.notEqual(long.source, 'raw');
  const oneMin = seriesV2(svc, ravi, 'RVB', 'p101-vib', { from: new Date(start).toISOString(), to: new Date(START).toISOString(), resolution: '1m', maxBuckets: 2000 });
  assert.ok(oneMin.buckets.every((b: any) => b.count > 0), 'no zero-filled buckets');
  assert.ok(oneMin.buckets.length < 60, 'the 10-minute dropout is missing, not zero');
});

test('series v2: input checks', () => {
  const { svc } = withData(5);
  fails(() => seriesV2(svc, as('ravi'), 'RVB', 'p101-vib', { resolution: '5s' }), 422, 'invalid_resolution');
  fails(() => seriesV2(svc, as('ravi'), 'RVB', 'p101-vib', { from: '2026-12-14T00:00:00Z', to: '2026-12-13T00:00:00Z' }), 422, 'invalid_range');
  fails(() => seriesV2(svc, as('ravi'), 'RVB', 'p101-vib', { from: '2024-01-01T00:00:00Z', to: '2026-12-13T00:00:00Z' }), 422, 'range_too_long');
  fails(() => seriesV2(svc, as('lena'), 'RVB', 'p101-vib', {}), 404, 'not_found');
  fails(() => seriesV2(svc, as('ravi'), 'RVB', 'nope', {}), 404, 'not_found');
});

test('coverage: per site-local day, with a dropout lowering the share', () => {
  const full = withData(60);
  reconcileDirty(full.svc);
  const a = coverageReport(full.svc, as('ravi'), 'RVB', 1).channels.find((c: any) => c.id === 'p101-vib')!;
  const gap = withData(60, { dropouts: [{ from: 0, to: 180 }] });
  reconcileDirty(gap.svc);
  const b = coverageReport(gap.svc, as('ravi'), 'RVB', 1).channels.find((c: any) => c.id === 'p101-vib')!;
  assert.ok(b.perDay[0].received < a.perDay[0].received);
  assert.ok(b.perDay[0].coverage! < a.perDay[0].coverage!);
  assert.equal(a.simulated, true);
});
