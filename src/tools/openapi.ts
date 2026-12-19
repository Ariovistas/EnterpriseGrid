// Builds docs/openapi.json from this table. The contract test (test/openapi.test.ts) checks that the
// table and the Express router list exactly the same routes, and that the committed file is current.
// Run: npm run openapi

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Op = [method: string, path: string, tag: string, summary: string, opts?: { roles?: string; public?: boolean; ifMatch?: boolean; idem?: boolean; csv?: boolean; sse?: boolean; status?: number }];

export const OPERATIONS: Op[] = [
  ['GET', '/health', 'meta', 'Liveness and row counts', { public: true }],
  ['GET', '/features', 'meta', 'Enabled modules, locales and API version', { public: true }],
  ['GET', '/openapi.json', 'meta', 'This document', { public: true }],
  ['GET', '/users', 'session', 'Demo users for the stand-in sign-in', { public: true }],
  ['POST', '/session', 'session', 'Sign in as a demo user (sets an HttpOnly session cookie; rate limited)', { public: true }],
  ['DELETE', '/session', 'session', 'Sign out', { public: true }],
  ['GET', '/me', 'session', 'Current user and site memberships'],
  ['GET', '/sites/{site}/assets', 'assets', 'Asset hierarchy (search with q, archived=1 to include archived)'],
  ['POST', '/sites/{site}/assets', 'assets', 'Create an asset', { roles: 'admin, manager', status: 201 }],
  ['PATCH', '/sites/{site}/assets/{id}', 'assets', 'Rename, move or reclassify an asset', { roles: 'admin, manager', ifMatch: true }],
  ['POST', '/sites/{site}/assets/{id}/archive', 'assets', 'Archive an asset with a reason', { roles: 'admin, manager', ifMatch: true }],
  ['POST', '/templates/compile', 'templates', 'Compile an inspection template and return diagnostics'],
  ['GET', '/sites/{site}/templates', 'templates', 'Published inspection templates'],
  ['GET', '/sites/{site}/templates/{id}', 'templates', 'One template with its compiled form'],
  ['POST', '/sites/{site}/templates', 'templates', 'Publish a new immutable template version', { roles: 'admin, manager', status: 201 }],
  ['GET', '/sites/{site}/technicians', 'work', 'Technicians at a site'],
  ['GET', '/sites/{site}/orders', 'work', 'Work orders; with limit/cursor returns {items, nextCursor} (signed keyset cursor)'],
  ['POST', '/sites/{site}/orders', 'work', 'Create a corrective work order', { roles: 'admin, manager', status: 201 }],
  ['GET', '/sites/{site}/orders/{id}', 'work', 'Work order with history, assignment and submissions'],
  ['POST', '/sites/{site}/orders/{id}/{action}', 'work', 'Workflow action: assign, unassign, start, submit, approve, reopen, cancel', { ifMatch: true, idem: true }],
  ['GET', '/sites/{site}/orders/{id}/draft', 'drafts', 'Server copy of the inspection draft (assignee or manager)'],
  ['PUT', '/sites/{site}/orders/{id}/draft', 'drafts', 'Save the draft; If-Match 0 creates it; 412 returns the current draft to merge', { roles: 'assigned technician', ifMatch: true }],
  ['DELETE', '/sites/{site}/orders/{id}/draft', 'drafts', 'Discard the draft'],
  ['POST', '/sites/{site}/orders/{id}/draft/merge-preview', 'drafts', 'Three-way merge of base, local and the server draft'],
  ['POST', '/sites/{site}/slots/preview', 'calendar', 'Check a technician slot for conflicts and suggest free slots'],
  ['GET', '/sites/{site}/calendar', 'calendar', 'Assignments in site-local time'],
  ['GET', '/sites/{site}/plans', 'planner', 'Preventive plans with version history'],
  ['POST', '/sites/{site}/plans', 'planner', 'Create a preventive plan', { roles: 'admin, manager', status: 201 }],
  ['PUT', '/sites/{site}/plans/{id}', 'planner', 'New plan version (reason required); cancels untouched future work of older versions', { roles: 'admin, manager', ifMatch: true }],
  ['POST', '/sites/{site}/plans/{id}/preview', 'planner', 'Next due dates for a plan, optionally with a proposed change'],
  ['POST', '/sites/{site}/planner/run', 'planner', 'Generate due work now (idempotent)', { roles: 'admin, manager' }],
  ['POST', '/ingest', 'telemetry', 'Ingest up to 500 samples with a source bearer token (rate limited)', { public: true }],
  ['GET', '/sites/{site}/simulator', 'telemetry', 'Labeled simulator status'],
  ['POST', '/sites/{site}/simulator', 'telemetry', 'Switch the simulated vibration fault on or off', { roles: 'admin, manager' }],
  ['GET', '/sites/{site}/channels', 'telemetry', 'Channels with freshness'],
  ['GET', '/sites/{site}/channels/{id}/series', 'telemetry', 'Bucketed series; resolution=auto|raw|1m|1h uses stored rollups'],
  ['GET', '/sites/{site}/coverage', 'telemetry', 'Share of expected readings per site-local day'],
  ['GET', '/sites/{site}/rules', 'alerts', 'Alert rules with history and evaluation lag'],
  ['POST', '/sites/{site}/rules', 'alerts', 'Create an alert rule', { roles: 'admin, manager', status: 201 }],
  ['PUT', '/sites/{site}/rules/{id}', 'alerts', 'New rule version (reason required; closeActive to close active episodes)', { roles: 'admin, manager', ifMatch: true }],
  ['GET', '/sites/{site}/alerts', 'alerts', 'Advisory alert episodes'],
  ['POST', '/sites/{site}/alerts/{key}/ack', 'alerts', 'Acknowledge an alert (never clears the condition)'],
  ['POST', '/sites/{site}/alerts/{key}/review', 'alerts', 'Post-incident review of a resolved episode', { roles: 'admin, manager' }],
  ['GET', '/sites/{site}/report', 'reports', 'Compliance and backlog as of a time'],
  ['GET', '/sites/{site}/report.csv', 'reports', 'Report as CSV', { csv: true }],
  ['GET', '/sites/{site}/trend', 'reports', 'Per site-local day: created, approved, due, on-time compliance, backlog'],
  ['GET', '/sites/{site}/exports', 'reports', 'Recent exports (technicians and viewers see their own)'],
  ['POST', '/sites/{site}/exports', 'reports', 'Request an export (orders, trend or coverage)', { status: 202 }],
  ['GET', '/sites/{site}/exports/{id}', 'reports', 'Export status, filter digest and SHA-256'],
  ['GET', '/sites/{site}/exports/{id}/download', 'reports', 'Download the CSV (410 after 24 hours)', { csv: true }],
  ['GET', '/sites/{site}/audit', 'admin', 'Audit log', { roles: 'admin, manager' }],
  ['GET', '/sites/{site}/members', 'admin', 'Site members', { roles: 'admin' }],
  ['PUT', '/sites/{site}/members/{user}', 'admin', 'Add a member or change a role (reason required; the last admin stays)', { roles: 'admin' }],
  ['DELETE', '/sites/{site}/members/{user}', 'admin', 'Remove access; open assignments go back to the queue', { roles: 'admin' }],
  ['GET', '/sites/{site}/diagnostics', 'admin', 'Stream, rollup, planner, job, storage and backup health', { roles: 'admin' }],
  ['GET', '/sites/{site}/backups', 'admin', 'Backups', { roles: 'admin' }],
  ['POST', '/sites/{site}/backups', 'admin', 'Write a consistent backup and its manifest', { roles: 'admin', status: 201 }],
  ['POST', '/sites/{site}/backups/{id}/verify', 'admin', 'Check a backup: file hash, integrity, foreign keys, row counts and hashes', { roles: 'admin' }],
  ['POST', '/sites/{site}/rollups/reconcile', 'admin', 'Rebuild dirty rollup buckets now', { roles: 'admin' }],
  ['GET', '/sites/{site}/events', 'live', 'Journal events after a cursor'],
  ['GET', '/sites/{site}/snapshot', 'live', 'Consistent snapshot with its cursor (view=maintenance|telemetry|overview)'],
  ['GET', '/sites/{site}/stream', 'live', 'Server-sent events after a cursor; `reset` when the cursor is older than the journal', { sse: true }],
];

