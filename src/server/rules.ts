// Alert rule management (C12): managers create rules and change them as new versions; each version
// is kept in history with who changed it and why. An episode keeps the rule version that opened it.
// "Review" is the person's closing note on an episode whose condition has already cleared; an
// active condition can be acknowledged but not resolved by a person.

import { ApiError, Ctx, Service } from './service.js';
import { tx } from './db.js';
import { AlertRule, initialState, validateRule } from '../domain/alerts.js';
import { randomUUID } from 'node:crypto';

export interface RuleInput {
  channelId: string;
  name: string;
  direction: 'high' | 'low';
  activation: string;
  clear: string;
  dwellSec: number;
  maxGapSec: number;
  enabled?: boolean;
}

function check(b: RuleInput) {
  if (!String(b.name ?? '').trim()) throw new ApiError(422, 'invalid_name', 'a rule needs a name');
  const errs = validateRule({ id: 'x', version: 1, direction: b.direction, activation: String(b.activation), clear: String(b.clear), dwellSec: Number(b.dwellSec), maxGapSec: Number(b.maxGapSec) } as AlertRule);
  if (errs.length) throw new ApiError(422, 'invalid_rule', errs.join('; '));
}

const def = (r: Record<string, any>) => ({ channelId: r.channel_id, name: r.name, direction: r.direction, activation: r.activation, clear: r.clear, dwellSec: r.dwell_sec, maxGapSec: r.max_gap_sec, enabled: !!r.enabled });

