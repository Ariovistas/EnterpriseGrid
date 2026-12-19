// Snapshot + cursor and journal retention for the site event stream (C11).
//
// A snapshot reads the site's sequence high-water mark and the rows in one read transaction, so
// "rows as of cursor N" is exact: events after N are exactly the changes the snapshot does not
// include yet. The outbox is a journal kept for a configurable time; pruning moves the site's
// journal floor up. A client whose cursor is below the floor gets a reset and must take a new
// snapshot, rather than silently missing events.

import { ApiError, Ctx, Service } from './service.js';
import { readTx, tx } from './db.js';

export type SnapshotView = 'maintenance' | 'telemetry' | 'overview';

export function snapshot(svc: Service, ctx: Ctx, siteId: string, view: SnapshotView) {
  if (!['maintenance', 'telemetry', 'overview'].includes(view)) throw new ApiError(422, 'invalid_view', 'view must be maintenance, telemetry or overview');
  return readTx(svc.db, () => {
    const { site } = svc.role(ctx, siteId);
    const cursor = (svc.one('SELECT last_seq FROM site WHERE id = ?', site.id) as any).last_seq as number;
    const data: Record<string, unknown> = {};
    if (view === 'maintenance' || view === 'overview') data.orders = svc.listOrders(ctx, siteId);
    if (view === 'telemetry' || view === 'overview') {
      data.channels = svc.listChannels(ctx, siteId);
      data.alerts = svc.listAlerts(ctx, siteId);
    }
    if (view === 'overview') data.report = svc.report(ctx, siteId);
    return { site: site.code, view, cursor, asOf: new Date(svc.clock.now()).toISOString(), data };
  });
}

export type StreamRead =
  | { kind: 'events'; last: number; events: { seq: number; kind: string; resourceId: string }[] }
  | { kind: 'reset'; floor: number; last: number };

/** Events after a cursor, or a reset when the cursor is older than the retained journal. */
export function readStream(svc: Service, ctx: Ctx, siteId: string, after: number, limit = 500): StreamRead {
  const { site } = svc.role(ctx, siteId);
  const row = svc.one('SELECT last_seq, journal_floor FROM site WHERE id = ?', site.id) as any;
  if (after < row.journal_floor || after > row.last_seq) return { kind: 'reset', floor: row.journal_floor, last: row.last_seq };
  const events = svc.all('SELECT seq, kind, resource_id AS resourceId FROM outbox WHERE site_id = ? AND seq > ? ORDER BY seq LIMIT ?', site.id, after, limit) as any[];
  return { kind: 'events', last: row.last_seq, events };
}

/** Drop journal entries older than `keepMs`, keeping at least the newest `keepMin` per site. */
export function pruneJournal(svc: Service, keepMs: number, keepMin = 0): { site: string; floor: number; deleted: number }[] {
  const now = svc.clock.now();
  return tx(svc.db, () =>
    svc.all('SELECT id, code, last_seq FROM site').map((s) => {
      const cutoffSeq = (svc.one('SELECT max(seq) AS m FROM outbox WHERE site_id = ? AND at < ?', s.id, now - keepMs) as any).m ?? 0;
      const floor = Math.min(cutoffSeq, Math.max(0, s.last_seq - keepMin));
      if (floor <= 0) return { site: s.code, floor: (svc.one('SELECT journal_floor FROM site WHERE id = ?', s.id) as any).journal_floor, deleted: 0 };
      const res = svc.run('DELETE FROM outbox WHERE site_id = ? AND seq <= ?', s.id, floor);
      svc.run('UPDATE site SET journal_floor = max(journal_floor, ?) WHERE id = ?', floor, s.id);
      return { site: s.code, floor, deleted: Number(res.changes) };
    }),
  );
}
