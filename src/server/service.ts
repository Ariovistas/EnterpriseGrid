// Domain services behind the HTTP API. Every call checks site membership and role here,
// not in the browser. Each mutation writes its domain rows, an audit row and an outbox
// invalidation in one transaction.

import { createHash, randomUUID } from 'node:crypto';
import { DB, tx } from './db.js';
import { CompileError, CompiledTemplate, compileTemplate, evaluate, canonicalJson } from '../domain/schema.js';
import { checkTransition, CLOSED, Role, WorkAction, WorkStatus } from '../domain/workflow.js';
import { conflicts, freeSlots, Interval } from '../domain/intervals.js';
import { occurrencesBetween, Recurrence, validateRecurrence } from '../domain/recurrence.js';
import { localToUtc, toLocal, formatLocal } from '../domain/time.js';
import { checkSample, freshness, pickBucketMs, rollup, Sample } from '../domain/telemetry.js';
import { AlertRule, AlertState, initialState, step } from '../domain/alerts.js';
import { Jobs } from './jobs.js';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

type Row = Record<string, any>;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const normCode = (code: string) => code.normalize('NFKC').trim().toLowerCase();

export interface Ctx {
  userId: string;
  requestId?: string;
}

export interface Options {
  rawRetentionMs?: number;
  plannerHorizonDays?: number;
  plannerRecoveryDays?: number;
  plannerLimit?: number;
}

export class Service {
  private compiled = new Map<string, CompiledTemplate>(); // cache by template hash
  readonly rawRetentionMs: number;
  readonly horizonDays: number;
  readonly recoveryDays: number;
  readonly plannerLimit: number;
  readonly jobs: Jobs;
  readonly startedAt: number;

  constructor(public db: DB, public clock: Clock = systemClock, opts: Options = {}) {
    this.rawRetentionMs = opts.rawRetentionMs ?? 7 * 86_400_000;
    this.horizonDays = opts.plannerHorizonDays ?? 90;
    this.recoveryDays = opts.plannerRecoveryDays ?? 7;
    this.plannerLimit = opts.plannerLimit ?? 10_000;
    this.jobs = new Jobs(db, clock);
    this.startedAt = clock.now();
  }

  // ---------- helpers ----------

