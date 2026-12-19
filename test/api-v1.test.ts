import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, AppOptions, listRoutes } from '../src/server/app.js';
import { buildSpec, OPERATIONS } from '../src/tools/openapi.js';
import { fresh } from './helpers.js';

async function serve(opts: AppOptions = {}) {
  const f = fresh();
  const app = createApp(f.svc, { webRoot: '/nonexistent', ...opts });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (user: string) => {
    const r = await fetch(`${base}/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-EG-CSRF': '1' }, body: JSON.stringify({ user }) });
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie')!.split(';')[0];
    return { cookie, H: { cookie, 'content-type': 'application/json', 'X-EG-CSRF': '1' } };
  };
  return { ...f, base, login, close: () => new Promise((r) => server.close(r)) };
}

test('API v1: errors are problem+json with a stable type, and /api is an alias of /api/v1', async () => {
  const t = await serve();
  try {
    const r = await fetch(`${t.base}/me`);
    assert.equal(r.status, 401);
    assert.match(r.headers.get('content-type')!, /^application\/problem\+json/);
    const body = await r.json();
    assert.equal(body.type, 'urn:enterprisegrid:problem:unauthenticated');
    assert.equal(body.status, 401);
    assert.equal(body.requestId, r.headers.get('x-request-id'));
    assert.equal((await fetch(`${t.base}/nowhere`)).status, 404);
    const { cookie } = await t.login('ravi');
    const a = await (await fetch(`${t.base}/me`, { headers: { cookie } })).json();
    const b = await (await fetch(t.base.replace('/api/v1', '/api') + '/me', { headers: { cookie } })).json();
    assert.deepEqual(a, b);
    const bad = await fetch(`${t.base}/sites/RVB/orders`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'X-EG-CSRF': '1' }, body: '{oops' });
    assert.equal((await bad.json()).error, 'bad_json');
  } finally {
    await t.close();
  }
});

test('API v1: mutations need the CSRF header; ingest does not', async () => {
  const t = await serve();
  try {
    const { cookie } = await t.login('ravi');
    const r = await fetch(`${t.base}/sites/RVB/planner/run`, { method: 'POST', headers: { cookie } });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'csrf');
    const ing = await fetch(`${t.base}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"samples":[]}' });
    assert.notEqual(ing.status, 403);
  } finally {
    await t.close();
  }
});

