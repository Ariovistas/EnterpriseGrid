// The built UI is served with a strict CSP and a history fallback; the showcase seed leaves live work for the demo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/server/db.js';
import { Service } from '../src/server/service.js';
import { seed, seedShowcase } from '../src/server/seed.js';
import { createApp } from '../src/server/app.js';
import { as } from './helpers.js';

async function serveWith(webRoot: string) {
  const svc = new Service(openDb());
  seed(svc);
  const server = createApp(svc, { webRoot }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

test('SPA: index, deep links and assets are served with CSP; API 404s stay JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-web-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>EnterpriseGrid</title><eg-root></eg-root>');
  fs.writeFileSync(path.join(dir, 'main-TEST.js'), 'console.log(1)');
  const t = await serveWith(dir);
  try {
    for (const p of ['/', '/planner', '/maintenance/orders/wo_x']) {
      const r = await fetch(t.base + p);
      assert.equal(r.status, 200, p);
      assert.match(await r.text(), /<eg-root>/);
      const csp = r.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    }
    const js = await fetch(t.base + '/main-TEST.js');
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    const api = await fetch(t.base + '/api/v1/nowhere');
    assert.equal(api.status, 404);
    assert.match(api.headers.get('content-type') ?? '', /problem\+json/);
    const classic = await fetch(t.base + '/classic/');
    assert.equal(classic.status, 200);
  } finally {
    await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SPA: without a UI build, / goes to the classic UI', async () => {
  const t = await serveWith(path.join(os.tmpdir(), 'eg-no-such-build'));
  try {
    const r = await fetch(t.base + '/', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/classic/');
  } finally {
    await t.close();
  }
});

test('showcase seed: history, one inspection in progress and one assigned job for today', () => {
  const svc = new Service(openDb());
  const s = seed(svc);
  seedShowcase(svc, s, { hours: 2, days: 5 });
  const list = svc.listOrders(as('ravi'), 'RVB', {}) as any[];
  const live = list.filter((o) => o.status === 'IN_PROGRESS');
  assert.equal(live.length, 1);
  assert.equal(live[0].assignee, 'meera');
  assert.ok(list.some((o) => o.status === 'ASSIGNED' && o.assignee === 'tomas'));
  assert.ok(list.filter((o) => o.status === 'APPROVED').length >= 5);
  assert.ok(list.some((o) => o.planId), 'the planner made recurring work');
  // Meera can open the live inspection.
  assert.equal(svc.getOrder(as('meera'), 'RVB', live[0].id).status, 'IN_PROGRESS');
});

test('openDb creates the parent folder for a file database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-db-'));
  const file = path.join(dir, 'nested', 'deeper', 'grid.db');
  const db = openDb(file);
  assert.ok(fs.existsSync(file));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
