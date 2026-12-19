// Background jobs with leases and fencing (plan S04 / TRANSACTIONS, "Job lifecycle").
//
//   PENDING -> LEASED -> SUCCEEDED
//                     -> RETRY_WAIT -> PENDING (after a backoff)   -> FAILED after max attempts
//   PENDING / RETRY_WAIT -> CANCELED
//
// A worker leases a job for a fixed time. If it dies, the lease expires and another worker can take
// the job over; every lease increments the job's fence. A worker can only finish a job while it
// still holds the latest fence, so a slow worker that wakes up after a takeover cannot overwrite
// the newer result. Job bodies must be idempotent (the planner and rollups are).

import { randomUUID } from 'node:crypto';
import { DB, tx } from './db.js';
import type { Clock } from './service.js';

export type JobState = 'PENDING' | 'LEASED' | 'SUCCEEDED' | 'RETRY_WAIT' | 'FAILED' | 'CANCELED';

export interface JobRow {
  id: string;
  kind: string;
  site_id: string | null;
  state: JobState;
  lease_owner: string | null;
  lease_until: number | null;
  fence: number;
  attempt: number;
  max_attempts: number;
  next_run: number;
  payload_json: string;
  result_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface Lease {
  job: JobRow;
  fence: number;
  owner: string;
}

export type Handler = (job: JobRow, lease: Lease) => unknown;

export class Jobs {
  constructor(private db: DB, private clock: Clock, public leaseMs = 30_000) {}