  /** @internal */ one(sql: string, ...args: any[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  /** @internal */ all(sql: string, ...args: any[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  /** @internal */ run(sql: string, ...args: any[]) {
    return this.db.prepare(sql).run(...args);
  }

  /** Role at a site. A site the user is not a member of looks like it does not exist (404). */
  role(ctx: Ctx, siteId: string): { role: Role; site: Row } {
    const site = this.one('SELECT * FROM site WHERE id = ? OR code = ?', siteId, siteId);
    const m = site && this.one('SELECT role FROM membership WHERE user_id = ? AND site_id = ?', ctx.userId, site.id);
    if (!site || !m) throw new ApiError(404, 'not_found', 'site not found');
    return { role: m.role as Role, site };
  }

  /** @internal */ need(ctx: Ctx, siteId: string, roles: Role[]): { role: Role; site: Row } {
    const r = this.role(ctx, siteId);
    if (!roles.includes(r.role)) throw new ApiError(403, 'forbidden', `this needs one of: ${roles.join(', ')}`);
    return r;
  }

  /** @internal */ audit(ctx: Ctx, siteId: string, action: string, resource: string, resourceId: string, version: number | null, reason?: string | null) {
    this.run('INSERT INTO audit (site_id, actor, action, resource, resource_id, version, reason, request_id, at) VALUES (?,?,?,?,?,?,?,?,?)', siteId, ctx.userId, action, resource, resourceId, version, reason ?? null, ctx.requestId ?? null, this.clock.now());
  }

  /** Allocate the next site sequence and write an outbox invalidation (inside the caller's tx). */
  /** @internal */ emit(siteId: string, kind: string, resourceId: string) {
    this.run('UPDATE site SET last_seq = last_seq + 1 WHERE id = ?', siteId);
    const seq = this.one('SELECT last_seq FROM site WHERE id = ?', siteId)!.last_seq;
    this.run('INSERT INTO outbox (site_id, seq, kind, resource_id, at) VALUES (?,?,?,?,?)', siteId, seq, kind, resourceId, this.clock.now());
  }

  /** Idempotent command: same actor+route+key with the same body returns the saved response. */
  idempotent<T>(ctx: Ctx, route: string, key: string | undefined, body: unknown, fn: () => { status: number; body: T }): { status: number; body: T; replayed: boolean } {
    if (!key) {
      const out = tx(this.db, fn);
      return { ...out, replayed: false };
    }
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw new ApiError(400, 'bad_idempotency_key', 'Idempotency-Key must be 8-80 letters, digits, _ or -');
    const hash = sha256(canonicalJson(body ?? null));
    return tx(this.db, () => {
      const prev = this.one('SELECT * FROM idempotency WHERE actor = ? AND route = ? AND key = ?', ctx.userId, route, key);
      if (prev) {
        if (prev.request_hash !== hash) throw new ApiError(409, 'idempotency_mismatch', 'this Idempotency-Key was already used with a different request');
        return { status: prev.status, body: JSON.parse(prev.response_json), replayed: true };
      }
      const out = fn();
      this.run('INSERT INTO idempotency (actor, route, key, request_hash, status, response_json, at) VALUES (?,?,?,?,?,?,?)', ctx.userId, route, key, hash, out.status, JSON.stringify(out.body), this.clock.now());
      return { ...out, replayed: false };
    });
  }

  // ---------- identity ----------

  me(ctx: Ctx) {
    const user = this.one('SELECT * FROM app_user WHERE id = ?', ctx.userId);
    if (!user) throw new ApiError(401, 'unauthenticated', 'sign in first');
    const sites = this.all('SELECT s.id, s.code, s.name, s.tz, m.role FROM membership m JOIN site s ON s.id = m.site_id WHERE m.user_id = ? ORDER BY s.code', ctx.userId);
    return { id: user.id, name: user.name, sites };
  }

  listUsers() {
    return this.all("SELECT u.id, u.name, group_concat(s.code || ':' || m.role, ', ') AS roles FROM app_user u LEFT JOIN membership m ON m.user_id = u.id LEFT JOIN site s ON s.id = m.site_id GROUP BY u.id ORDER BY u.id");
  }

  technicians(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    return this.all("SELECT u.id, u.name FROM membership m JOIN app_user u ON u.id = m.user_id WHERE m.site_id = ? AND m.role = 'technician' ORDER BY u.id", site.id);
  }

  // ---------- assets (C04) ----------

  listAssets(ctx: Ctx, siteId: string, opts: { q?: string; includeArchived?: boolean } = {}) {
    const { site } = this.role(ctx, siteId);
    const q = `%${(opts.q ?? '').toLowerCase()}%`;
    return this.all(
      `SELECT * FROM asset WHERE site_id = ? AND (lower(code) LIKE ? OR lower(name) LIKE ?) ${opts.includeArchived ? '' : "AND status = 'active'"} ORDER BY code`,
      site.id, q, q,
    );
  }

  /** @internal */ assetRow(siteId: string, id: string): Row {
    const a = this.one('SELECT * FROM asset WHERE id = ? AND site_id = ?', id, siteId);
    if (!a) throw new ApiError(404, 'not_found', 'asset not found');
    return a;
  }

  private checkParent(siteId: string, kind: string, parentId: string | null, selfId?: string) {
    if (kind === 'facility') {
      if (parentId) throw new ApiError(422, 'invalid_parent', 'a facility has no parent');
      return;
    }
    if (!parentId) throw new ApiError(422, 'invalid_parent', `an ${kind} needs a parent`);
    const parent = this.one('SELECT * FROM asset WHERE id = ? AND site_id = ?', parentId, siteId);
    if (!parent) throw new ApiError(422, 'invalid_parent', 'parent must be an asset at the same site');
    if (parent.status !== 'active') throw new ApiError(422, 'invalid_parent', 'parent is archived');
    const okParents: Record<string, string[]> = { area: ['facility', 'area'], equipment: ['area', 'equipment'] };
    if (!okParents[kind].includes(parent.kind)) throw new ApiError(422, 'invalid_parent', `an ${kind} cannot sit under a ${parent.kind}`);
    // walk up to catch cycles on re-parenting
    let cur: Row | undefined = parent;
    for (let depth = 0; cur; depth++) {
      if (cur.id === selfId) throw new ApiError(422, 'cycle', 'that parent would create a loop in the hierarchy');
      if (depth > 50) throw new ApiError(422, 'too_deep', 'hierarchy is too deep');
      cur = cur.parent_id ? this.one('SELECT * FROM asset WHERE id = ?', cur.parent_id) : undefined;
    }
  }

  createAsset(ctx: Ctx, siteId: string, b: { code: string; name: string; kind: string; parentId?: string | null; class?: string; criticality?: string }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    const code = String(b.code ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(code)) throw new ApiError(422, 'invalid_code', 'code must be 1-32 letters, digits, dot, dash or underscore');
    if (!String(b.name ?? '').trim()) throw new ApiError(422, 'invalid_name', 'name is required');
    if (!['facility', 'area', 'equipment'].includes(b.kind)) throw new ApiError(422, 'invalid_kind', 'kind must be facility, area or equipment');
    const crit = b.criticality ?? 'C';
    if (!['A', 'B', 'C'].includes(crit)) throw new ApiError(422, 'invalid_criticality', 'criticality must be A, B or C');
    return tx(this.db, () => {
      this.checkParent(site.id, b.kind, b.parentId ?? null);
      if (this.one('SELECT 1 FROM asset WHERE site_id = ? AND code_norm = ?', site.id, normCode(code))) throw new ApiError(409, 'duplicate_code', `asset code ${code} is already used at this site`);
      const id = newId('ast');
      this.run('INSERT INTO asset (id, site_id, parent_id, code, code_norm, name, kind, class, criticality, status) VALUES (?,?,?,?,?,?,?,?,?,?)', id, site.id, b.parentId ?? null, code, normCode(code), String(b.name).trim(), b.kind, String(b.class ?? ''), crit, 'active');
      this.audit(ctx, site.id, 'asset.create', 'asset', id, 1);
      this.emit(site.id, 'asset', id);
      return this.assetRow(site.id, id);
    });
  }

  updateAsset(ctx: Ctx, siteId: string, id: string, ifMatch: number | undefined, b: { name?: string; parentId?: string | null; criticality?: string; class?: string }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    return tx(this.db, () => {
      const a = this.assetRow(site.id, id);
      this.checkVersion(a, ifMatch);
      const parentId = b.parentId === undefined ? a.parent_id : b.parentId;
      if (parentId !== a.parent_id) this.checkParent(site.id, a.kind, parentId, a.id);
      const crit = b.criticality ?? a.criticality;
      if (!['A', 'B', 'C'].includes(crit)) throw new ApiError(422, 'invalid_criticality', 'criticality must be A, B or C');
      this.run('UPDATE asset SET name = ?, parent_id = ?, criticality = ?, class = ?, version = version + 1 WHERE id = ? AND version = ?', b.name?.trim() || a.name, parentId, crit, b.class ?? a.class, id, a.version);
      this.audit(ctx, site.id, 'asset.update', 'asset', id, a.version + 1);
      this.emit(site.id, 'asset', id);
      return this.assetRow(site.id, id);
    });
  }

  archiveAsset(ctx: Ctx, siteId: string, id: string, ifMatch: number | undefined, reason: string) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    if (!reason || reason.trim().length < 3) throw new ApiError(422, 'reason_required', 'archiving needs a reason');
    return tx(this.db, () => {
      const a = this.assetRow(site.id, id);
      this.checkVersion(a, ifMatch);
      if (this.one("SELECT 1 FROM asset WHERE parent_id = ? AND status = 'active'", id)) throw new ApiError(409, 'has_children', 'archive or move the child assets first');
      this.run("UPDATE asset SET status = 'archived', version = version + 1 WHERE id = ?", id);
      this.audit(ctx, site.id, 'asset.archive', 'asset', id, a.version + 1, reason);
      this.emit(site.id, 'asset', id);
      return this.assetRow(site.id, id);
    });
  }

  /** @internal */ checkVersion(row: Row, ifMatch: number | undefined) {
    if (ifMatch === undefined) throw new ApiError(428, 'if_match_required', 'send If-Match with the version you last saw');
    if (row.version !== ifMatch) throw new ApiError(412, 'version_conflict', 'someone changed this since you loaded it', { currentVersion: row.version });
  }

  // ---------- templates (C05) ----------

  compile(source: unknown) {
    try {
      const c = compileTemplate(source);
      return { ok: true as const, hash: sha256(c.canonical), title: c.title, fields: c.fields.length, order: c.order };
    } catch (e) {
      if (e instanceof CompileError) return { ok: false as const, diagnostics: e.diagnostics };
      throw e;
    }
  }

  compiledFor(templateRow: Row): CompiledTemplate {
    let c = this.compiled.get(templateRow.hash);
    if (!c) {
      c = compileTemplate(templateRow.schema_json);
      if (sha256(c.canonical) !== templateRow.hash) throw new ApiError(500, 'template_hash_mismatch', 'stored template does not match its hash');
      this.compiled.set(templateRow.hash, c);
    }
    return c;
  }

  publishTemplate(ctx: Ctx, siteId: string, b: { key: string; source: unknown }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(String(b.key ?? ''))) throw new ApiError(422, 'invalid_key', 'key must be lower-case letters, digits or dashes');
    let c: CompiledTemplate;
    try {
      c = compileTemplate(b.source);
    } catch (e) {
      if (e instanceof CompileError) throw new ApiError(422, 'template_invalid', 'template has errors', { diagnostics: e.diagnostics });
      throw e;
    }
    const hash = sha256(c.canonical);
    return tx(this.db, () => {
      const latest = this.one('SELECT * FROM template WHERE site_id = ? AND key = ? ORDER BY version DESC LIMIT 1', site.id, b.key);
      if (latest && latest.hash === hash) return { ...this.templateView(latest), unchanged: true };
      const id = newId('tpl');
      const version = (latest?.version ?? 0) + 1;
      this.run('INSERT INTO template (id, site_id, key, version, title, schema_json, hash, published_by, published_at) VALUES (?,?,?,?,?,?,?,?,?)', id, site.id, b.key, version, c.title, c.canonical, hash, ctx.userId, new Date(this.clock.now()).toISOString());
      this.audit(ctx, site.id, 'template.publish', 'template', id, version);
      this.emit(site.id, 'template', id);
      return { ...this.templateView(this.one('SELECT * FROM template WHERE id = ?', id)!), unchanged: false };
    });
  }

  /** @internal */ templateView(t: Row) {
    return { id: t.id, key: t.key, version: t.version, title: t.title, hash: t.hash, publishedAt: t.published_at, publishedBy: t.published_by };
  }

  listTemplates(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    return this.all('SELECT * FROM template WHERE site_id = ? ORDER BY key, version DESC', site.id).map((t) => this.templateView(t));
  }

  getTemplate(ctx: Ctx, siteId: string, id: string) {
    const { site } = this.role(ctx, siteId);
    const t = this.one('SELECT * FROM template WHERE id = ? AND site_id = ?', id, site.id);
    if (!t) throw new ApiError(404, 'not_found', 'template not found');
    return { ...this.templateView(t), compiled: this.compiledFor(t) };
  }

  // ---------- work orders (C06) ----------

  createOrder(ctx: Ctx, siteId: string, b: { assetId: string; templateId: string; title: string; dueAt: string; kind?: string }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    const due = Date.parse(b.dueAt);
    if (Number.isNaN(due)) throw new ApiError(422, 'invalid_due', 'dueAt must be an ISO date-time');
    const kind = b.kind ?? 'corrective';
    if (!['planned', 'corrective'].includes(kind)) throw new ApiError(422, 'invalid_kind', 'kind must be planned or corrective');
    if (!String(b.title ?? '').trim()) throw new ApiError(422, 'invalid_title', 'title is required');
    return tx(this.db, () => this.insertOrder(ctx, site.id, { ...b, kind, dueMs: due, planId: null }));
  }

  private insertOrder(ctx: Ctx, siteId: string, b: { assetId: string; templateId: string; title: string; kind: string; dueMs: number; planId: string | null }) {
    const asset = this.one('SELECT * FROM asset WHERE id = ? AND site_id = ?', b.assetId, siteId);
    if (!asset) throw new ApiError(422, 'invalid_asset', 'asset not found at this site');
    if (asset.status !== 'active') throw new ApiError(422, 'asset_archived', 'cannot create work for an archived asset');
    const tpl = this.one('SELECT * FROM template WHERE id = ? AND site_id = ?', b.templateId, siteId);
    if (!tpl) throw new ApiError(422, 'invalid_template', 'template not found at this site');
    const id = newId('wo');
    const now = this.clock.now();
    this.run('INSERT INTO work_order (id, site_id, asset_id, template_id, title, kind, status, due_at, plan_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', id, siteId, asset.id, tpl.id, b.title.trim(), b.kind, 'OPEN', b.dueMs, b.planId, now);
    this.run('INSERT INTO work_event (order_id, seq, actor, action, from_status, to_status, at) VALUES (?,?,?,?,?,?,?)', id, 1, ctx.userId, 'create', null, 'OPEN', now);
    this.audit(ctx, siteId, 'work.create', 'work_order', id, 1);
    this.emit(siteId, 'work_order', id);
    return this.orderSummary(this.one('SELECT * FROM work_order WHERE id = ?', id)!);
  }

  /** @internal */ orderSummary(o: Row) {
    return { id: o.id, siteId: o.site_id, assetId: o.asset_id, templateId: o.template_id, title: o.title, kind: o.kind, status: o.status, assignee: o.assignee, dueAt: new Date(o.due_at).toISOString(), planId: o.plan_id, version: o.version, overdue: o.due_at < this.clock.now() && !CLOSED.includes(o.status) };
  }

  listOrders(ctx: Ctx, siteId: string, opts: { status?: string; assignee?: string } = {}) {
    const { site, role } = this.role(ctx, siteId);
    const rows = this.all(
      `SELECT o.*, a.code AS asset_code, a.name AS asset_name FROM work_order o JOIN asset a ON a.id = o.asset_id WHERE o.site_id = ? ${opts.status ? 'AND o.status = ?' : ''} ORDER BY o.due_at, o.id LIMIT 500`,
      ...[site.id, ...(opts.status ? [opts.status] : [])],
    );
    return rows
      .filter((o) => !opts.assignee || o.assignee === opts.assignee)
      .map((o) => ({ ...this.orderSummary(o), assetCode: o.asset_code, assetName: o.asset_name, mine: role === 'technician' && o.assignee === ctx.userId }));
  }

  getOrder(ctx: Ctx, siteId: string, id: string) {
    const { site } = this.role(ctx, siteId);
    const o = this.one('SELECT * FROM work_order WHERE id = ? AND site_id = ?', id, site.id);
    if (!o) throw new ApiError(404, 'not_found', 'work order not found');
    const tpl = this.one('SELECT * FROM template WHERE id = ?', o.template_id)!;
    const asset = this.one('SELECT id, code, name FROM asset WHERE id = ?', o.asset_id)!;
    const events = this.all('SELECT seq, actor, action, from_status AS "from", to_status AS "to", reason, answers_hash AS answersHash, at FROM work_event WHERE order_id = ? ORDER BY seq', id).map((e) => ({ ...e, at: new Date(e.at).toISOString() }) as Row);
    const subs = this.all('SELECT revision, answers_json, template_hash, submitted_by, submitted_at FROM submission WHERE order_id = ? ORDER BY revision', id).map((s) => ({ revision: s.revision, answers: JSON.parse(s.answers_json), templateHash: s.template_hash, submittedBy: s.submitted_by, submittedAt: new Date(s.submitted_at).toISOString() }));
    const asg = this.one('SELECT * FROM assignment WHERE order_id = ? AND active = 1', id);
    return {
      ...this.orderSummary(o),
      asset,
      template: { ...this.templateView(tpl), compiled: this.compiledFor(tpl) },
      assignment: asg ? { technician: asg.technician, start: new Date(asg.start_at).toISOString(), end: new Date(asg.end_at).toISOString(), local: `${formatLocal(asg.start_at, site.tz)} to ${toLocal(asg.end_at, site.tz).time}` } : null,
      events,
      submissions: subs,
    };
  }

  /** Run one lifecycle action. Call inside idempotent(). */
  orderAction(ctx: Ctx, siteId: string, id: string, action: WorkAction, ifMatch: number | undefined, b: Record<string, any>): { status: number; body: unknown } {
    const { site, role } = this.role(ctx, siteId);
    const o = this.one('SELECT * FROM work_order WHERE id = ? AND site_id = ?', id, site.id);
    if (!o) throw new ApiError(404, 'not_found', 'work order not found');
    this.checkVersion(o, ifMatch);
    const check = checkTransition(o.status as WorkStatus, action, { role, isAssignee: o.assignee === ctx.userId, reason: b.reason });
    if (!check.ok) throw new ApiError(check.code === 'forbidden' ? 403 : 409, check.code, check.message);
    const now = this.clock.now();
    let assignee = o.assignee;
    let answersHash: string | null = null;

    if (action === 'assign') {
      const tech = String(b.technician ?? '');
      const m = this.one("SELECT 1 FROM membership WHERE user_id = ? AND site_id = ? AND role = 'technician'", tech, site.id);
      if (!m) throw new ApiError(422, 'invalid_technician', 'pick a technician who works at this site');
      const start = Date.parse(b.start);
      const end = Date.parse(b.end);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) throw new ApiError(422, 'invalid_slot', 'slot needs a start before its end');
      const clash = this.slotConflicts(ctx, tech, { start, end }, id);
      if (clash.length) throw new ApiError(409, 'slot_conflict', 'the technician is already booked then', { conflicts: clash });
      this.run('DELETE FROM assignment WHERE order_id = ?', id);
      this.run('INSERT INTO assignment (order_id, technician, start_at, end_at, active) VALUES (?,?,?,?,1)', id, tech, start, end);
      assignee = tech;
    } else if (action === 'unassign') {
      this.run('UPDATE assignment SET active = 0 WHERE order_id = ?', id);
      assignee = null;
    } else if (action === 'cancel') {
      this.run('UPDATE assignment SET active = 0 WHERE order_id = ?', id);
    } else if (action === 'submit') {
      const tpl = this.one('SELECT * FROM template WHERE id = ?', o.template_id)!;
      if (b.templateHash && b.templateHash !== tpl.hash) throw new ApiError(409, 'template_changed', 'the form you filled in is a different template version; review it again');
      const answers = b.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new ApiError(422, 'invalid_answers', 'answers must be an object');
      const result = evaluate(this.compiledFor(tpl), answers);
      if (!result.valid) throw new ApiError(422, 'inspection_invalid', 'the inspection has problems', { errors: result.errors });
      const json = canonicalJson(result.normalized);
      answersHash = sha256(json);
      const rev = (this.one('SELECT max(revision) AS r FROM submission WHERE order_id = ?', id)!.r ?? 0) + 1;
      this.run('INSERT INTO submission (id, order_id, revision, answers_json, template_hash, submitted_by, submitted_at) VALUES (?,?,?,?,?,?,?)', newId('sub'), id, rev, json, tpl.hash, ctx.userId, now);
    }

    if (action === 'submit' || action === 'cancel' || action === 'unassign') this.run('DELETE FROM order_draft WHERE order_id = ?', id);
    if (action === 'reopen') {
      // the technician continues from the last submitted answers
      const last = this.one('SELECT answers_json, template_hash FROM submission WHERE order_id = ? ORDER BY revision DESC LIMIT 1', id);
      if (last) {
        this.run('DELETE FROM order_draft WHERE order_id = ?', id);
        // versions keep rising across reopen so a device holding an older draft version gets 412, not an overwrite
        const v = (this.one('SELECT count(*) AS n FROM work_event WHERE order_id = ?', id)!.n as number) * 100 + 1;
        this.run('INSERT INTO order_draft (order_id, site_id, actor, template_hash, answers_json, version, updated_at) VALUES (?,?,?,?,?,?,?)', id, site.id, ctx.userId, last.template_hash, last.answers_json, v, now);
      }
    }
    const closedAt = CLOSED.includes(check.to) ? now : null;
    const res = this.run('UPDATE work_order SET status = ?, assignee = ?, closed_at = ?, version = version + 1 WHERE id = ? AND version = ?', check.to, assignee, closedAt, id, o.version);
    if (Number(res.changes) !== 1) throw new ApiError(412, 'version_conflict', 'someone changed this since you loaded it');
    const seq = this.one('SELECT max(seq) AS s FROM work_event WHERE order_id = ?', id)!.s + 1;
    this.run('INSERT INTO work_event (order_id, seq, actor, action, from_status, to_status, reason, answers_hash, at) VALUES (?,?,?,?,?,?,?,?,?)', id, seq, ctx.userId, action, o.status, check.to, b.reason ?? null, answersHash, now);
    this.audit(ctx, site.id, `work.${action}`, 'work_order', id, o.version + 1, b.reason);
    this.emit(site.id, 'work_order', id);
    return { status: 200, body: this.orderSummary(this.one('SELECT * FROM work_order WHERE id = ?', id)!) };
  }

  // ---------- assignment calendar (C08) ----------

  /** Active slots of a technician that overlap a candidate, across every site.
   * Slots at a site the caller cannot see are reported without details. */
  slotConflicts(ctx: Ctx, technician: string, cand: Interval, exceptOrder?: string) {
    const rows = this.all('SELECT a.order_id, a.start_at AS start, a.end_at AS end, o.site_id, o.title FROM assignment a JOIN work_order o ON o.id = a.order_id WHERE a.technician = ? AND a.active = 1', technician)
      .filter((r) => r.order_id !== exceptOrder);
    const visible = new Set(this.all('SELECT site_id FROM membership WHERE user_id = ?', ctx.userId).map((r) => r.site_id));
    return conflicts(cand, rows as any[]).map((r: Row) =>
      visible.has(r.site_id)
        ? { orderId: r.order_id, title: r.title, start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString() }
        : { orderId: null, title: 'Busy (another site)', start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString() },
    );
  }

  /** Check a proposed slot and suggest free slots in the 09:00-17:00 shift of that local day. */
  previewSlot(ctx: Ctx, siteId: string, b: { technician: string; start: string; end: string }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    const start = Date.parse(b.start);
    const end = Date.parse(b.end);
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) throw new ApiError(422, 'invalid_slot', 'slot needs a start before its end');
    const clash = this.slotConflicts(ctx, b.technician, { start, end });
    const day = toLocal(start, site.tz).date;
    const shift = { start: localToUtc(day, '09:00', site.tz).ms, end: localToUtc(day, '17:00', site.tz).ms };
    const busy = this.all('SELECT start_at AS start, end_at AS end FROM assignment WHERE technician = ? AND active = 1', b.technician) as unknown as Interval[];
    const dur = end - start;
    const suggestions: { start: string; end: string; local: string }[] = [];
    for (const w of freeSlots([shift], busy, dur)) {
      for (let t = w.start; t + dur <= w.end && suggestions.length < 3; t += dur) suggestions.push({ start: new Date(t).toISOString(), end: new Date(t + dur).toISOString(), local: formatLocal(t, site.tz) });
    }
    return { ok: clash.length === 0, conflicts: clash, suggestions, zone: site.tz };
  }