export function createRuleCmd(svc: Service, ctx: Ctx, siteId: string, b: RuleInput) {
  const { site } = svc.need(ctx, siteId, ['admin', 'manager']);
  check(b);
  return tx(svc.db, () => {
    if (!svc.one('SELECT 1 FROM channel WHERE id = ? AND site_id = ?', b.channelId, site.id)) throw new ApiError(422, 'invalid_channel', 'channel not found at this site');
    const id = `rule_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    svc.run('INSERT INTO alert_rule (id, site_id, channel_id, name, version, direction, activation, clear, dwell_sec, max_gap_sec, state_json, enabled) VALUES (?,?,?,?,1,?,?,?,?,?,?,?)',
      id, site.id, b.channelId, b.name.trim(), b.direction, String(b.activation), String(b.clear), Number(b.dwellSec), Number(b.maxGapSec), JSON.stringify(initialState()), b.enabled === false ? 0 : 1);
    const r = svc.one('SELECT * FROM alert_rule WHERE id = ?', id)!;
    svc.run('INSERT INTO alert_rule_history (rule_id, version, def_json, changed_by, reason, at) VALUES (?,?,?,?,?,?)', id, 1, JSON.stringify(def(r)), ctx.userId, 'created', svc.clock.now());
    svc.audit(ctx, site.id, 'rule.create', 'alert_rule', id, 1);
    svc.emit(site.id, 'rule', id);
    return ruleView(svc, r);
  });
}

/** Change a rule: a new version. With an episode still active, `closeActive` must be set; those
 * episodes are closed with the reason "rule changed" so their history keeps the old version. */
export function updateRuleCmd(svc: Service, ctx: Ctx, siteId: string, ruleId: string, ifMatch: number | undefined, b: Partial<RuleInput> & { reason?: string; closeActive?: boolean }) {
  const { site } = svc.need(ctx, siteId, ['admin', 'manager']);
  if (!b.reason || b.reason.trim().length < 3) throw new ApiError(422, 'reason_required', 'changing a rule needs a reason');
  return tx(svc.db, () => {
    const r = svc.one('SELECT * FROM alert_rule WHERE id = ? AND site_id = ?', ruleId, site.id);
    if (!r) throw new ApiError(404, 'not_found', 'rule not found');
    svc.checkVersion(r, ifMatch);
    const next: RuleInput = { ...def(r), ...Object.fromEntries(Object.entries(b).filter(([k, v]) => v !== undefined && k !== 'reason' && k !== 'closeActive')) } as RuleInput;
    if (next.channelId !== r.channel_id) throw new ApiError(422, 'invalid_channel', 'a rule cannot move to another channel; create a new rule');
    check(next);
    const active = svc.all("SELECT key FROM alert_episode WHERE rule_id = ? AND status = 'ACTIVE'", r.id);
    if (active.length && !b.closeActive) throw new ApiError(409, 'active_episode', 'this rule has an active alert; set closeActive to close it as "rule changed"', { active: active.map((a) => a.key) });
    const now = svc.clock.now();
    for (const a of active) {
      svc.run("UPDATE alert_episode SET status = 'RESOLVED', condition = NULL, resolved_at = ?, closed_reason = 'rule_changed', version = version + 1 WHERE key = ?", now, a.key);
      svc.emit(site.id, 'alert', a.key);
    }
    const version = r.version + 1;
    // A new version starts from a clean state: it judges readings from now on with the new levels.
    const lastMs = (svc.one('SELECT max(event_ms) AS t FROM sample WHERE channel_id = ?', r.channel_id) as any).t ?? null;
    const state = { ...initialState(), lastMs };
    svc.run('UPDATE alert_rule SET name = ?, version = ?, direction = ?, activation = ?, clear = ?, dwell_sec = ?, max_gap_sec = ?, enabled = ?, state_json = ? WHERE id = ? AND version = ?',
      next.name.trim(), version, next.direction, String(next.activation), String(next.clear), Number(next.dwellSec), Number(next.maxGapSec), next.enabled === false ? 0 : 1, JSON.stringify(state), r.id, r.version);
    const updated = svc.one('SELECT * FROM alert_rule WHERE id = ?', r.id)!;
    svc.run('INSERT INTO alert_rule_history (rule_id, version, def_json, changed_by, reason, at) VALUES (?,?,?,?,?,?)', r.id, version, JSON.stringify(def(updated)), ctx.userId, b.reason!.trim(), now);
    svc.audit(ctx, site.id, 'rule.update', 'alert_rule', r.id, version, b.reason);
    svc.emit(site.id, 'rule', r.id);
    return ruleView(svc, updated);
  });
}

export function ruleView(svc: Service, r: Record<string, any>) {
  const state = JSON.parse(r.state_json);
  const latest = (svc.one('SELECT max(event_ms) AS t FROM sample WHERE channel_id = ?', r.channel_id) as any).t as number | null;
  const history = svc.all('SELECT version, def_json, changed_by, reason, at FROM alert_rule_history WHERE rule_id = ? ORDER BY version DESC', r.id).map((h) => ({ version: h.version, ...JSON.parse(h.def_json), changedBy: h.changed_by, reason: h.reason, at: new Date(h.at).toISOString() }));
  return {
    id: r.id, ...def(r), version: r.version, phase: state.phase,
    evaluatedUpTo: state.lastMs ? new Date(state.lastMs).toISOString() : null,
    evaluationLagSec: latest && state.lastMs ? Math.max(0, Math.round((latest - state.lastMs) / 1000)) : 0,
    lateSamples: state.lateCount ?? 0,
    history,
  };
}

export function listRulesV2(svc: Service, ctx: Ctx, siteId: string) {
  const { site } = svc.role(ctx, siteId);
  return svc.all('SELECT * FROM alert_rule WHERE site_id = ? ORDER BY name', site.id).map((r) => ruleView(svc, r));
}

/** A person's closing review of an episode. Only once the condition has cleared (status RESOLVED). */
export function reviewAlert(svc: Service, ctx: Ctx, siteId: string, key: string, note: string) {
  const { site } = svc.need(ctx, siteId, ['admin', 'manager']);
  if (!note || note.trim().length < 3) throw new ApiError(422, 'note_required', 'a review needs a short note');
  return tx(svc.db, () => {
    const e = svc.one('SELECT * FROM alert_episode WHERE key = ? AND site_id = ?', key, site.id);
    if (!e) throw new ApiError(404, 'not_found', 'alert not found');
    if (e.status !== 'RESOLVED') throw new ApiError(409, 'condition_active', 'the condition has not cleared yet; acknowledge it instead');
    if (e.review_by) throw new ApiError(409, 'already_reviewed', `already reviewed by ${e.review_by}`);
    svc.run('UPDATE alert_episode SET review_by = ?, review_note = ?, review_at = ?, version = version + 1 WHERE key = ?', ctx.userId, note.trim(), svc.clock.now(), key);
    svc.audit(ctx, site.id, 'alert.review', 'alert', key, e.version + 1, note);
    svc.emit(site.id, 'alert', key);
    return svc.listAlerts(ctx, siteId).find((a) => a.key === key);
  });
}
