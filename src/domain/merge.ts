// Three-way merge of inspection drafts (C13). Browser-safe: the Angular app runs the same code.
//
// For every field we compare the base answers (what the device last fetched), the local answers
// (edited offline) and the remote answers (what the server holds now):
//   local == base            -> take remote (only the server changed it)
//   remote == base           -> take local (only this device changed it)
//   local == remote          -> take it (both made the same change)
//   otherwise                -> conflict: show all three values and let a person choose.
// "Missing" and null are different values, and decimals are compared by value at the field's scale
// ("12.0" equals "12.00"), so a reformatted number is never reported as a conflict.
// The newer timestamp never wins on its own.

import { canonicalJson, CompiledTemplate } from './schema.js';
import { cmpDec, parseDec } from './decimal.js';

export const ABSENT = Symbol('absent');
export type Slot = unknown | typeof ABSENT;

export interface MergeConflict {
  field: string;
  base: Slot;
  local: Slot;
  remote: Slot;
}

export type Origin = 'unchanged' | 'local' | 'remote' | 'both';

export interface MergeResult {
  merged: Record<string, unknown>;
  conflicts: MergeConflict[];
  origin: Record<string, Origin>;
}

/** Field scales for decimal-aware equality. Fields not listed compare by canonical JSON. */
export type Scales = Record<string, number>;

export function scalesOf(t: Pick<CompiledTemplate, 'fields'>): Scales {
  const out: Scales = {};
  for (const f of t.fields) if (f.type === 'number') out[f.id] = f.scale ?? 0;
  return out;
}

const read = (o: Record<string, unknown>, k: string): Slot => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : ABSENT);

export function sameValue(a: Slot, b: Slot, scale?: number): boolean {
  if (a === ABSENT || b === ABSENT) return a === b;
  if (scale !== undefined && a !== null && b !== null && (typeof a === 'string' || typeof a === 'number') && (typeof b === 'string' || typeof b === 'number')) {
    // compare at a generous scale so "1.5" and "1.50" match but "1.5" and "1.51" do not
    const da = parseDec(a, Math.max(scale, 18));
    const db = parseDec(b, Math.max(scale, 18));
    if (da && db) return cmpDec(da, db) === 0;
  }
  return canonicalJson(a) === canonicalJson(b);
}

export function mergeAnswers(base: Record<string, unknown>, local: Record<string, unknown>, remote: Record<string, unknown>, scales: Scales = {}): MergeResult {
  const keys = [...new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])].sort();
  const merged: Record<string, unknown> = {};
  const conflicts: MergeConflict[] = [];
  const origin: Record<string, Origin> = {};
  for (const k of keys) {
    const b = read(base, k);
    const l = read(local, k);
    const r = read(remote, k);
    const sc = scales[k];
    let pick: Slot;
    if (sameValue(l, b, sc) && sameValue(r, b, sc)) {
      pick = l;
      origin[k] = 'unchanged';
    } else if (sameValue(l, b, sc)) {
      pick = r;
      origin[k] = 'remote';
    } else if (sameValue(r, b, sc)) {
      pick = l;
      origin[k] = 'local';
    } else if (sameValue(l, r, sc)) {
      pick = l;
      origin[k] = 'both';
    } else {
      conflicts.push({ field: k, base: b, local: l, remote: r });
      continue;
    }
    if (pick !== ABSENT) merged[k] = pick;
  }
  return { merged, conflicts, origin };
}

export type Choice = 'local' | 'remote' | 'base';

/** Resolve every conflict with an explicit choice. Throws if any conflict is left without one. */
export function resolveConflicts(result: MergeResult, choices: Record<string, Choice>): Record<string, unknown> {
  const out = { ...result.merged };
  for (const c of result.conflicts) {
    const choice = choices[c.field];
    if (!choice) throw new Error(`choose a value for ${c.field}`);
    const v = c[choice];
    if (v === ABSENT) delete out[c.field];
    else out[c.field] = v;
  }
  return out;
}

/** JSON-safe view of a slot for APIs and the UI. */
export function showSlot(v: Slot): { present: boolean; value?: unknown } {
  return v === ABSENT ? { present: false } : { present: true, value: v };
}

// ---- Offline draft sync lifecycle (plan S04 / OFFLINE) ----

export type SyncState = 'LOCAL_DRAFT' | 'REAUTH_REQUIRED' | 'FETCH_CURRENT' | 'MERGE_REQUIRED' | 'READY' | 'SUBMIT_PENDING' | 'ACKNOWLEDGED' | 'CONFLICT' | 'REJECTED';
export type SyncInput =
  | 'reconnect'
  | 'session_ok'
  | 'session_lost'
  | 'fetched_clean'
  | 'fetched_conflicts'
  | 'template_changed'
  | 'choices_made'
  | 'upload'
  | 'upload_ok'
  | 'upload_stale'
  | 'upload_forbidden'
  | 'edit';

const SYNC: Record<SyncState, Partial<Record<SyncInput, SyncState>>> = {
  LOCAL_DRAFT: { reconnect: 'REAUTH_REQUIRED', edit: 'LOCAL_DRAFT' },
  REAUTH_REQUIRED: { session_ok: 'FETCH_CURRENT', session_lost: 'REAUTH_REQUIRED' },
  FETCH_CURRENT: { fetched_clean: 'READY', fetched_conflicts: 'MERGE_REQUIRED', template_changed: 'REJECTED', upload_forbidden: 'REJECTED' },
  MERGE_REQUIRED: { choices_made: 'READY', edit: 'MERGE_REQUIRED' },
  READY: { upload: 'SUBMIT_PENDING', edit: 'LOCAL_DRAFT' },
  // a lost response is retried with the same idempotency key, so SUBMIT_PENDING can loop on itself
  SUBMIT_PENDING: { upload: 'SUBMIT_PENDING', upload_ok: 'ACKNOWLEDGED', upload_stale: 'CONFLICT', upload_forbidden: 'REJECTED' },
  ACKNOWLEDGED: { edit: 'LOCAL_DRAFT' },
  CONFLICT: { reconnect: 'REAUTH_REQUIRED', session_ok: 'FETCH_CURRENT' },
  REJECTED: {},
};

export function nextSyncState(s: SyncState, input: SyncInput): SyncState | null {
  return SYNC[s][input] ?? null;
}
