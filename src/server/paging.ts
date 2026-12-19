// Signed keyset cursors for long lists (orders). A cursor carries the last (due time, id) seen and
// the site it belongs to, signed with a server key, so a client cannot forge one to skip ahead or
// reuse it on another site, and pages stay stable while new rows arrive.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError, Ctx, Service } from './service.js';

const KEY = process.env.EG_CURSOR_KEY ? Buffer.from(process.env.EG_CURSOR_KEY) : randomBytes(32);

const sign = (payload: string) => createHmac('sha256', KEY).update(payload).digest('base64url').slice(0, 22);

export function encodeCursor(site: string, dueAt: number, id: string): string {
  const payload = Buffer.from(JSON.stringify([site, dueAt, id])).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function decodeCursor(cursor: string, site: string): { dueAt: number; id: string } {
  const [payload, mac] = cursor.split('.');
  const good = payload && mac && mac.length === 22 && timingSafeEqual(Buffer.from(mac), Buffer.from(sign(payload)));
  if (!good) throw new ApiError(400, 'bad_cursor', 'cursor is not valid; start again without one');
  const [s, dueAt, id] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (s !== site) throw new ApiError(400, 'bad_cursor', 'cursor belongs to another site');
  return { dueAt, id };
}

export function listOrdersPage(svc: Service, ctx: Ctx, siteId: string, q: { limit?: number; cursor?: string; status?: string }) {
  const { site, role } = svc.role(ctx, siteId);
  const limit = Math.min(Math.max(1, q.limit ?? 50), 200);
  const after = q.cursor ? decodeCursor(q.cursor, site.id) : null;
  const args: unknown[] = [site.id];
  let where = 'o.site_id = ?';
  if (q.status) {
    where += ' AND o.status = ?';
    args.push(q.status);
  }
  if (after) {
    where += ' AND (o.due_at > ? OR (o.due_at = ? AND o.id > ?))';
    args.push(after.dueAt, after.dueAt, after.id);
  }
  const rows = svc.all(`SELECT o.*, a.code AS asset_code, a.name AS asset_name FROM work_order o JOIN asset a ON a.id = o.asset_id WHERE ${where} ORDER BY o.due_at, o.id LIMIT ?`, ...args, limit + 1);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((o) => ({ ...svc.orderSummary(o), assetCode: o.asset_code, assetName: o.asset_name, mine: role === 'technician' && o.assignee === ctx.userId })),
    nextCursor: more && last ? encodeCursor(site.id, last.due_at, last.id) : null,
  };
}