  calendar(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    return this.all("SELECT a.*, o.title, o.status, o.due_at, u.name AS tech_name FROM assignment a JOIN work_order o ON o.id = a.order_id JOIN app_user u ON u.id = a.technician WHERE o.site_id = ? AND a.active = 1 ORDER BY a.start_at", site.id).map((r) => ({
      orderId: r.order_id, title: r.title, status: r.status, technician: r.technician, technicianName: r.tech_name,
      start: new Date(r.start_at).toISOString(), end: new Date(r.end_at).toISOString(), local: `${formatLocal(r.start_at, site.tz)} to ${toLocal(r.end_at, site.tz).time}`,
    }));
  }

  // ---------- preventive planner (C07) ----------

  createPlan(ctx: Ctx, siteId: string, b: { assetId: string; templateId: string; title: string; anchorDate: string; time: string; unit: string; interval: number }) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    const r: Recurrence = { anchorDate: b.anchorDate, time: b.time, zone: site.tz, unit: b.unit as Recurrence['unit'], interval: Number(b.interval) };
    const errs = validateRecurrence(r);
    if (errs.length) throw new ApiError(422, 'invalid_plan', errs.join('; '));
    return tx(this.db, () => {
      if (!this.one("SELECT 1 FROM asset WHERE id = ? AND site_id = ? AND status = 'active'", b.assetId, site.id)) throw new ApiError(422, 'invalid_asset', 'asset not found at this site');
      if (!this.one('SELECT 1 FROM template WHERE id = ? AND site_id = ?', b.templateId, site.id)) throw new ApiError(422, 'invalid_template', 'template not found at this site');
      const id = newId('pln');
      this.run('INSERT INTO plan (id, site_id, asset_id, template_id, title, anchor_date, time, zone, unit, interval) VALUES (?,?,?,?,?,?,?,?,?,?)', id, site.id, b.assetId, b.templateId, b.title, r.anchorDate, r.time, r.zone, r.unit, r.interval);
      this.run('INSERT INTO plan_history (plan_id, version, def_json, effective_from, changed_by, reason, at) VALUES (?,?,?,?,?,?,?)', id, 1, JSON.stringify({ title: b.title, anchorDate: r.anchorDate, time: r.time, zone: r.zone, unit: r.unit, interval: r.interval, enabled: true, templateId: b.templateId }), 0, ctx.userId, 'created', this.clock.now());
      this.audit(ctx, site.id, 'plan.create', 'plan', id, 1);
      this.emit(site.id, 'plan', id);
      return this.one('SELECT * FROM plan WHERE id = ?', id);
    });
  }

  listPlans(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    return this.all('SELECT p.*, a.code AS asset_code, (SELECT count(*) FROM occurrence oc WHERE oc.plan_id = p.id) AS occurrences FROM plan p JOIN asset a ON a.id = p.asset_id WHERE p.site_id = ? ORDER BY p.title', site.id);
  }

  /** Generate work orders for [now - recovery, now + horizon). Safe to run twice or concurrently:
   * (plan, version, local key) is unique, so a second run finds the occurrence and skips it. */
  runPlanner(ctx: Ctx, siteId: string) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    const now = this.clock.now();
    const from = now - this.recoveryDays * 86_400_000;
    const to = now + this.horizonDays * 86_400_000;
    const summary = { created: 0, existing: 0, truncated: false, gapShifted: 0, foldEarlier: 0, window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } };
    for (const p of this.all('SELECT * FROM plan WHERE site_id = ? AND enabled = 1', site.id)) {
      const r: Recurrence = { anchorDate: p.anchor_date, time: p.time, zone: p.zone, unit: p.unit, interval: p.interval };
      const { items, truncated } = occurrencesBetween(r, Math.max(from, p.effective_from ?? 0), to, this.plannerLimit);
      summary.truncated ||= truncated;
      for (const occ of items) {
        tx(this.db, () => {
          if (this.one('SELECT 1 FROM occurrence WHERE plan_id = ? AND plan_version = ? AND local_key = ?', p.id, p.version, occ.localKey)) {
            summary.existing++;
            return;
          }
          const order = this.insertOrder(ctx, site.id, { assetId: p.asset_id, templateId: p.template_id, title: `${p.title} (${occ.localKey.replace('T', ' ')})`, kind: 'planned', dueMs: occ.dueMs, planId: p.id });
          this.run('INSERT INTO occurrence (plan_id, plan_version, local_key, order_id, due_at) VALUES (?,?,?,?,?)', p.id, p.version, occ.localKey, order.id, occ.dueMs);
          summary.created++;
          if (occ.resolution === 'gap_shifted') summary.gapShifted++;
          if (occ.resolution === 'fold_earlier') summary.foldEarlier++;
        });
      }
    }
    tx(this.db, () => this.audit(ctx, site.id, 'planner.run', 'planner', site.code, null, `${summary.created} created, ${summary.existing} existing`));
    return summary;
  }

  // ---------- telemetry (C09, C10) ----------

  registerSource(siteId: string, id: string, label: string, simulated: boolean): string {
    const token = `egs_${randomUUID().replace(/-/g, '')}`;
    this.run('INSERT INTO source (id, site_id, token_hash, label, simulated) VALUES (?,?,?,?,?)', id, siteId, sha256(token), label, simulated ? 1 : 0);
    return token;
  }

  sourceForToken(token: string | undefined): Row {
    const s = token ? this.one('SELECT * FROM source WHERE token_hash = ?', sha256(token)) : undefined;
    if (!s) throw new ApiError(401, 'unauthenticated', 'unknown source token');
    return s;
  }

  /** Batch ingest. Per-item results come back in the same order as the input. */
  ingest(source: Row, samples: Partial<Sample>[]) {
    if (!Array.isArray(samples) || samples.length === 0 || samples.length > 500) throw new ApiError(422, 'invalid_batch', 'send 1-500 samples');
    const now = this.clock.now();
    const results: { sampleId: unknown; status: 'accepted' | 'duplicate' | 'conflict' | 'rejected'; reason?: string }[] = [];
    const touched = new Set<string>();
    tx(this.db, () => {
      for (const s of samples) {
        const ch = s && typeof s.channelId === 'string' ? (this.one('SELECT * FROM channel WHERE id = ?', s.channelId) as Row | undefined) : undefined;
        // The channel must belong to this source; a client cannot claim another site's channel.
        const info = ch && ch.source_id === source.id ? { id: ch.id, unit: ch.unit, sourceId: ch.source_id } : undefined;
        const reason = checkSample({ ...s, sourceId: s?.sourceId ?? source.id }, info, now, this.rawRetentionMs);
        if (reason) {
          results.push({ sampleId: s?.sampleId, status: 'rejected', reason });
          continue;
        }
        const eventMs = Date.parse(s.eventAt!);
        const hash = sha256(canonicalJson({ c: s.channelId, t: eventMs, q: s.sourceSeq, v: s.value }));
        const prev = this.one('SELECT hash FROM sample WHERE source_id = ? AND sample_id = ?', source.id, s.sampleId);
        if (prev) {
          results.push({ sampleId: s.sampleId, status: prev.hash === hash ? 'duplicate' : 'conflict' });
          continue;
        }
        this.run('INSERT INTO sample (source_id, sample_id, channel_id, event_ms, receive_ms, source_seq, value, hash, simulated) VALUES (?,?,?,?,?,?,?,?,?)', source.id, s.sampleId, s.channelId, eventMs, now, s.sourceSeq, s.value, hash, source.simulated);
        results.push({ sampleId: s.sampleId, status: 'accepted' });
        touched.add(s.channelId!);
        for (const res of [60, 3600]) {
          const bucket = Math.floor(eventMs / (res * 1000)) * res * 1000;
          this.run('INSERT OR IGNORE INTO dirty_bucket (channel_id, resolution_sec, bucket_start, marked_at) VALUES (?,?,?,?)', s.channelId, res, bucket, now);
          this.run("UPDATE aggregate SET quality = 'partial' WHERE channel_id = ? AND resolution_sec = ? AND bucket_start = ?", s.channelId, res, bucket);
        }
      }
      for (const chId of touched) this.evaluateAlerts(chId);
      if (touched.size) this.emit(source.site_id, 'telemetry', [...touched].join(','));
    });
    const count = (k: string) => results.filter((r) => r.status === k).length;
    return { accepted: count('accepted'), duplicate: count('duplicate'), conflict: count('conflict'), rejected: count('rejected'), results };
  }

  listChannels(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    const now = this.clock.now();
    return this.all('SELECT c.*, a.code AS asset_code, s.simulated FROM channel c JOIN asset a ON a.id = c.asset_id JOIN source s ON s.id = c.source_id WHERE c.site_id = ? ORDER BY c.id', site.id).map((c) => {
      const last = this.one('SELECT event_ms, value FROM sample WHERE channel_id = ? ORDER BY event_ms DESC, source_seq DESC, sample_id DESC LIMIT 1', c.id);
      return { id: c.id, name: c.name, unit: c.unit, assetCode: c.asset_code, simulated: !!c.simulated, staleAfterSec: c.stale_after_sec, latest: last ? { at: new Date(last.event_ms).toISOString(), value: last.value } : null, freshness: freshness(last?.event_ms ?? null, c.stale_after_sec, now) };
    });
  }

  series(ctx: Ctx, siteId: string, channelId: string, fromIso?: string, toIso?: string, maxBuckets = 300) {
    const { site } = this.role(ctx, siteId);
    const c = this.one('SELECT c.*, s.simulated FROM channel c JOIN source s ON s.id = c.source_id WHERE c.id = ? AND c.site_id = ?', channelId, site.id);
    if (!c) throw new ApiError(404, 'not_found', 'channel not found');
    const now = this.clock.now();
    const to = toIso ? Date.parse(toIso) : now;
    const from = fromIso ? Date.parse(fromIso) : to - 3600_000;
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new ApiError(422, 'invalid_range', 'from must be before to');
    const bucketMs = pickBucketMs(to - from, Math.max(1, Math.min(2000, maxBuckets)));
    const rows = this.all('SELECT event_ms AS eventMs, source_seq AS sourceSeq, sample_id AS sampleId, value FROM sample WHERE channel_id = ? AND event_ms >= ? AND event_ms < ?', c.id, from, to) as any[];
    const last = this.one('SELECT event_ms FROM sample WHERE channel_id = ? ORDER BY event_ms DESC LIMIT 1', c.id);
    return { channel: { id: c.id, name: c.name, unit: c.unit, simulated: !!c.simulated, staleAfterSec: c.stale_after_sec }, from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucketSec: bucketMs / 1000, buckets: rollup(rows, bucketMs), freshness: freshness(last?.event_ms ?? null, c.stale_after_sec, now) };
  }

  // ---------- alerts (C12) ----------

  private evaluateAlerts(channelId: string) {
    for (const rr of this.all('SELECT * FROM alert_rule WHERE channel_id = ? AND enabled = 1', channelId)) {
      const rule: AlertRule = { id: rr.id, version: rr.version, direction: rr.direction, activation: rr.activation, clear: rr.clear, dwellSec: rr.dwell_sec, maxGapSec: rr.max_gap_sec };
      let state: AlertState = JSON.parse(rr.state_json);
      const fresh = this.all('SELECT event_ms, sample_id, value, simulated FROM sample WHERE channel_id = ? AND event_ms > ? ORDER BY event_ms, source_seq, sample_id', channelId, state.lastMs ?? -1);
      for (const s of fresh) {
        const out = step(rule, state, { eventMs: s.event_ms, sampleId: s.sample_id, value: s.value });
        state = out.state;
        for (const ev of out.events) {
          if (ev.kind === 'activated') {
            this.run('INSERT OR IGNORE INTO alert_episode (key, site_id, rule_id, rule_version, channel_id, status, condition, first_breach_at, activated_at, activated_value, simulated) VALUES (?,?,?,?,?,?,?,?,?,?,?)', ev.episodeKey, rr.site_id, rr.id, rr.version, channelId, 'ACTIVE', 'TRUE', ev.firstBreachMs, ev.atMs, ev.value, s.simulated);
            this.emit(rr.site_id, 'alert', ev.episodeKey);
          } else if (ev.kind === 'resolved') {
            this.run("UPDATE alert_episode SET status = 'RESOLVED', condition = NULL, resolved_at = ?, version = version + 1 WHERE key = ?", ev.atMs, ev.episodeKey);
            this.emit(rr.site_id, 'alert', ev.episodeKey);
          } else if (ev.kind === 'condition_unknown' || ev.kind === 'condition_true') {
            this.run('UPDATE alert_episode SET condition = ?, version = version + 1 WHERE key = ?', ev.kind === 'condition_unknown' ? 'UNKNOWN' : 'TRUE', ev.episodeKey);
            this.emit(rr.site_id, 'alert', ev.episodeKey);
          }
        }
      }
      this.run('UPDATE alert_rule SET state_json = ? WHERE id = ?', JSON.stringify(state), rr.id);
    }
  }

  createRule(siteId: string, b: { id: string; channelId: string; name: string; direction: 'high' | 'low'; activation: string; clear: string; dwellSec: number; maxGapSec: number }) {
    this.run('INSERT INTO alert_rule (id, site_id, channel_id, name, version, direction, activation, clear, dwell_sec, max_gap_sec, state_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)', b.id, siteId, b.channelId, b.name, 1, b.direction, b.activation, b.clear, b.dwellSec, b.maxGapSec, JSON.stringify(initialState()));
    this.run('INSERT INTO alert_rule_history (rule_id, version, def_json, changed_by, reason, at) VALUES (?,?,?,?,?,?)', b.id, 1, JSON.stringify({ channelId: b.channelId, name: b.name, direction: b.direction, activation: b.activation, clear: b.clear, dwellSec: b.dwellSec, maxGapSec: b.maxGapSec, enabled: true }), 'system', 'created', this.clock.now());
  }

  listRules(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    return this.all('SELECT id, channel_id AS channelId, name, version, direction, activation, clear, dwell_sec AS dwellSec, max_gap_sec AS maxGapSec, state_json FROM alert_rule WHERE site_id = ?', site.id).map(({ state_json, ...r }) => ({ ...r, phase: JSON.parse(state_json).phase }));
  }

  listAlerts(ctx: Ctx, siteId: string) {
    const { site } = this.role(ctx, siteId);
    const now = this.clock.now();
    return this.all('SELECT e.*, r.name AS rule_name, r.max_gap_sec, c.name AS channel_name, c.unit, (SELECT max(event_ms) FROM sample WHERE channel_id = e.channel_id) AS last_ms FROM alert_episode e JOIN alert_rule r ON r.id = e.rule_id JOIN channel c ON c.id = e.channel_id WHERE e.site_id = ? ORDER BY e.activated_at DESC LIMIT 200', site.id).map((e) => ({
      key: e.key, rule: e.rule_name, ruleVersion: e.rule_version, channel: e.channel_name, unit: e.unit, status: e.status,
      // No reading within the rule's max gap: we do not know whether the condition still holds.
      condition: e.status === 'ACTIVE' && (e.last_ms === null || now - e.last_ms > e.max_gap_sec * 1000) ? 'UNKNOWN' : e.condition,
      firstBreachAt: new Date(e.first_breach_at).toISOString(), activatedAt: new Date(e.activated_at).toISOString(), activatedValue: e.activated_value,
      resolvedAt: e.resolved_at ? new Date(e.resolved_at).toISOString() : null, acknowledged: !!e.ack_by, ackBy: e.ack_by, ackNote: e.ack_note, ackAt: e.ack_at ? new Date(e.ack_at).toISOString() : null, closedReason: e.closed_reason ?? null, review: e.review_by ? { by: e.review_by, note: e.review_note, at: new Date(e.review_at).toISOString() } : null, lastReadingAt: e.last_ms ? new Date(e.last_ms).toISOString() : null, simulated: !!e.simulated, version: e.version,
    }));
  }

  /** Acknowledge = "a person has seen this". It does not clear the condition. */
  ackAlert(ctx: Ctx, siteId: string, key: string, note: string) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager', 'technician']);
    if (!note || note.trim().length < 3) throw new ApiError(422, 'note_required', 'acknowledging needs a short note');
    return tx(this.db, () => {
      const e = this.one('SELECT * FROM alert_episode WHERE key = ? AND site_id = ?', key, site.id);
      if (!e) throw new ApiError(404, 'not_found', 'alert not found');
      if (e.ack_by) throw new ApiError(409, 'already_acknowledged', `already acknowledged by ${e.ack_by}`);
      this.run('UPDATE alert_episode SET ack_by = ?, ack_note = ?, ack_at = ?, version = version + 1 WHERE key = ?', ctx.userId, note.trim(), this.clock.now(), key);
      this.audit(ctx, site.id, 'alert.ack', 'alert', key, e.version + 1, note);
      this.emit(site.id, 'alert', key);
      return this.listAlerts(ctx, siteId).find((a) => a.key === key);
    });
  }

  // ---------- reports (C14) ----------

  report(ctx: Ctx, siteId: string, asOfIso?: string) {
    const { site } = this.role(ctx, siteId);
    const asOf = asOfIso ? Date.parse(asOfIso) : this.clock.now();
    if (Number.isNaN(asOf)) throw new ApiError(422, 'invalid_as_of', 'asOf must be an ISO date-time');
    const orders = this.all('SELECT * FROM work_order WHERE site_id = ? AND created_at <= ?', site.id, asOf);
    // Status as of asOf comes from the immutable event history, not the current row.
    const statusAt = (o: Row): WorkStatus => {
      const ev = this.one('SELECT to_status FROM work_event WHERE order_id = ? AND at <= ? ORDER BY seq DESC LIMIT 1', o.id, asOf);
      return (ev?.to_status ?? 'OPEN') as WorkStatus;
    };
    const firstApproval = (o: Row): number | null => this.one("SELECT min(at) AS t FROM work_event WHERE order_id = ? AND to_status = 'APPROVED' AND at <= ?", o.id, asOf)?.t ?? null;
    let backlog = 0, overdue = 0, approved = 0, canceled = 0, dueEligible = 0, onTime = 0;
    for (const o of orders) {
      const st = statusAt(o);
      if (st === 'CANCELED') {
        canceled++;
        continue;
      }
      if (st === 'APPROVED') approved++;
      else {
        backlog++;
        if (o.due_at < asOf) overdue++;
      }
      if (o.due_at <= asOf) {
        dueEligible++;
        const t = firstApproval(o);
        if (t !== null && t <= o.due_at) onTime++;
      }
    }
    const ratio = (n: number, d: number) => (d === 0 ? 'N/A' : (n / d).toFixed(3));
    const simulatedAlerts = this.one('SELECT count(*) AS n FROM alert_episode WHERE site_id = ? AND activated_at <= ?', site.id, asOf)!.n;
    return {
      site: site.code, asOf: new Date(asOf).toISOString(),
      metrics: { orders: orders.length, backlog, overdue, overdueRatio: ratio(overdue, backlog), approved, canceled, dueEligible, completedOnTime: onTime, compliance: ratio(onTime, dueEligible), alertEpisodes: simulatedAlerts },
      definitions: {
        backlog: 'orders not APPROVED or CANCELED as of asOf',
        overdue: 'backlog orders whose due time is before asOf',
        compliance: 'orders due by asOf and approved on or before their due time, divided by orders due by asOf (canceled excluded); N/A when nothing was due',
      },
    };
  }

  reportCsv(ctx: Ctx, siteId: string, asOfIso?: string): string {
    const rep = this.report(ctx, siteId, asOfIso);
    const { site } = this.role(ctx, siteId);
    const rows = this.all('SELECT o.id, o.title, o.status, o.kind, o.assignee, o.due_at, a.code FROM work_order o JOIN asset a ON a.id = o.asset_id WHERE o.site_id = ? AND o.created_at <= ? ORDER BY o.due_at, o.id', site.id, Date.parse(rep.asOf));
    const lines = [['site', 'as_of', 'order_id', 'asset', 'title', 'kind', 'status_now', 'assignee', 'due_at_utc'].join(',')];
    for (const r of rows) lines.push([rep.site, rep.asOf, r.id, r.code, r.title, r.kind, r.status, r.assignee ?? '', new Date(r.due_at).toISOString()].map(csvCell).join(','));
    lines.push('');
    lines.push('metric,value');
    for (const [k, v] of Object.entries(rep.metrics)) lines.push(`${csvCell(k)},${csvCell(String(v))}`);
    return lines.join('\r\n') + '\r\n';
  }

  // ---------- audit and health (C17) ----------

  auditLog(ctx: Ctx, siteId: string) {
    const { site } = this.need(ctx, siteId, ['admin', 'manager']);
    return this.all('SELECT actor, action, resource, resource_id AS resourceId, version, reason, request_id AS requestId, at FROM audit WHERE site_id = ? ORDER BY id DESC LIMIT 200', site.id).map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
  }

  eventsAfter(ctx: Ctx, siteId: string, after: number) {
    const { site } = this.role(ctx, siteId);
    return { last: this.one('SELECT last_seq FROM site WHERE id = ?', site.id)!.last_seq as number, events: this.all('SELECT seq, kind, resource_id AS resourceId FROM outbox WHERE site_id = ? AND seq > ? ORDER BY seq LIMIT 200', site.id, after) };
  }

  health() {
    const n = (t: string) => this.one(`SELECT count(*) AS n FROM ${t}`)!.n;
    return { status: 'ok', db: 'sqlite', counts: { sites: n('site'), assets: n('asset'), workOrders: n('work_order'), samples: n('sample'), alertEpisodes: n('alert_episode') } };
  }
}

/** CSV cell with quoting and spreadsheet formula neutralizing (=, +, -, @ at the start). */
export function csvCell(v: string): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

