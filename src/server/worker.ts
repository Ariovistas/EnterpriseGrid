// Background work, run in the same process as the API in this release (the plan's worker role).
//
// Each periodic task is a singleton job, so two server processes pointing at one database never
// run the same task twice at once: the lease and its fence decide who owns it, and a worker that
// lost its lease cannot mark the job done. Handlers are idempotent, so a retry is always safe.

import { Service } from './service.js';
import { Handler, JobRow } from './jobs.js';
import { applyRetention, reconcileDirty } from './rollups.js';
import { pruneJournal } from './streaming.js';
import { expireExports, runExportJob } from './analytics.js';

export interface WorkerOptions {
  journalKeepMs?: number;
  journalKeepMin?: number;
  plannerEveryMs?: number;
  rollupEveryMs?: number;
  housekeepingEveryMs?: number;
}


export function handlers(svc: Service, opts: WorkerOptions = {}): Record<string, Handler> {
  return {
    planner: (job: JobRow) => {
      const site = svc.one('SELECT id, code FROM site WHERE id = ?', job.site_id);
      if (!site) return { skipped: 'site gone' };
      // The planner runs as the site's first admin, so the audit row names a real member.
      const admin = svc.one("SELECT user_id FROM membership WHERE site_id = ? AND role = 'admin' ORDER BY user_id LIMIT 1", site.id);
      if (!admin) return { skipped: 'no admin' };
      return svc.runPlanner({ userId: admin.user_id, requestId: `worker:${job.id}` }, site.id);
    },
    rollup: () => reconcileDirty(svc),
    retention: () => applyRetention(svc),
    journal_prune: () => pruneJournal(svc, opts.journalKeepMs ?? 24 * 3600_000, opts.journalKeepMin ?? 1000),
    export: (job: JobRow) => runExportJob(svc, JSON.parse(job.payload_json).exportId),
    housekeeping: () => ({ exportsExpired: expireExports(svc), jobsPruned: svc.jobs.prune() }),
  };
}

/** Queue whatever periodic work is due, then run due jobs. Call it on a timer. */
export function tick(svc: Service, owner: string, opts: WorkerOptions = {}) {
  const now = svc.clock.now();
  const every = (kind: string, siteId: string | null, ms: number) => {
    const last = svc.one("SELECT max(created_at) AS t FROM job WHERE kind = ? AND site_id IS ?", kind, siteId)?.t ?? 0;
    if (now - last >= ms) svc.jobs.enqueue(kind, siteId, {}, { singleton: true });
  };
  for (const s of svc.all('SELECT id FROM site')) every('planner', s.id, opts.plannerEveryMs ?? 10 * 60_000);
  every('rollup', null, opts.rollupEveryMs ?? 15_000);
  every('retention', null, opts.housekeepingEveryMs ?? 3600_000);
  every('journal_prune', null, opts.housekeepingEveryMs ?? 3600_000);
  every('housekeeping', null, opts.housekeepingEveryMs ?? 3600_000);
  return svc.jobs.runDue(owner, handlers(svc, opts));
}
