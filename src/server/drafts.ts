// Server copy of an inspection draft (C13). The browser keeps its own copy in IndexedDB while
// offline; on reconnect it fetches this one, three-way merges (src/domain/merge.ts) and saves the
// result here with If-Match. Only the assigned technician can write, only while the order is
// ASSIGNED or IN_PROGRESS, and only against the template version bound to the order. Nothing here
// changes the order's status: drafts never make an authoritative transition.

import { ApiError, Ctx, Service } from './service.js';
import { tx } from './db.js';
import { canonicalJson } from '../domain/schema.js';
import { mergeAnswers, scalesOf, showSlot } from '../domain/merge.js';

const MAX_DRAFT_BYTES = 64 * 1024;
type Row = Record<string, any>;

function orderFor(svc: Service, ctx: Ctx, siteId: string, orderId: string) {
  const { site, role } = svc.role(ctx, siteId);
  const o = svc.one('SELECT * FROM work_order WHERE id = ? AND site_id = ?', orderId, site.id);
  if (!o) throw new ApiError(404, 'not_found', 'work order not found');
  const tpl = svc.one('SELECT * FROM template WHERE id = ?', o.template_id)!;
  return { site, role, o, tpl };
}

function view(d: Row | undefined, tplHash: string) {
  if (!d) return { version: 0, answers: {}, templateHash: tplHash, updatedAt: null, updatedBy: null };
  return { version: d.version, answers: JSON.parse(d.answers_json), templateHash: d.template_hash, updatedAt: new Date(d.updated_at).toISOString(), updatedBy: d.actor };
}

export function getDraft(svc: Service, ctx: Ctx, siteId: string, orderId: string) {
  const { role, o, tpl } = orderFor(svc, ctx, siteId, orderId);
  if (!(role === 'admin' || role === 'manager' || o.assignee === ctx.userId)) throw new ApiError(403, 'forbidden', 'only the assigned technician or a manager can read this draft');
  return view(svc.one('SELECT * FROM order_draft WHERE order_id = ?', o.id), tpl.hash);
}

/** Save the whole draft. ifMatch 0 creates it. A stale version gets 412 with the current draft so the client can merge. */
export function saveDraft(svc: Service, ctx: Ctx, siteId: string, orderId: string, ifMatch: number | undefined, b: { answers?: unknown; templateHash?: string }) {
  if (ifMatch === undefined) throw new ApiError(428, 'if_match_required', 'send If-Match with the draft version you started from (0 for a new draft)');
  const answers = b.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new ApiError(422, 'invalid_answers', 'answers must be an object');
  const json = canonicalJson(answers);
  if (Buffer.byteLength(json) > MAX_DRAFT_BYTES) throw new ApiError(413, 'draft_too_large', 'drafts are limited to 64 KB');
  return tx(svc.db, () => {
    const { site, o, tpl } = orderFor(svc, ctx, siteId, orderId);
    if (o.assignee !== ctx.userId) throw new ApiError(403, 'forbidden', 'only the assigned technician can edit this draft');
    if (!['ASSIGNED', 'IN_PROGRESS'].includes(o.status)) throw new ApiError(409, 'invalid_state', `drafts can only change while the order is assigned or in progress (it is ${o.status})`);
    if (b.templateHash !== tpl.hash) throw new ApiError(409, 'template_changed', 'this draft was made for a different template version');
    const cur = svc.one('SELECT * FROM order_draft WHERE order_id = ?', o.id);
    const curVersion = cur?.version ?? 0;
    if (curVersion !== ifMatch) throw new ApiError(412, 'version_conflict', 'the draft changed on the server; merge first', { current: view(cur, tpl.hash) });
    const now = svc.clock.now();
    if (cur) svc.run('UPDATE order_draft SET answers_json = ?, actor = ?, version = version + 1, updated_at = ? WHERE order_id = ? AND version = ?', json, ctx.userId, now, o.id, curVersion);
    else svc.run('INSERT INTO order_draft (order_id, site_id, actor, template_hash, answers_json, version, updated_at) VALUES (?,?,?,?,?,1,?)', o.id, site.id, ctx.userId, tpl.hash, json, now);
    svc.audit(ctx, site.id, 'draft.save', 'work_order', o.id, curVersion + 1);
    svc.emit(site.id, 'draft', o.id);
    return view(svc.one('SELECT * FROM order_draft WHERE order_id = ?', o.id), tpl.hash);
  });
}

/** Server-side merge preview: what the client would see. Useful for tools and tests. */
export function previewMerge(svc: Service, ctx: Ctx, siteId: string, orderId: string, b: { base?: Record<string, unknown>; local?: Record<string, unknown> }) {
  const { tpl } = orderFor(svc, ctx, siteId, orderId);
  const remote = getDraft(svc, ctx, siteId, orderId);
  const compiled = svc.compiledFor(tpl);
  const r = mergeAnswers(b.base ?? {}, b.local ?? {}, remote.answers, scalesOf(compiled));
  return {
    remoteVersion: remote.version,
    merged: r.merged,
    origin: r.origin,
    conflicts: r.conflicts.map((c) => ({ field: c.field, base: showSlot(c.base), local: showSlot(c.local), remote: showSlot(c.remote) })),
  };
}

/** Called after submit/cancel/unassign so a stale draft cannot be resumed against a closed order. */
export function clearDraft(svc: Service, orderId: string) {
  svc.run('DELETE FROM order_draft WHERE order_id = ?', orderId);
}
