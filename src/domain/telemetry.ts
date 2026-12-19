// Telemetry simulator, sample validation and rollups (C09, C10).
// Values are decimal strings; arithmetic is fixed-scale so mean/min/max never drift.

import { addDec, cmpDec, Dec, formatDec, parseDec, roundDiv } from './decimal.js';

export const VALUE_SCALE = 3;

export interface Sample {
  sourceId: string;
  sampleId: string;
  channelId: string;
  eventAt: string; // RFC 3339
  sourceSeq: number;
  value: string;
  unit: string;
  simulated: boolean;
}

/** Small deterministic PRNG so a seed always gives the same trace. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimSpec {
  seed: number;
  sourceId: string;
  channelId: string;
  unit: string;
  startMs: number;
  stepSec: number;
  count: number;
  base: number;
  noise: number;
  /** Add `delta` to samples with index in [from, to). */
  faults?: { from: number; to: number; delta: number }[];
  /** Sample indexes to drop (a sensor dropout). */
  dropouts?: { from: number; to: number }[];
  firstSeq?: number;
}

export function simulate(spec: SimSpec): Sample[] {
  const rnd = mulberry32(spec.seed);
  const out: Sample[] = [];
  const seq0 = spec.firstSeq ?? 1;
  for (let i = 0; i < spec.count; i++) {
    const noise = (rnd() * 2 - 1) * spec.noise;
    if (spec.dropouts?.some((d) => i >= d.from && i < d.to)) continue;
    const delta = (spec.faults ?? []).filter((f) => i >= f.from && i < f.to).reduce((s, f) => s + f.delta, 0);
    const v = Math.max(0, spec.base + delta + noise);
    const seq = seq0 + i;
    out.push({
      sourceId: spec.sourceId,
      sampleId: `${spec.sourceId}-${seq}`,
      channelId: spec.channelId,
      eventAt: new Date(spec.startMs + i * spec.stepSec * 1000).toISOString(),
      sourceSeq: seq,
      value: v.toFixed(VALUE_SCALE),
      unit: spec.unit,
      simulated: true,
    });
  }
  return out;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export interface ChannelInfo {
  id: string;
  unit: string;
  sourceId: string;
}

/** Returns a rejection reason, or null when the sample is acceptable. */
export function checkSample(s: Partial<Sample>, ch: ChannelInfo | undefined, nowMs: number, retentionMs: number, maxSkewMs = 120_000): string | null {
  if (!s || typeof s !== 'object') return 'malformed';
  if (typeof s.sampleId !== 'string' || !/^[A-Za-z0-9._:-]{1,80}$/.test(s.sampleId)) return 'bad_sample_id';
  if (!ch) return 'unknown_channel';
  if (s.sourceId !== ch.sourceId) return 'source_not_registered_for_channel';
  if (s.unit !== ch.unit) return 'unit_mismatch';
  if (typeof s.eventAt !== 'string' || !RFC3339.test(s.eventAt) || Number.isNaN(Date.parse(s.eventAt))) return 'bad_timestamp';
  const t = Date.parse(s.eventAt);
  if (t > nowMs + maxSkewMs) return 'too_far_in_future';
  if (t < nowMs - retentionMs) return 'older_than_retention';
  if (!Number.isInteger(s.sourceSeq) || (s.sourceSeq as number) < 0) return 'bad_sequence';
  if (!parseDec(s.value, VALUE_SCALE)) return 'bad_value';
  return null;
}

export interface Bucket {
  bucketStart: string;
  count: number;
  min: string;
  max: string;
  mean: string;
  last: string;
}

interface Row {
  eventMs: number;
  sourceSeq: number;
  sampleId: string;
  value: string;
}

function latestKeyCmp(a: Row, b: Row): number {
  return a.eventMs - b.eventMs || a.sourceSeq - b.sourceSeq || (a.sampleId < b.sampleId ? -1 : a.sampleId > b.sampleId ? 1 : 0);
}

/** UTC buckets with count/min/max/mean/last. Empty buckets are omitted (a gap, never a zero). */
export function rollup(rows: Row[], bucketMs: number): Bucket[] {
  const groups = new Map<number, Row[]>();
  for (const r of rows) {
    const k = Math.floor(r.eventMs / bucketMs) * bucketMs;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(r);
  }
  return [...groups.keys()].sort((a, b) => a - b).map((k) => {
    const g = groups.get(k)!;
    let sum: Dec = { units: 0n, scale: VALUE_SCALE };
    let min = parseDec(g[0].value, VALUE_SCALE)!;
    let max = min;
    let last = g[0];
    for (const r of g) {
      const d = parseDec(r.value, VALUE_SCALE)!;
      sum = addDec(sum, d);
      if (cmpDec(d, min) < 0) min = d;
      if (cmpDec(d, max) > 0) max = d;
      if (latestKeyCmp(r, last) > 0) last = r;
    }
    const mean = { units: roundDiv(sum.units, BigInt(g.length)), scale: VALUE_SCALE };
    return { bucketStart: new Date(k).toISOString(), count: g.length, min: formatDec(min), max: formatDec(max), mean: formatDec(mean), last: last.value };
  });
}

/** Pick a bucket size from a ladder so a range has at most maxBuckets buckets. */
export function pickBucketMs(rangeMs: number, maxBuckets = 2000): number {
  const ladder = [10_000, 60_000, 300_000, 900_000, 3_600_000, 21_600_000, 86_400_000];
  return ladder.find((b) => rangeMs / b <= maxBuckets) ?? ladder[ladder.length - 1];
}

export type Freshness = 'FRESH' | 'STALE' | 'NO_DATA';
export function freshness(latestMs: number | null, staleAfterSec: number, nowMs: number): Freshness {
  if (latestMs === null) return 'NO_DATA';
  return nowMs - latestMs > staleAfterSec * 1000 ? 'STALE' : 'FRESH';
}

// ---- Stored rollups (C10): sum/count/min/max/last per bucket, combinable without raw rows ----

export interface Summary {
  count: number;
  sum: string;
  min: string;
  max: string;
  lastEventMs: number;
  lastSeq: number;
  lastSampleId: string;
  lastValue: string;
}

/** Summarize raw rows of one bucket. Returns null for an empty bucket (a gap, never a zero). */
export function summarize(rows: Row[]): Summary | null {
  if (!rows.length) return null;
  let sum: Dec = { units: 0n, scale: VALUE_SCALE };
  let min = parseDec(rows[0].value, VALUE_SCALE)!;
  let max = min;
  let last = rows[0];
  for (const r of rows) {
    const d = parseDec(r.value, VALUE_SCALE)!;
    sum = addDec(sum, d);
    if (cmpDec(d, min) < 0) min = d;
    if (cmpDec(d, max) > 0) max = d;
    if (latestKeyCmp(r, last) > 0) last = r;
  }
  return { count: rows.length, sum: formatDec(sum), min: formatDec(min), max: formatDec(max), lastEventMs: last.eventMs, lastSeq: last.sourceSeq, lastSampleId: last.sampleId, lastValue: last.value };
}

/** Combine summaries of adjacent buckets (e.g. 60 one-minute buckets into one hour). */
export function combine(parts: Summary[]): Summary | null {
  const ps = parts.filter((p) => p.count > 0);
  if (!ps.length) return null;
  let sum: Dec = { units: 0n, scale: VALUE_SCALE };
  let min = parseDec(ps[0].min, VALUE_SCALE)!;
  let max = parseDec(ps[0].max, VALUE_SCALE)!;
  let last = ps[0];
  let count = 0;
  for (const p of ps) {
    count += p.count;
    sum = addDec(sum, parseDec(p.sum, VALUE_SCALE)!);
    const lo = parseDec(p.min, VALUE_SCALE)!;
    const hi = parseDec(p.max, VALUE_SCALE)!;
    if (cmpDec(lo, min) < 0) min = lo;
    if (cmpDec(hi, max) > 0) max = hi;
    const a = { eventMs: p.lastEventMs, sourceSeq: p.lastSeq, sampleId: p.lastSampleId, value: p.lastValue };
    const b = { eventMs: last.lastEventMs, sourceSeq: last.lastSeq, sampleId: last.lastSampleId, value: last.lastValue };
    if (latestKeyCmp(a, b) > 0) last = p;
  }
  return { count, sum: formatDec(sum), min: formatDec(min), max: formatDec(max), lastEventMs: last.lastEventMs, lastSeq: last.lastSeq, lastSampleId: last.lastSampleId, lastValue: last.lastValue };
}

export function meanOf(s: Summary): string {
  const sum = parseDec(s.sum, VALUE_SCALE)!;
  return formatDec({ units: roundDiv(sum.units, BigInt(s.count)), scale: VALUE_SCALE });
}

/** Expected-vs-received coverage for a window: 1 means every expected reading arrived. */
export function coverage(received: number, windowMs: number, expectedIntervalSec: number): number {
  const expected = Math.floor(windowMs / (expectedIntervalSec * 1000));
  return expected <= 0 ? 0 : Math.min(1, received / expected);
}
