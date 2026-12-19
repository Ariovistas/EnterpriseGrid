// HTTP API and static UI. Same-origin only; a stand-in sign-in replaces Keycloak in this release.
//
// Every route lives on one router mounted at /api/v1 (the versioned contract, see docs/openapi.json)
// and at /api (kept so 0.1 clients keep working). Errors are RFC 9457 problem details that also
// carry the 0.1 fields `error` and `message`.

import express, { NextFunction, Request, Response, Router } from 'express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError, Ctx, Service } from './service.js';
import { ACTIONS, WorkAction } from '../domain/workflow.js';
import { simulateNext } from './seed.js';
import { clearDraft, getDraft, previewMerge, saveDraft } from './drafts.js';
import { readStream, snapshot, SnapshotView } from './streaming.js';
import { createRuleCmd, listRulesV2, reviewAlert, updateRuleCmd } from './rules.js';
import { listPlansV2, previewPlan, updatePlanCmd } from './plans.js';
import { coverageReport, reconcileDirty, seriesV2 } from './rollups.js';
import { completionTrend, downloadExport, exportMeta, listExports, requestExport, runExportJob } from './analytics.js';
import { createBackup, diagnostics, listBackups, listMembers, removeMember, setMemberRole, verifyBackup } from './admin.js';
import { listOrdersPage } from './paging.js';
import { CATALOGS } from '../domain/i18n.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/src/server -> project root
const root = path.resolve(here, '..', '..', '..');

export const MODULES = ['maintenance', 'telemetry', 'reports', 'admin'] as const;
export type Module = (typeof MODULES)[number];

/** Which module owns a route, by its path under /api. A disabled module answers 503 module_unavailable. */
export function moduleOf(p: string): Module | null {
  if (/^\/(ingest|sites\/[^/]+\/(channels|rules|alerts|simulator|coverage))/.test(p)) return 'telemetry';
  if (/^\/(templates|sites\/[^/]+\/(orders|plans|planner|calendar|slots|templates|technicians))/.test(p)) return 'maintenance';
  if (/^\/sites\/[^/]+\/(report|trend|exports)/.test(p)) return 'reports';
  if (/^\/sites\/[^/]+\/(members|diagnostics|backups|audit|rollups)/.test(p)) return 'admin';
  return null;
}

export interface AppOptions {
  simulatorToken?: string;
  /** Modules to switch off (also EG_DISABLE_FEATURES=telemetry,reports). */
  disabled?: Module[];
  /** Session lifetime in minutes of inactivity (also EG_SESSION_TTL_MIN). */
  sessionTtlMin?: number;
  /** Requests per minute per client for sign-in and ingest; 0 turns limiting off. */
  rateLimitPerMin?: { session?: number; ingest?: number };
  /** Where the Angular build lives (defaults to web/dist/web/browser). */
  webRoot?: string;
  /** Run export jobs right after they are requested (the worker also picks them up). */
  inlineExports?: boolean;
}

