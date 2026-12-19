// Stored telemetry rollups, late data and retention (C10, C17).
//
// Ingest marks the 1-minute and 1-hour buckets a sample lands in as dirty (in the same transaction
// as the sample). The rollup job rebuilds each dirty bucket from the raw rows, so a late or
// out-of-order sample is folded in exactly once and a duplicate changes nothing. While a bucket is
// dirty it is shown as "partial". Retention deletes raw rows only for whole hours that are older than
// the retention window and have no dirty buckets left, so hourly aggregates outlive raw data.

import { ApiError, Ctx, Service } from './service.js';
import { tx } from './db.js';
import { dateToDays, daysToDate, localToUtc } from '../domain/time.js';
import { combine, coverage, freshness, meanOf, pickBucketMs, rollup, Summary, summarize } from '../domain/telemetry.js';

export const RESOLUTIONS = [60, 3600] as const;

type Row = Record<string, any>;

function rawRows(svc: Service, channelId: string, from: number, to: number) {
  return svc.all('SELECT event_ms AS eventMs, source_seq AS sourceSeq, sample_id AS sampleId, value FROM sample WHERE channel_id = ? AND event_ms >= ? AND event_ms < ?', channelId, from, to) as any[];
}

/** Rebuild up to `limit` dirty buckets. Each rebuild is its own small transaction. */
export function reconcileDirty(svc: Service, limit = 2000): { rebuilt: number; emptied: number; remaining: number } {
  let rebuilt = 0;
  let emptied = 0;
  const dirty = svc.all('SELECT * FROM dirty_bucket ORDER BY bucket_start LIMIT ?', limit);
  for (const d of dirty) {
    tx(svc.db, () => {
      const rows = rawRows(svc, d.channel_id, d.bucket_start, d.bucket_start + d.resolution_sec * 1000);
      const s = summarize(rows);
      if (!s) {
        svc.run('DELETE FROM aggregate WHERE channel_id = ? AND resolution_sec = ? AND bucket_start = ?', d.channel_id, d.resolution_sec, d.bucket_start);
        emptied++;
      } else {
        svc.run(
          `INSERT INTO aggregate (channel_id, resolution_sec, bucket_start, count, sum, min, max, last_event_ms, last_seq, last_sample_id, last_value, revision, quality)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,1,'complete')
           ON CONFLICT (channel_id, resolution_sec, bucket_start) DO UPDATE SET count = excluded.count, sum = excluded.sum, min = excluded.min, max = excluded.max,
             last_event_ms = excluded.last_event_ms, last_seq = excluded.last_seq, last_sample_id = excluded.last_sample_id, last_value = excluded.last_value,
             revision = aggregate.revision + 1, quality = 'complete'`,
          d.channel_id, d.resolution_sec, d.bucket_start, s.count, s.sum, s.min, s.max, s.lastEventMs, s.lastSeq, s.lastSampleId, s.lastValue,
        );
        rebuilt++;
      }
      // Only clear the mark if no newer sample re-marked it while we worked.
      svc.run('DELETE FROM dirty_bucket WHERE channel_id = ? AND resolution_sec = ? AND bucket_start = ? AND marked_at = ?', d.channel_id, d.resolution_sec, d.bucket_start, d.marked_at);
    });
  }
  const remaining = (svc.one('SELECT count(*) AS n FROM dirty_bucket') as Row).n as number;
  return { rebuilt, emptied, remaining };
}

/** Delete raw samples older than retention in whole hours that are fully reconciled. Aggregates stay. */
export function applyRetention(svc: Service): { deletedSamples: number; cutoff: string; blockedByDirty: number } {
  const now = svc.clock.now();
  const cutoff = Math.floor((now - svc.rawRetentionMs) / 3_600_000) * 3_600_000 - 3_600_000;
  return tx(svc.db, () => {
    const blocked = (svc.one('SELECT count(*) AS n FROM dirty_bucket WHERE bucket_start < ?', cutoff) as Row).n as number;
    if (blocked) return { deletedSamples: 0, cutoff: new Date(cutoff).toISOString(), blockedByDirty: blocked };
    const res = svc.run('DELETE FROM sample WHERE event_ms < ?', cutoff);
    return { deletedSamples: Number(res.changes), cutoff: new Date(cutoff).toISOString(), blockedByDirty: 0 };
  });
}

