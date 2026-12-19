import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/server/db.js';
import { Service } from '../src/server/service.js';
import { seed } from '../src/server/seed.js';
import { createApp } from '../src/server/app.js';

test('HTTP API: sessions, CSRF, If-Match, idempotent replay, compile, CSV and ingest', async () => {
  const svc = new Service(openDb());
  const s = seed(svc);
  const app = createApp(svc, {});
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/api/me`)).status, 401);
    assert.equal((await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"user":"ravi"}' })).status, 403);
    const login = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-EG-CSRF': '1' }, body: '{"user":"ravi"}' });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.match(login.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
    const H = { cookie, 'content-type': 'application/json', 'X-EG-CSRF': '1' };
    const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
    assert.deepEqual(me.sites.map((x: any) => x.code), ['RVB']);
    assert.equal((await fetch(`${base}/api/sites/NGD/orders`, { headers: { cookie } })).status, 404);

    const created = await fetch(`${base}/api/sites/RVB/orders`, { method: 'POST', headers: H, body: JSON.stringify({ assetId: s.assets.p101, templateId: s.templateId, title: 'API order', dueAt: '2026-12-20T00:00:00Z' }) });
    assert.equal(created.status, 201);
    const order = await created.json();
    const assign = JSON.stringify({ technician: 'tomas', start: '2030-01-01T04:00:00Z', end: '2030-01-01T05:00:00Z' });
    assert.equal((await fetch(`${base}/api/sites/RVB/orders/${order.id}/assign`, { method: 'POST', headers: H, body: assign })).status, 428);
    const r1 = await fetch(`${base}/api/sites/RVB/orders/${order.id}/assign`, { method: 'POST', headers: { ...H, 'If-Match': '1', 'Idempotency-Key': 'api-test-0001' }, body: assign });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${base}/api/sites/RVB/orders/${order.id}/assign`, { method: 'POST', headers: { ...H, 'If-Match': '1', 'Idempotency-Key': 'api-test-0001' }, body: assign });
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(await r2.json(), await r1.json());
    assert.equal((await fetch(`${base}/api/sites/RVB/orders/${order.id}/assign`, { method: 'POST', headers: { ...H, 'If-Match': '1' }, body: assign })).status, 412);

    const comp = await (await fetch(`${base}/api/templates/compile`, { method: 'POST', headers: H, body: JSON.stringify({ source: { version: 1, title: 'x', fields: [{ id: 'a', type: 'text', label: 'A', zz: 1 }] } }) })).json();
    assert.equal(comp.ok, false);
    assert.equal(comp.diagnostics[0].code, 'unknown_property');

    const csv = await fetch(`${base}/api/sites/RVB/report.csv`, { headers: { cookie } });
    assert.match(csv.headers.get('content-type')!, /^text\/csv/);
    assert.match(await csv.text(), /^site,as_of,order_id/);

    const lib = await fetch(`${base}/lib/schema.js`);
    assert.match(lib.headers.get('content-type')!, /javascript/);
    assert.match(lib.headers.get('content-security-policy')!, /default-src 'self'/);

    assert.equal((await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"samples":[]}' })).status, 401);
    const ing = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.sourceTokens['sim-rvb-01']}` }, body: JSON.stringify({ samples: [{ sampleId: 'api-1', sourceSeq: 1, channelId: 'p101-vib', eventAt: new Date().toISOString(), value: '3.100', unit: 'mm/s' }] }) });
    assert.equal((await ing.json()).accepted, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