export function createApp(svc: Service, opts: AppOptions = {}) {
  const app = express();
  const api = Router();
  const ttlMs = (opts.sessionTtlMin ?? Number(process.env.EG_SESSION_TTL_MIN ?? 480)) * 60_000;
  const sessions = new Map<string, { userId: string; expires: number }>();
  const disabled = new Set<string>(opts.disabled ?? (process.env.EG_DISABLE_FEATURES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(express.json({ limit: '256kb' }));

  app.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.setHeader('X-Request-Id', res.locals.requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Angular adds component styles at runtime, so styles allow inline; scripts stay same-origin only.
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });

  const cookie = (req: Request) => /(?:^|;\s*)eg_session=([A-Za-z0-9-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const ctx = (req: Request, res: Response): Ctx => {
    const sid = cookie(req);
    const s = sid ? sessions.get(sid) : undefined;
    if (!s || s.expires <= svc.clock.now()) {
      if (sid) sessions.delete(sid);
      throw new ApiError(401, 'unauthenticated', s ? 'your session expired; sign in again' : 'sign in first');
    }
    s.expires = svc.clock.now() + ttlMs; // sliding expiry
    return { userId: s.userId, requestId: res.locals.requestId };
  };
  // Mutations need a custom header, which a cross-site form or image cannot send.
  app.use((req, _res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !/^\/api(\/v1)?\/ingest$/.test(req.path) && req.get('X-EG-CSRF') !== '1') return next(new ApiError(403, 'csrf', 'missing X-EG-CSRF header'));
    next();
  });

  // Fixed-window rate limit per client address and bucket.
  const hits = new Map<string, { window: number; n: number }>();
  const limit = (bucket: string, perMin: number) => (req: Request, res: Response, next: NextFunction) => {
    if (!perMin) return next();
    const window = Math.floor(svc.clock.now() / 60_000);
    const key = `${bucket}:${req.socket.remoteAddress}`;
    const h = hits.get(key);
    const cur = h && h.window === window ? h : { window, n: 0 };
    cur.n++;
    hits.set(key, cur);
    if (hits.size > 10_000) hits.clear();
    if (cur.n > perMin) {
      res.setHeader('Retry-After', String(60 - Math.floor((svc.clock.now() % 60_000) / 1000)));
      return next(new ApiError(429, 'rate_limited', 'too many requests; wait a minute and try again'));
    }
    next();
  };
  const rl = { session: opts.rateLimitPerMin?.session ?? 30, ingest: opts.rateLimitPerMin?.ingest ?? 1200 };

  api.use((req, _res, next) => {
    const m = moduleOf(req.path);
    if (m && disabled.has(m)) return next(new ApiError(503, 'module_unavailable', `the ${m} module is switched off on this server`, { module: m }));
    next();
  });

  const ifMatch = (req: Request): number | undefined => {
    const v = req.get('If-Match');
    if (v === undefined) return undefined;
    const n = Number(String(v).replace(/^W\//, '').replace(/"/g, ''));
    if (!Number.isInteger(n)) throw new ApiError(400, 'bad_if_match', 'If-Match must be a version number');
    return n;
  };
  const h = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = fn(req, res);
      if (!res.headersSent) res.json(out);
    } catch (e) {
      next(e);
    }
  };
  const P = (req: Request, k: string) => req.params[k] as string;
  const site = (req: Request) => P(req, 'site');
  const csvOut = (res: Response, name: string, csv: string, hash?: string) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    if (hash) res.setHeader('Digest', `sha-256=${Buffer.from(hash, 'hex').toString('base64')}`);
    res.send(csv);
  };

  // ---- meta ----
  api.get('/health', h(() => svc.health()));
  api.get('/features', h(() => ({ modules: MODULES.map((m) => ({ id: m, enabled: !disabled.has(m) })), locales: Object.keys(CATALOGS), apiVersion: 'v1' })));
  api.get('/openapi.json', (_req, res) => res.sendFile(path.join(root, 'docs', 'openapi.json')));

  // ---- session (stand-in for OIDC) ----
  api.get('/users', h(() => svc.listUsers()));
  api.post('/session', limit('session', rl.session), h((req, res) => {
    const user = String(req.body?.user ?? '');
    if (!svc.listUsers().some((u) => u.id === user)) throw new ApiError(422, 'unknown_user', 'pick one of the demo users');
    const sid = randomUUID();
    sessions.set(sid, { userId: user, expires: svc.clock.now() + ttlMs });
    res.setHeader('Set-Cookie', `eg_session=${sid}; HttpOnly; SameSite=Strict; Path=/`);
    return { ...svc.me({ userId: user }), sessionTtlMin: ttlMs / 60_000 };
  }));
  api.delete('/session', h((req, res) => {
    const sid = cookie(req);
    if (sid) sessions.delete(sid);
    res.setHeader('Set-Cookie', 'eg_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return { ok: true };
  }));
  api.get('/me', h((req, res) => svc.me(ctx(req, res))));

  // ---- assets ----
  api.get('/sites/:site/assets', h((req, res) => svc.listAssets(ctx(req, res), site(req), { q: String(req.query.q ?? ''), includeArchived: req.query.archived === '1' })));
  api.post('/sites/:site/assets', h((req, res) => (res.status(201), svc.createAsset(ctx(req, res), site(req), req.body))));
  api.patch('/sites/:site/assets/:id', h((req, res) => svc.updateAsset(ctx(req, res), site(req), P(req, 'id'), ifMatch(req), req.body ?? {})));
  api.post('/sites/:site/assets/:id/archive', h((req, res) => svc.archiveAsset(ctx(req, res), site(req), P(req, 'id'), ifMatch(req), String(req.body?.reason ?? ''))));

  // ---- templates ----
  api.post('/templates/compile', h((req, res) => (ctx(req, res), svc.compile(req.body?.source))));
  api.get('/sites/:site/templates', h((req, res) => svc.listTemplates(ctx(req, res), site(req))));
  api.get('/sites/:site/templates/:id', h((req, res) => svc.getTemplate(ctx(req, res), site(req), P(req, 'id'))));
  api.post('/sites/:site/templates', h((req, res) => (res.status(201), svc.publishTemplate(ctx(req, res), site(req), req.body ?? {}))));

  // ---- work orders ----
  api.get('/sites/:site/technicians', h((req, res) => svc.technicians(ctx(req, res), site(req))));
  api.get('/sites/:site/orders', h((req, res) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    // With limit or cursor: a page and a signed cursor. Without: the whole (capped) list, as in 0.1.
    if (req.query.limit !== undefined || req.query.cursor !== undefined) return listOrdersPage(svc, ctx(req, res), site(req), { limit: Number(req.query.limit ?? 50), cursor: req.query.cursor as string | undefined, status });
    return svc.listOrders(ctx(req, res), site(req), { status });
  }));
  api.post('/sites/:site/orders', h((req, res) => (res.status(201), svc.createOrder(ctx(req, res), site(req), req.body ?? {}))));
  api.get('/sites/:site/orders/:id', h((req, res) => svc.getOrder(ctx(req, res), site(req), P(req, 'id'))));
  api.get('/sites/:site/orders/:id/draft', h((req, res) => getDraft(svc, ctx(req, res), site(req), P(req, 'id'))));
  api.put('/sites/:site/orders/:id/draft', h((req, res) => saveDraft(svc, ctx(req, res), site(req), P(req, 'id'), ifMatch(req), req.body ?? {})));
  api.delete('/sites/:site/orders/:id/draft', h((req, res) => {
    getDraft(svc, ctx(req, res), site(req), P(req, 'id'));
    clearDraft(svc, P(req, 'id'));
    return { ok: true };
  }));
  api.post('/sites/:site/orders/:id/draft/merge-preview', h((req, res) => previewMerge(svc, ctx(req, res), site(req), P(req, 'id'), req.body ?? {})));
  api.post('/sites/:site/orders/:id/:action', h((req, res) => {
    const action = P(req, 'action') as WorkAction;
    if (!ACTIONS.includes(action)) throw new ApiError(404, 'not_found', 'unknown action');
    const c = ctx(req, res);
    const im = ifMatch(req);
    // The idempotency route key ignores the /v1 prefix, so a retry through either path replays.
    const route = `POST /sites/${site(req)}/orders/${P(req, 'id')}/${action}`;
    const out = svc.idempotent(c, route, req.get('Idempotency-Key'), { ifMatch: im, body: req.body }, () => svc.orderAction(c, site(req), P(req, 'id'), action, im, req.body ?? {}));
    if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(out.status);
    return out.body;
  }));
  api.post('/sites/:site/slots/preview', h((req, res) => svc.previewSlot(ctx(req, res), site(req), req.body ?? {})));
  api.get('/sites/:site/calendar', h((req, res) => svc.calendar(ctx(req, res), site(req))));

  // ---- planner ----
  api.get('/sites/:site/plans', h((req, res) => listPlansV2(svc, ctx(req, res), site(req))));
  api.post('/sites/:site/plans', h((req, res) => (res.status(201), svc.createPlan(ctx(req, res), site(req), req.body ?? {}))));
  api.put('/sites/:site/plans/:id', h((req, res) => updatePlanCmd(svc, ctx(req, res), site(req), P(req, 'id'), ifMatch(req), req.body ?? {})));
  api.post('/sites/:site/plans/:id/preview', h((req, res) => previewPlan(svc, ctx(req, res), site(req), P(req, 'id'), req.body?.change ?? {}, Number(req.body?.count ?? 8))));
  api.post('/sites/:site/planner/run', h((req, res) => svc.runPlanner(ctx(req, res), site(req))));

  // ---- telemetry and alerts ----
  api.post('/ingest', limit('ingest', rl.ingest), h((req) => {
    const token = /^Bearer (\S+)$/.exec(req.get('Authorization') ?? '')?.[1];
    return svc.ingest(svc.sourceForToken(token), req.body?.samples);
  }));
  // The labeled simulator runs in the background (see main.ts); managers can switch a vibration fault on or off.
  const sim = { fault: false, seed: 69 };
  app.locals.simTick = () => (opts.simulatorToken ? simulateNext(svc, opts.simulatorToken, { seed: sim.seed, minutes: 5, fault: sim.fault }) : null);
  const simSite = (req: Request, res: Response, write: boolean) => {
    const r = svc.role(ctx(req, res), site(req));
    if (r.site.id !== 'site_rvb' || !opts.simulatorToken) throw new ApiError(404, 'not_found', 'no simulator is configured for this site');
    if (write && !['admin', 'manager'].includes(r.role)) throw new ApiError(403, 'forbidden', 'only a manager can change the simulator');
  };
  api.get('/sites/:site/simulator', h((req, res) => (simSite(req, res, false), { simulated: true, fault: sim.fault, intervalSec: 10 })));
  api.post('/sites/:site/simulator', h((req, res) => {
    simSite(req, res, true);
    sim.fault = req.body?.fault === true;
    const tick = app.locals.simTick();
    return { simulated: true, fault: sim.fault, intervalSec: 10, added: tick?.accepted ?? 0 };
  }));
  api.get('/sites/:site/channels', h((req, res) => svc.listChannels(ctx(req, res), site(req))));
  api.get('/sites/:site/channels/:id/series', h((req, res) => {
    const q = req.query as Record<string, string | undefined>;
    if (q.resolution === undefined) return svc.series(ctx(req, res), site(req), P(req, 'id'), q.from, q.to);
    return seriesV2(svc, ctx(req, res), site(req), P(req, 'id'), { from: q.from, to: q.to, resolution: q.resolution, maxBuckets: q.maxBuckets ? Number(q.maxBuckets) : undefined });
  }));
  api.get('/sites/:site/coverage', h((req, res) => coverageReport(svc, ctx(req, res), site(req), Math.min(31, Math.max(1, Number(req.query.days ?? 7))))));
  api.get('/sites/:site/rules', h((req, res) => listRulesV2(svc, ctx(req, res), site(req))));
  api.post('/sites/:site/rules', h((req, res) => (res.status(201), createRuleCmd(svc, ctx(req, res), site(req), req.body ?? {}))));
  api.put('/sites/:site/rules/:id', h((req, res) => updateRuleCmd(svc, ctx(req, res), site(req), P(req, 'id'), ifMatch(req), req.body ?? {})));
  api.get('/sites/:site/alerts', h((req, res) => svc.listAlerts(ctx(req, res), site(req))));
  api.post('/sites/:site/alerts/:key/ack', h((req, res) => svc.ackAlert(ctx(req, res), site(req), P(req, 'key'), String(req.body?.note ?? ''))));
  api.post('/sites/:site/alerts/:key/review', h((req, res) => reviewAlert(svc, ctx(req, res), site(req), P(req, 'key'), String(req.body?.note ?? ''))));

  // ---- reports and exports ----
  api.get('/sites/:site/report', h((req, res) => svc.report(ctx(req, res), site(req), req.query.asOf as string | undefined)));
  api.get('/sites/:site/report.csv', (req, res, next) => {
    try {
      csvOut(res, `enterprisegrid-${site(req)}-report.csv`, svc.reportCsv(ctx(req, res), site(req), req.query.asOf as string | undefined));
    } catch (e) {
      next(e);
    }
  });
  api.get('/sites/:site/trend', h((req, res) => completionTrend(svc, ctx(req, res), site(req), req.query as Record<string, string>)));
  api.get('/sites/:site/exports', h((req, res) => listExports(svc, ctx(req, res), site(req))));
  api.post('/sites/:site/exports', h((req, res) => {
    const c = ctx(req, res);
    const id = requestExport(svc, c, site(req), req.body ?? {});
    if (opts.inlineExports !== false) runExportJob(svc, id);
    res.status(202).setHeader('Location', `/api/v1/sites/${site(req)}/exports/${id}`);
    return exportMeta(svc, c, site(req), id);
  }));
  api.get('/sites/:site/exports/:id', h((req, res) => exportMeta(svc, ctx(req, res), site(req), P(req, 'id'))));
  api.get('/sites/:site/exports/:id/download', (req, res, next) => {
    try {
      const out = downloadExport(svc, ctx(req, res), site(req), P(req, 'id'));
      csvOut(res, out.filename, out.csv, out.sha256);
    } catch (e) {
      next(e);
    }
  });

  // ---- administration and operations ----
  api.get('/sites/:site/audit', h((req, res) => svc.auditLog(ctx(req, res), site(req))));
  api.get('/sites/:site/members', h((req, res) => listMembers(svc, ctx(req, res), site(req))));
  api.put('/sites/:site/members/:user', h((req, res) => setMemberRole(svc, ctx(req, res), site(req), P(req, 'user'), String(req.body?.role ?? ''), String(req.body?.reason ?? ''))));
  api.delete('/sites/:site/members/:user', h((req, res) => removeMember(svc, ctx(req, res), site(req), P(req, 'user'), String(req.body?.reason ?? req.query.reason ?? ''))));
  api.get('/sites/:site/diagnostics', h((req, res) => diagnostics(svc, ctx(req, res), site(req))));
  api.get('/sites/:site/backups', h((req, res) => listBackups(svc, ctx(req, res), site(req))));
  api.post('/sites/:site/backups', h((req, res) => (res.status(201), createBackup(svc, ctx(req, res), site(req)))));
  api.post('/sites/:site/backups/:id/verify', h((req, res) => verifyBackup(svc, ctx(req, res), site(req), P(req, 'id'))));
  api.post('/sites/:site/rollups/reconcile', h((req, res) => (svc.need(ctx(req, res), site(req), ['admin']), reconcileDirty(svc))));

  // ---- live updates ----
  api.get('/sites/:site/events', h((req, res) => svc.eventsAfter(ctx(req, res), site(req), Number(req.query.after ?? 0) || 0)));
  api.get('/sites/:site/snapshot', h((req, res) => snapshot(svc, ctx(req, res), site(req), String(req.query.view ?? 'overview') as SnapshotView)));

  // Server-sent events after a cursor. A cursor older than the retained journal (or from the future)
  // gets a `reset` event: the client must take a fresh snapshot instead of silently missing changes.
  api.get('/sites/:site/stream', (req, res, next) => {
    let c: Ctx;
    let cursor: number;
    try {
      c = ctx(req, res);
      const head = readStream(svc, c, site(req), 0);
      const given = req.get('Last-Event-ID') ?? (req.query.after as string | undefined);
      cursor = given === undefined ? (head.kind === 'events' ? head.last : head.last) : Number(given) || 0;
    } catch (e) {
      return next(e);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const tick = () => {
      try {
        const r = readStream(svc, c, site(req), cursor);
        if (r.kind === 'reset') {
          res.write(`event: reset\ndata: ${JSON.stringify({ floor: r.floor, last: r.last })}\n\n`);
          cursor = r.last;
          return;
        }
        for (const e of r.events) {
          res.write(`id: ${e.seq}\nevent: invalidate\ndata: ${JSON.stringify(e)}\n\n`);
          cursor = e.seq;
        }
      } catch {
        res.end(); // membership removed or session gone: stop sending
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    const hb = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    req.on('close', () => {
      clearInterval(t);
      clearInterval(hb);
    });
  });

  app.use('/api/v1', api);
  app.use('/api', api);
  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'not_found', 'no such endpoint')));

  // ---- static UI ----
  // The Angular app (web/) when it has been built; the 0.1 no-build UI stays at /classic/.
  app.use('/lib', express.static(path.join(root, 'dist', 'src', 'domain')));
  app.use('/classic', express.static(path.join(root, 'public')));
  const webRoot = opts.webRoot ?? path.join(root, 'web', 'dist', 'web', 'browser');
  if (fs.existsSync(path.join(webRoot, 'index.html'))) {
    app.use(express.static(webRoot, { index: 'index.html' }));
    app.get(/^\/(?!api\/|classic\/|lib\/).*/, (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));
  } else {
    app.get('/', (_req, res) => res.redirect('/classic/'));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const send = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
      res
        .status(status)
        .type('application/problem+json')
        .send(JSON.stringify({ type: `urn:enterprisegrid:problem:${code}`, title: code.replace(/_/g, ' '), status, detail: message, error: code, message, requestId: res.locals.requestId, ...extra }));
    if (err instanceof ApiError) return send(err.status, err.code, err.message, err.extra);
    if (err && typeof err === 'object' && 'type' in err && (err as any).type === 'entity.parse.failed') return send(400, 'bad_json', 'request body is not valid JSON');
    if (err && typeof err === 'object' && 'type' in err && (err as any).type === 'entity.too.large') return send(413, 'too_large', 'request body is too large');
    console.error(err);
    send(500, 'internal', 'something went wrong');
  });
  return app;
}

/** Every route the API serves under /api/v1, as "METHOD /path" with Express params, for the OpenAPI contract test. */
export function listRoutes(app: express.Express): string[] {
  const out = new Set<string>();
  const walk = (stack: any[]) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods)) if (m !== '_all') out.add(`${m.toUpperCase()} ${layer.route.path}`);
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack);
      }
    }
  };
  const apiLayer = ((app as any).router?.stack ?? []).find((l: any) => l.handle?.stack && l.matchers);
  walk(apiLayer ? apiLayer.handle.stack : []);
  return [...out].sort();
}