const problem = { $ref: '#/components/responses/Problem' };

export function buildSpec() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, p, tag, summary, o = {}] of OPERATIONS) {
    const params = [...p.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if (o.ifMatch) params.push({ name: 'If-Match', in: 'header', required: false, schema: { type: 'string' } } as any);
    if (o.idem) params.push({ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } } as any);
    const ok = String(o.status ?? 200);
    const content = o.csv ? { 'text/csv': { schema: { type: 'string' } } } : o.sse ? { 'text/event-stream': { schema: { type: 'string' } } } : { 'application/json': { schema: { type: 'object' } } };
    const op: Record<string, unknown> = {
      tags: [tag],
      summary,
      operationId: `${method.toLowerCase()}${p.replace(/\{(\w+)\}/g, 'By_$1').replace(/[^A-Za-z0-9_]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      parameters: params.length ? params : undefined,
      responses: { [ok]: { description: 'OK', content }, default: problem },
    };
    if (!o.public) op.security = [{ session: [] }];
    if (o.roles) op['x-roles'] = o.roles;
    if (method !== 'GET' && method !== 'DELETE' && p !== '/ingest') op.requestBody = { required: false, content: { 'application/json': { schema: { type: 'object' } } } };
    (paths[p] ??= {})[method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: { title: 'EnterpriseGrid API', version: '1.0.0', description: 'Multi-site asset, maintenance and simulated telemetry operations. Mutations need the header X-EG-CSRF: 1. Every path is also served under /api for 0.1 clients.', license: { name: 'Apache-2.0', identifier: 'Apache-2.0' } },
    servers: [{ url: '/api/v1' }],
    paths,
    components: {
      securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'eg_session' } },
      responses: {
        Problem: {
          description: 'RFC 9457 problem details (also carries error and message)',
          content: { 'application/problem+json': { schema: { type: 'object', properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' }, error: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' } } } } },
        },
      },
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const out = path.resolve(here, '..', '..', '..', 'docs', 'openapi.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(buildSpec(), null, 2) + '\n');
  console.log(`wrote ${out} (${OPERATIONS.length} operations)`);
}