  /** Queue a job. With `singleton`, an unfinished job of the same kind and site is reused. */
  enqueue(kind: string, siteId: string | null, payload: unknown = {}, opts: { runAt?: number; singleton?: boolean; maxAttempts?: number } = {}): string {
    const now = this.clock.now();
    return tx(this.db, () => {
      if (opts.singleton) {
        const open = this.db.prepare("SELECT id FROM job WHERE kind = ? AND site_id IS ? AND state IN ('PENDING','LEASED','RETRY_WAIT') LIMIT 1").get(kind, siteId) as { id: string } | undefined;
        if (open) return open.id;
      }
      const id = `job_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      this.db.prepare('INSERT INTO job (id, kind, site_id, state, next_run, payload_json, max_attempts, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, kind, siteId, 'PENDING', opts.runAt ?? now, JSON.stringify(payload ?? {}), opts.maxAttempts ?? 3, now, now);
      return id;
    });
  }

  /** Lease the oldest runnable job of the given kinds (or any kind), or take over an expired lease. */
  lease(owner: string, kinds?: string[]): Lease | null {
    const now = this.clock.now();
    return tx(this.db, () => {
      const kindSql = kinds?.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : '';
      const row = this.db.prepare(
        `SELECT * FROM job WHERE ((state IN ('PENDING','RETRY_WAIT') AND next_run <= ?) OR (state = 'LEASED' AND lease_until < ?)) ${kindSql} ORDER BY next_run, created_at LIMIT 1`,
      ).get(now, now, ...(kinds ?? [])) as JobRow | undefined;
      if (!row) return null;
      const fence = row.fence + 1;
      const res = this.db.prepare("UPDATE job SET state = 'LEASED', lease_owner = ?, lease_until = ?, fence = ?, attempt = attempt + 1, updated_at = ? WHERE id = ? AND fence = ?")
        .run(owner, now + this.leaseMs, fence, now, row.id, row.fence);
      if (Number(res.changes) !== 1) return null;
      const job = this.get(row.id)!;
      return { job, fence, owner };
    });
  }

  /** Finish a job. Returns false (and changes nothing) when the lease was lost to another worker. */
  complete(lease: Lease, result: unknown): boolean {
    const now = this.clock.now();
    const res = this.db.prepare("UPDATE job SET state = 'SUCCEEDED', result_json = ?, lease_until = NULL, error = NULL, updated_at = ? WHERE id = ? AND fence = ? AND state = 'LEASED'")
      .run(JSON.stringify(result ?? null), now, lease.job.id, lease.fence);
    return Number(res.changes) === 1;
  }

  /** Record a failure: retry with exponential backoff, or give up after max attempts. */
  fail(lease: Lease, error: string): JobState | null {
    const now = this.clock.now();
    const job = this.get(lease.job.id);
    if (!job || job.fence !== lease.fence || job.state !== 'LEASED') return null;
    const final = job.attempt >= job.max_attempts;
    const state: JobState = final ? 'FAILED' : 'RETRY_WAIT';
    const backoff = Math.min(15 * 60_000, 1000 * 2 ** job.attempt);
    this.db.prepare('UPDATE job SET state = ?, error = ?, next_run = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND fence = ?')
      .run(state, error.slice(0, 500), now + backoff, now, job.id, lease.fence);
    return state;
  }

  cancel(id: string): boolean {
    const res = this.db.prepare("UPDATE job SET state = 'CANCELED', updated_at = ? WHERE id = ? AND state IN ('PENDING','RETRY_WAIT')").run(this.clock.now(), id);
    return Number(res.changes) === 1;
  }

  get(id: string): JobRow | undefined {
    return this.db.prepare('SELECT * FROM job WHERE id = ?').get(id) as JobRow | undefined;
  }

  /** Lease and run up to `max` jobs with the given handlers. Returns what happened to each. */
  runDue(owner: string, handlers: Record<string, Handler>, max = 20): { id: string; kind: string; state: JobState | 'LOST' }[] {
    const out: { id: string; kind: string; state: JobState | 'LOST' }[] = [];
    for (let i = 0; i < max; i++) {
      const lease = this.lease(owner, Object.keys(handlers));
      if (!lease) break;
      try {
        const result = handlers[lease.job.kind](lease.job, lease);
        out.push({ id: lease.job.id, kind: lease.job.kind, state: this.complete(lease, result) ? 'SUCCEEDED' : 'LOST' });
      } catch (e) {
        out.push({ id: lease.job.id, kind: lease.job.kind, state: this.fail(lease, e instanceof Error ? e.message : String(e)) ?? 'LOST' });
      }
    }
    return out;
  }

  stats() {
    const now = this.clock.now();
    const byState = Object.fromEntries((this.db.prepare('SELECT state, count(*) AS n FROM job GROUP BY state').all() as { state: string; n: number }[]).map((r) => [r.state, r.n]));
    const oldest = this.db.prepare("SELECT min(next_run) AS t FROM job WHERE state IN ('PENDING','RETRY_WAIT') AND next_run <= ?").get(now) as { t: number | null };
    const lastOk = (kind: string) => (this.db.prepare("SELECT max(updated_at) AS t FROM job WHERE kind = ? AND state = 'SUCCEEDED'").get(kind) as { t: number | null }).t;
    return {
      byState,
      queueDepth: (byState.PENDING ?? 0) + (byState.RETRY_WAIT ?? 0) + (byState.LEASED ?? 0),
      oldestWaitingSec: oldest.t === null ? 0 : Math.round((now - oldest.t) / 1000),
      lastSuccess: Object.fromEntries(['planner', 'rollup', 'retention', 'journal_prune', 'export'].map((k) => [k, lastOk(k)])),
      recentFailures: (this.db.prepare("SELECT id, kind, error, updated_at FROM job WHERE state = 'FAILED' ORDER BY updated_at DESC LIMIT 5").all() as any[]).map((r) => ({ ...r, updated_at: new Date(r.updated_at).toISOString() })),
    };
  }

  /** Drop finished jobs older than `keepMs` so the table stays small. */
  prune(keepMs = 7 * 86_400_000): number {
    const res = this.db.prepare("DELETE FROM job WHERE state IN ('SUCCEEDED','FAILED','CANCELED') AND updated_at < ?").run(this.clock.now() - keepMs);
    return Number(res.changes);
  }
}
