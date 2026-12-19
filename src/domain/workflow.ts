// Work-order lifecycle (C06). Pure transition table; the server checks role, version and evidence.

export type WorkStatus = 'OPEN' | 'ASSIGNED' | 'IN_PROGRESS' | 'SUBMITTED' | 'APPROVED' | 'CANCELED';
export type WorkAction = 'assign' | 'unassign' | 'start' | 'submit' | 'approve' | 'reopen' | 'cancel';
export type Role = 'admin' | 'manager' | 'technician' | 'viewer';

export const STATUSES: WorkStatus[] = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED', 'APPROVED', 'CANCELED'];
export const ACTIONS: WorkAction[] = ['assign', 'unassign', 'start', 'submit', 'approve', 'reopen', 'cancel'];

interface Rule {
  from: WorkStatus[];
  to: WorkStatus;
  who: 'manager' | 'assignee';
  reason: boolean; // a written reason is required
}

export const TRANSITIONS: Record<WorkAction, Rule> = {
  assign: { from: ['OPEN', 'ASSIGNED'], to: 'ASSIGNED', who: 'manager', reason: false },
  unassign: { from: ['ASSIGNED'], to: 'OPEN', who: 'manager', reason: true },
  start: { from: ['ASSIGNED'], to: 'IN_PROGRESS', who: 'assignee', reason: false },
  submit: { from: ['IN_PROGRESS'], to: 'SUBMITTED', who: 'assignee', reason: false },
  approve: { from: ['SUBMITTED'], to: 'APPROVED', who: 'manager', reason: false },
  reopen: { from: ['SUBMITTED', 'APPROVED'], to: 'IN_PROGRESS', who: 'manager', reason: true },
  cancel: { from: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'SUBMITTED'], to: 'CANCELED', who: 'manager', reason: true },
};

export const CLOSED: WorkStatus[] = ['APPROVED', 'CANCELED'];

export type Check = { ok: true; to: WorkStatus } | { ok: false; code: 'invalid_transition' | 'forbidden' | 'reason_required'; message: string };

export function checkTransition(status: WorkStatus, action: WorkAction, ctx: { role: Role; isAssignee: boolean; reason?: string }): Check {
  const rule = TRANSITIONS[action];
  if (!rule) return { ok: false, code: 'invalid_transition', message: `unknown action ${action}` };
  if (!rule.from.includes(status)) return { ok: false, code: 'invalid_transition', message: `cannot ${action} a work order that is ${status}` };
  const allowed = rule.who === 'manager' ? ctx.role === 'manager' || ctx.role === 'admin' : ctx.isAssignee && ctx.role === 'technician';
  if (!allowed) return { ok: false, code: 'forbidden', message: rule.who === 'manager' ? `only a site manager can ${action}` : `only the assigned technician can ${action}` };
  if (rule.reason && !(ctx.reason && ctx.reason.trim().length >= 3)) return { ok: false, code: 'reason_required', message: `${action} needs a reason` };
  return { ok: true, to: rule.to };
}