/** Rebuild every aggregate from raw rows, from scratch, without touching the stored table. The test oracle. */
export function fullRecompute(svc: Service, channelId: string, resolutionSec: number): Map<number, Summary> {
  const rows = svc.all('SELECT event_ms AS eventMs, source_seq AS sourceSeq, sample_id AS sampleId, value FROM sample WHERE channel_id = ? ORDER BY event_ms', channelId) as any[];
  const groups = new Map<number, any[]>();
  for (const r of rows) {
    const k = Math.floor(r.eventMs / (resolutionSec * 1000)) * resolutionSec * 1000;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  return new Map([...groups].map(([k, g]) => [k, summarize(g)!]));
}

export function storedAggregates(svc: Service, channelId: string, resolutionSec: number): Map<number, Summary & { quality: string; revision: number }> {
  return new Map(
    svc.all('SELECT * FROM aggregate WHERE channel_id = ? AND resolution_sec = ? ORDER BY bucket_start', channelId, resolutionSec).map((a) => [
      a.bucket_start as number,
      { count: a.count, sum: a.sum, min: a.min, max: a.max, lastEventMs: a.last_event_ms, lastSeq: a.last_seq, lastSampleId: a.last_sample_id, lastValue: a.last_value, quality: a.quality, revision: a.revision },
    ]),
  );
}

export type SeriesResolution = 'auto' | 'raw' | '1m' | '1h';

/** Bucketed series for a chart. Short ranges come from raw rows; longer ones from stored rollups. */
export function seriesV2(svc: Service, ctx: Ctx, siteId: string, channelId: string, q: { from?: string; to?: string; resolution?: string; maxBuckets?: number }) {
  const { site } = svc.role(ctx, siteId);
  const c = svc.one('SELECT c.*, s.simulated FROM channel c JOIN source s ON s.id = c.source_id WHERE c.id = ? AND c.site_id = ?', channelId, site.id);
  if (!c) throw new ApiError(404, 'not_found', 'channel not found');
  const now = svc.clock.now();
  const to = q.to ? Date.parse(q.to) : now;
  const from = q.from ? Date.parse(q.from) : to - 3600_000;
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new ApiError(422, 'invalid_range', 'from must be before to');
  if (to - from > 400 * 86_400_000) throw new ApiError(422, 'range_too_long', 'ask for at most 400 days at a time');
  const maxBuckets = Math.max(10, Math.min(2000, q.maxBuckets ?? 300));
  const res = (q.resolution ?? 'auto') as SeriesResolution;
  if (!['auto', 'raw', '1m', '1h'].includes(res)) throw new ApiError(422, 'invalid_resolution', 'resolution must be auto, raw, 1m or 1h');
  const range = to - from;
  const source: 'raw' | '1m' | '1h' = res !== 'auto' ? res : range <= 3 * 3600_000 ? 'raw' : range <= 3 * 86_400_000 ? '1m' : '1h';
  const last = svc.one('SELECT max(event_ms) AS t FROM sample WHERE channel_id = ?', c.id) as Row;
  const lastAgg = svc.one('SELECT max(last_event_ms) AS t FROM aggregate WHERE channel_id = ?', c.id) as Row;
  const latestMs = last.t ?? lastAgg.t ?? null;
  const channel = { id: c.id, name: c.name, unit: c.unit, simulated: !!c.simulated, staleAfterSec: c.stale_after_sec, expectedIntervalSec: c.expected_interval_sec };
  let bucketMs = pickBucketMs(range, maxBuckets);
  let buckets: { bucketStart: string; count: number; min: string; max: string; mean: string; last: string; partial?: boolean }[];
  if (source === 'raw') {
    buckets = rollup(rawRows(svc, c.id, from, to), bucketMs);
  } else {
    const resSec = source === '1m' ? 60 : 3600;
    bucketMs = Math.max(bucketMs, resSec * 1000);
    const aggs = svc.all('SELECT * FROM aggregate WHERE channel_id = ? AND resolution_sec = ? AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start', c.id, resSec, Math.floor(from / (resSec * 1000)) * resSec * 1000, to);
    const groups = new Map<number, { parts: Summary[]; partial: boolean }>();
    for (const a of aggs) {
      const k = Math.floor(a.bucket_start / bucketMs) * bucketMs;
      if (!groups.has(k)) groups.set(k, { parts: [], partial: false });
      const g = groups.get(k)!;
      g.parts.push({ count: a.count, sum: a.sum, min: a.min, max: a.max, lastEventMs: a.last_event_ms, lastSeq: a.last_seq, lastSampleId: a.last_sample_id, lastValue: a.last_value });
      if (a.quality !== 'complete') g.partial = true;
    }
    // dirty buckets with no stored aggregate yet still exist in raw: show them as partial
    for (const d of svc.all('SELECT bucket_start FROM dirty_bucket WHERE channel_id = ? AND resolution_sec = ? AND bucket_start >= ? AND bucket_start < ?', c.id, resSec, from, to)) {
      const k = Math.floor(d.bucket_start / bucketMs) * bucketMs;
      if (!groups.has(k)) groups.set(k, { parts: [], partial: true });
      groups.get(k)!.partial = true;
    }
    buckets = [...groups.keys()].sort((a, b) => a - b).flatMap((k) => {
      const g = groups.get(k)!;
      const s = combine(g.parts);
      if (!s) return [];
      return [{ bucketStart: new Date(k).toISOString(), count: s.count, min: s.min, max: s.max, mean: meanOf(s), last: s.lastValue, partial: g.partial || undefined }];
    });
  }
  return {
    channel, source, from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucketSec: bucketMs / 1000, buckets,
    freshness: freshness(latestMs, c.stale_after_sec, now), latestAt: latestMs ? new Date(latestMs).toISOString() : null,
    coverage: coverage(buckets.reduce((n, b) => n + b.count, 0), Math.min(to, now) - from, c.expected_interval_sec),
  };
}

/** Per channel, per site-local day: share of expected readings that arrived, and the longest silence. */
export function coverageReport(svc: Service, ctx: Ctx, siteId: string, days = 7) {
  const { site } = svc.role(ctx, siteId);
  const now = svc.clock.now();
  const channels = svc.all('SELECT c.*, s.simulated FROM channel c JOIN source s ON s.id = c.source_id WHERE c.site_id = ? ORDER BY c.id', site.id);
  const dayKeys: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayKeys.push(new Date(now - i * 86_400_000).toLocaleDateString('en-CA', { timeZone: site.tz }));
  return {
    site: site.code, zone: site.tz, days: dayKeys, definition: 'received readings / expected readings (window / expected interval), per site-local day; today counts up to now',
    channels: channels.map((c) => {
      const perDay = dayKeys.map((day) => {
        const start = localToUtc(day, '00:00', site.tz).ms;
        const end = Math.min(localToUtc(daysToDate(dateToDays(day) + 1), '00:00', site.tz).ms, now);
        if (end <= start) return { day, coverage: null, received: 0 };
        const fromAgg = svc.one('SELECT sum(count) AS n FROM aggregate WHERE channel_id = ? AND resolution_sec = 60 AND bucket_start >= ? AND bucket_start < ?', c.id, start, end) as Row;
        const fromRaw = svc.one('SELECT count(*) AS n FROM sample WHERE channel_id = ? AND event_ms >= ? AND event_ms < ?', c.id, start, end) as Row;
        const received = Math.max(fromAgg.n ?? 0, fromRaw.n ?? 0);
        return { day, received, coverage: Number(coverage(received, end - start, c.expected_interval_sec).toFixed(3)) };
      });
      return { id: c.id, name: c.name, unit: c.unit, simulated: !!c.simulated, expectedIntervalSec: c.expected_interval_sec, perDay };
    }),
  };
}

