import assert from 'node:assert/strict';
import { openDb } from '../src/server/db.js';
import { ApiError, Service } from '../src/server/service.js';
import { seed } from '../src/server/seed.js';

export const as = (userId: string) => ({ userId, requestId: 'test' });
export const START = Date.parse('2026-12-14T03:30:00Z'); // Monday 09:00 in Asia/Kolkata

export function fresh(opts: ConstructorParameters<typeof Service>[2] = {}) {
  const clock = { t: START, now() { return this.t; } };
  const svc = new Service(openDb(), clock, opts);
  const s = seed(svc);
  return { svc, s, clock };
}
export const fails = (fn: () => unknown, status: number, code: string) =>
  assert.throws(fn, (e: unknown) => {
    if (!(e instanceof ApiError)) return false;
    if (e.status !== status || e.code !== code) assert.fail(`expected ${status} ${code}, got ${e.status} ${e.code}: ${e.message}`);
    return true;
  });
export const GOOD = { vibration: '3.20', bearing_temp: '48.0', seal_leak: false, guard_ok: true };
export const act = (svc: Service, user: string, id: string, action: any, body: Record<string, unknown> = {}) => {
  const v = svc.getOrder(as(user), 'RVB', id).version;
  return svc.orderAction(as(user), 'RVB', id, action, v, body).body as any;
};
/** A fresh order at Riverbend assigned to Meera, 10:00-11:00 local on the start day. */
export function assignedOrder(svc: Service, s: { assets: Record<string, string>; templateId: string }, tech = 'meera', hour = 4) {
  const o = svc.createOrder(as('ravi'), 'RVB', { assetId: s.assets.p101, templateId: s.templateId, title: 'Test order', dueAt: '2026-12-14T12:00:00Z' });
  const start = new Date(Date.parse('2026-12-14T00:00:00Z') + hour * 3600_000).toISOString();
  const end = new Date(Date.parse(start) + 3600_000).toISOString();
  return svc.orderAction(as('ravi'), 'RVB', o.id, 'assign', o.version, { technician: tech, start, end }).body as any;
}
