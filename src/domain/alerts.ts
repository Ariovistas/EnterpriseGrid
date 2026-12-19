// Advisory threshold alerts with dwell, hysteresis and gap handling (C12).
// Advisory only: nothing here controls equipment. Acknowledgment is a review marker kept apart
// from the condition; an alert resolves only when a valid reading clears the condition.

import { cmpDec, parseDec } from './decimal.js';
import { VALUE_SCALE } from './telemetry.js';

export interface AlertRule {
  id: string;
  version: number;
  direction: 'high' | 'low';
  activation: string; // breach at/after this level
  clear: string; // clears at/beyond this level (high: clear < activation)
  dwellSec: number;
  maxGapSec: number;
}

export type Phase = 'NORMAL' | 'PENDING' | 'ACTIVE';

export interface AlertState {
  phase: Phase;
  pendingStartMs: number | null;
  pendingSampleId: string | null;
  lastMs: number | null;
  condition: 'TRUE' | 'UNKNOWN' | null; // only while ACTIVE
  episodeKey: string | null;
  lateCount: number;
}

export type AlertEvent =
  | { kind: 'activated'; episodeKey: string; atMs: number; firstBreachMs: number; value: string }
  | { kind: 'condition_unknown'; episodeKey: string; atMs: number; gapSec: number }
  | { kind: 'condition_true'; episodeKey: string; atMs: number }
  | { kind: 'resolved'; episodeKey: string; atMs: number; value: string }
  | { kind: 'pending_reset'; atMs: number; reason: 'cleared' | 'gap' }
  | { kind: 'late_sample'; atMs: number };

export function validateRule(r: AlertRule): string[] {
  const errs: string[] = [];
  const a = parseDec(r.activation, VALUE_SCALE);
  const c = parseDec(r.clear, VALUE_SCALE);
  if (!a || !c) errs.push('activation and clear must be decimals');
  else if (r.direction === 'high' && cmpDec(c, a) >= 0) errs.push('for a high alarm, clear must be below activation');
  else if (r.direction === 'low' && cmpDec(c, a) <= 0) errs.push('for a low alarm, clear must be above activation');
  if (!['high', 'low'].includes(r.direction)) errs.push('direction must be high or low');
  if (!Number.isInteger(r.dwellSec) || r.dwellSec < 0) errs.push('dwellSec must be a whole number >= 0');
  if (!Number.isInteger(r.maxGapSec) || r.maxGapSec <= 0) errs.push('maxGapSec must be a whole number > 0');
  return errs;
}

export function initialState(): AlertState {
  return { phase: 'NORMAL', pendingStartMs: null, pendingSampleId: null, lastMs: null, condition: null, episodeKey: null, lateCount: 0 };
}

export interface Reading {
  eventMs: number;
  sampleId: string;
  value: string;
}

/** Feed one valid reading (in event-time order) into the rule. Returns the new state and events. */
export function step(rule: AlertRule, prev: AlertState, r: Reading): { state: AlertState; events: AlertEvent[] } {
  const s: AlertState = { ...prev };
  const events: AlertEvent[] = [];
  if (s.lastMs !== null && r.eventMs <= s.lastMs) {
    s.lateCount++;
    events.push({ kind: 'late_sample', atMs: r.eventMs });
    return { state: s, events }; // late evidence never rewrites the live episode
  }
  const v = parseDec(r.value, VALUE_SCALE)!;
  const act = parseDec(rule.activation, VALUE_SCALE)!;
  const clr = parseDec(rule.clear, VALUE_SCALE)!;
  const breached = rule.direction === 'high' ? cmpDec(v, act) >= 0 : cmpDec(v, act) <= 0;
  const cleared = rule.direction === 'high' ? cmpDec(v, clr) <= 0 : cmpDec(v, clr) >= 0;
  const gapped = s.lastMs !== null && r.eventMs - s.lastMs > rule.maxGapSec * 1000;
  const gapSec = s.lastMs === null ? 0 : Math.round((r.eventMs - s.lastMs) / 1000);
  s.lastMs = r.eventMs;

  if (gapped) {
    if (s.phase === 'PENDING') {
      s.phase = 'NORMAL';
      s.pendingStartMs = null;
      s.pendingSampleId = null;
      events.push({ kind: 'pending_reset', atMs: r.eventMs, reason: 'gap' });
    } else if (s.phase === 'ACTIVE' && s.condition !== 'UNKNOWN') {
      s.condition = 'UNKNOWN';
      events.push({ kind: 'condition_unknown', episodeKey: s.episodeKey!, atMs: r.eventMs, gapSec });
    }
  }

  switch (s.phase) {
    case 'NORMAL':
      if (breached) {
        s.phase = 'PENDING';
        s.pendingStartMs = r.eventMs;
        s.pendingSampleId = r.sampleId;
      }
      break;
    case 'PENDING':
      if (!breached) {
        s.phase = 'NORMAL';
        s.pendingStartMs = null;
        s.pendingSampleId = null;
        events.push({ kind: 'pending_reset', atMs: r.eventMs, reason: 'cleared' });
      }
      break;
    case 'ACTIVE':
      if (cleared) {
        events.push({ kind: 'resolved', episodeKey: s.episodeKey!, atMs: r.eventMs, value: r.value });
        s.phase = 'NORMAL';
        s.condition = null;
        s.episodeKey = null;
      } else if (s.condition === 'UNKNOWN') {
        s.condition = 'TRUE';
        events.push({ kind: 'condition_true', episodeKey: s.episodeKey!, atMs: r.eventMs });
      }
      break;
  }
  if (s.phase === 'PENDING' && r.eventMs - s.pendingStartMs! >= rule.dwellSec * 1000) {
    s.phase = 'ACTIVE';
    s.condition = 'TRUE';
    s.episodeKey = `${rule.id}@v${rule.version}:${s.pendingSampleId}`;
    events.push({ kind: 'activated', episodeKey: s.episodeKey, atMs: r.eventMs, firstBreachMs: s.pendingStartMs!, value: r.value });
    s.pendingStartMs = null;
    s.pendingSampleId = null;
  }
  return { state: s, events };
}

export function replay(rule: AlertRule, readings: Reading[], from: AlertState = initialState()) {
  let state = from;
  const events: AlertEvent[] = [];
  for (const r of readings) {
    const out = step(rule, state, r);
    state = out.state;
    events.push(...out.events);
  }
  return { state, events };
}
