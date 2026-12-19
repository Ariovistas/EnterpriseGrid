// Preventive plan versions (C07). Changing a plan makes a new version that applies from now on.
// Occurrences are keyed by (plan, version, local date-time), so the new version never duplicates
// work the old version already made. Future work from the old version that nobody has picked up
// yet (OPEN, unassigned) is canceled with a reason; anything already assigned or started stays.

import { ApiError, Ctx, Service } from './service.js';
import { tx } from './db.js';
import { occurrencesBetween, Recurrence, validateRecurrence } from '../domain/recurrence.js';
import { formatLocal } from '../domain/time.js';

type Row = Record<string, any>;

const defOf = (p: Row) => ({ title: p.title, anchorDate: p.anchor_date, time: p.time, zone: p.zone, unit: p.unit, interval: p.interval, enabled: !!p.enabled, templateId: p.template_id });

export function planView(svc: Service, p: Row) {
  const history = svc.all('SELECT version, def_json, effective_from, changed_by, reason, at FROM plan_history WHERE plan_id = ? ORDER BY version DESC', p.id).map((h) => ({ version: h.version, ...JSON.parse(h.def_json), effectiveFrom: new Date(h.effective_from).toISOString(), changedBy: h.changed_by, reason: h.reason, at: new Date(h.at).toISOString() }));
  const occ = svc.one('SELECT count(*) AS n FROM occurrence WHERE plan_id = ?', p.id) as Row;
  const asset = svc.one('SELECT code FROM asset WHERE id = ?', p.asset_id) as Row;
  return { id: p.id, assetId: p.asset_id, assetCode: asset?.code, ...defOf(p), version: p.version, effectiveFrom: new Date(p.effective_from ?? 0).toISOString(), occurrences: occ.n, history };
}

export function listPlansV2(svc: Service, ctx: Ctx, siteId: string) {
  const { site } = svc.role(ctx, siteId);
  return svc.all('SELECT * FROM plan WHERE site_id = ? ORDER BY title', site.id).map((p) => planView(svc, p));
}

/** The next `count` occurrences a plan (or a proposed change) would make, without writing anything. */
export function previewPlan(svc: Service, ctx: Ctx, siteId: string, planId: string, change: Partial<{ anchorDate: string; time: string; unit: string; interval: number }> = {}, count = 8) {
  const { site } = svc.role(ctx, siteId);
  const p = svc.one('SELECT * FROM plan WHERE id = ? AND site_id = ?', planId, site.id);
  if (!p) throw new ApiError(404, 'not_found', 'plan not found');
  const r: Recurrence = { anchorDate: change.anchorDate ?? p.anchor_date, time: change.time ?? p.time, zone: site.tz, unit: (change.unit ?? p.unit) as Recurrence['unit'], interval: Number(change.interval ?? p.interval) };
  const errs = validateRecurrence(r);
  if (errs.length) throw new ApiError(422, 'invalid_plan', errs.join('; '));
  const now = svc.clock.now();
  const { items } = occurrencesBetween(r, now, now + 800 * 86_400_000, Math.max(1, Math.min(50, count)));
  return { zone: site.tz, items: items.map((o) => ({ localKey: o.localKey, dueAt: new Date(o.dueMs).toISOString(), local: formatLocal(o.dueMs, site.tz), resolution: o.resolution })) };
}

export function updatePlanCmd(svc: Service, ctx: Ctx, siteId: string, planId: string, ifMatch: number | undefined, b: Partial<{ title: string; anchorDate: string; time: string; unit: string; interval: number; enabled: boolean; reason: string }>) {
  const { site } = svc.need(ctx, siteId, ['admin', 'manager']);
  if (!b.reason || b.reason.trim().length < 3) throw new ApiError(422, 'reason_required', 'changing a plan needs a reason');
  return tx(svc.db, () => {
    const p = svc.one('SELECT * FROM plan WHERE id = ? AND site_id = ?', planId, site.id);
    if (!p) throw new ApiError(404, 'not_found', 'plan not found');
    svc.checkVersion(p, ifMatch);
    const r: Recurrence = { anchorDate: b.anchorDate ?? p.anchor_date, time: b.time ?? p.time, zone: site.tz, unit: (b.unit ?? p.unit) as Recurrence['unit'], interval: Number(b.interval ?? p.interval) };
    const errs = validateRecurrence(r);
    if (errs.length) throw new ApiError(422, 'invalid_plan', errs.join('; '));
    const now = svc.clock.now();
    const version = p.version + 1;
    const enabled = b.enabled === undefined ? p.enabled : b.enabled ? 1 : 0;
    svc.run('UPDATE plan SET title = ?, anchor_date = ?, time = ?, unit = ?, interval = ?, enabled = ?, version = ?, effective_from = ? WHERE id = ? AND version = ?',
      (b.title ?? p.title).trim(), r.anchorDate, r.time, r.unit, r.interval, enabled, version, now, p.id, p.version);
    // Cancel future, untouched work from older versions.
    const stale = svc.all("SELECT o.id, o.version FROM occurrence oc JOIN work_order o ON o.id = oc.order_id WHERE oc.plan_id = ? AND oc.plan_version < ? AND o.status = 'OPEN' AND o.assignee IS NULL AND o.due_at >= ?", p.id, version, now);
    for (const o of stale) {
      const seq = (svc.one('SELECT max(seq) AS s FROM work_event WHERE order_id = ?', o.id) as Row).s + 1;
      svc.run("UPDATE work_order SET status = 'CANCELED', closed_at = ?, version = version + 1 WHERE id = ?", now, o.id);
      svc.run('INSERT INTO work_event (order_id, seq, actor, action, from_status, to_status, reason, at) VALUES (?,?,?,?,?,?,?,?)', o.id, seq, ctx.userId, 'cancel', 'OPEN', 'CANCELED', `replaced by plan version ${version}`, now);
      svc.audit(ctx, site.id, 'work.cancel', 'work_order', o.id, o.version + 1, `replaced by plan version ${version}`);
      svc.emit(site.id, 'work_order', o.id);
    }
    const updated = svc.one('SELECT * FROM plan WHERE id = ?', p.id)!;
    svc.run('INSERT INTO plan_history (plan_id, version, def_json, effective_from, changed_by, reason, at) VALUES (?,?,?,?,?,?,?)', p.id, version, JSON.stringify(defOf(updated)), now, ctx.userId, b.reason!.trim(), now);
    svc.audit(ctx, site.id, 'plan.update', 'plan', p.id, version, b.reason);
    svc.emit(site.id, 'plan', p.id);
    return { plan: planView(svc, updated), canceledOrders: stale.length };
  });
}

/** Record version 1 in history for plans created before history existed (and by createPlan). */
export function backfillPlanHistory(svc: Service) {
  for (const p of svc.all('SELECT * FROM plan WHERE id NOT IN (SELECT plan_id FROM plan_history)')) {
    svc.run('INSERT INTO plan_history (plan_id, version, def_json, effective_from, changed_by, reason, at) VALUES (?,?,?,?,?,?,?)', p.id, p.version, JSON.stringify(defOf(p)), p.effective_from ?? 0, 'system', 'created', svc.clock.now());
  }
}