test('API v1: sign-in is rate limited with Retry-After', async () => {
  const t = await serve({ rateLimitPerMin: { session: 3 } });
  try {
    for (let i = 0; i < 3; i++) await t.login('ravi');
    const r = await fetch(`${t.base}/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-EG-CSRF': '1' }, body: '{"user":"ravi"}' });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    t.clock.t += 60_000;
    await t.login('ravi');
  } finally {
    await t.close();
  }
});

test('API v1: sessions slide and then expire after the idle limit', async () => {
  const t = await serve({ sessionTtlMin: 10 });
  try {
    const { cookie } = await t.login('ravi');
    t.clock.t += 9 * 60_000;
    assert.equal((await fetch(`${t.base}/me`, { headers: { cookie } })).status, 200);
    t.clock.t += 9 * 60_000;
    assert.equal((await fetch(`${t.base}/me`, { headers: { cookie } })).status, 200, 'the last request moved the expiry');
    t.clock.t += 11 * 60_000;
    const r = await fetch(`${t.base}/me`, { headers: { cookie } });
    assert.equal(r.status, 401);
    assert.match((await r.json()).message, /expired/);
  } finally {
    await t.close();
  }
});

test('API v1: a switched-off module answers 503 and the feature list says so', async () => {
  const t = await serve({ disabled: ['reports'] });
  try {
    const feats = await (await fetch(`${t.base}/features`)).json();
    assert.deepEqual(feats.modules.find((m: any) => m.id === 'reports'), { id: 'reports', enabled: false });
    const { cookie } = await t.login('ravi');
    const r = await fetch(`${t.base}/sites/RVB/trend`, { headers: { cookie } });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).module, 'reports');
    assert.equal((await fetch(`${t.base}/sites/RVB/orders`, { headers: { cookie } })).status, 200, 'other modules keep working');
  } finally {
    await t.close();
  }
});

test('API v1: signed keyset paging walks every order once; a tampered cursor is refused', async () => {
  const t = await serve();
  try {
    for (let i = 0; i < 7; i++) t.svc.createOrder({ userId: 'ravi', requestId: 't' }, 'RVB', { assetId: t.s.assets.p101, templateId: t.s.templateId, title: `Page ${i}`, dueAt: new Date(Date.UTC(2026, 11, 15 + (i % 3))).toISOString() });
    const { cookie } = await t.login('ravi');
    const all = (await (await fetch(`${t.base}/sites/RVB/orders`, { headers: { cookie } })).json()).map((o: any) => o.id).sort();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = `limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page: any = await (await fetch(`${t.base}/sites/RVB/orders?${q}`, { headers: { cookie } })).json();
      seen.push(...page.items.map((o: any) => o.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    assert.deepEqual([...seen].sort(), all);
    assert.equal(new Set(seen).size, seen.length);
    const first: any = await (await fetch(`${t.base}/sites/RVB/orders?limit=1`, { headers: { cookie } })).json();
    const forged = first.nextCursor.replace(/^./, (c: string) => (c === 'A' ? 'B' : 'A'));
    const r = await fetch(`${t.base}/sites/RVB/orders?limit=1&cursor=${encodeURIComponent(forged)}`, { headers: { cookie } });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'bad_cursor');
  } finally {
    await t.close();
  }
});

test('API v1: export over HTTP returns 202, a Location, and a CSV with a Digest header', async () => {
  const t = await serve();
  try {
    const { cookie, H } = await t.login('ravi');
    const r = await fetch(`${t.base}/sites/RVB/exports`, { method: 'POST', headers: H, body: '{"kind":"trend"}' });
    assert.equal(r.status, 202);
    const loc = r.headers.get('location')!;
    const meta = await r.json();
    assert.equal(meta.status, 'READY');
    const dl = await fetch(`${t.base}/sites/RVB/exports/${meta.id}/download`, { headers: { cookie } });
    assert.match(dl.headers.get('content-type')!, /text\/csv/);
    assert.equal(dl.headers.get('digest'), `sha-256=${Buffer.from(meta.sha256, 'hex').toString('base64')}`);
    assert.match(loc, new RegExp(`/api/v1/sites/RVB/exports/${meta.id}$`));
  } finally {
    await t.close();
  }
});

test('API v1: drafts over HTTP honour If-Match and return the current copy on 412', async () => {
  const t = await serve();
  try {
    const o = t.svc.createOrder({ userId: 'ravi', requestId: 't' }, 'RVB', { assetId: t.s.assets.p101, templateId: t.s.templateId, title: 'Draft', dueAt: '2026-12-15T00:00:00Z' });
    t.svc.orderAction({ userId: 'ravi', requestId: 't' }, 'RVB', o.id, 'assign', o.version, { technician: 'meera', start: '2026-12-14T04:00:00Z', end: '2026-12-14T05:00:00Z' });
    const { H } = await t.login('meera');
    const hash = t.svc.getTemplate({ userId: 'meera', requestId: 't' }, 'RVB', o.templateId).hash;
    const put = (v: string, answers: object) => fetch(`${t.base}/sites/RVB/orders/${o.id}/draft`, { method: 'PUT', headers: { ...H, 'If-Match': v }, body: JSON.stringify({ answers, templateHash: hash }) });
    assert.equal((await put('0', { notes: 'a' })).status, 200);
    const stale = await put('0', { notes: 'b' });
    assert.equal(stale.status, 412);
    assert.deepEqual((await stale.json()).current.answers, { notes: 'a' });
    assert.equal((await put('W/"1"', { notes: 'b' })).status, 200);
  } finally {
    await t.close();
  }
});

test('OpenAPI: the route table matches the Express router exactly', () => {
  const { svc } = fresh();
  const app = createApp(svc, { webRoot: '/nonexistent' });
  const fromRouter = listRoutes(app).map((r) => r.replace(/:(\w+)/g, '{$1}')).sort();
  const fromTable = OPERATIONS.map(([m, p]) => `${m} ${p}`).sort();
  assert.deepEqual(fromRouter, fromTable);
});

test('OpenAPI: docs/openapi.json is current and well formed', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const committed = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'openapi.json'), 'utf8'));
  const spec = buildSpec();
  assert.deepEqual(committed, JSON.parse(JSON.stringify(spec)), 'run npm run openapi');
  assert.equal(spec.openapi.startsWith('3.'), true);
  const ids = Object.values(spec.paths).flatMap((p: any) => Object.values(p).map((op: any) => op.operationId));
  assert.equal(new Set(ids).size, ids.length, 'operation ids are unique');
});
