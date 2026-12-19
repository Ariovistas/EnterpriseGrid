// Client-side reconciliation of the site event stream (C11). Browser-safe.
//
// The server numbers every committed change at a site with one gap-free sequence. A client keeps
// the cursor of the last event it applied. An event at or below the cursor is a duplicate and is
// ignored; the next number is applied; anything further ahead means events were missed, so the
// client stops applying and takes a fresh snapshot (which comes with its own cursor). A "reset"
// from the server (the cursor fell out of the journal) has the same effect. Delivery is at least
// once at best, so nothing here assumes exactly-once.

export interface StreamEvent {
  seq: number;
  kind: string;
  resourceId?: string;
}

export type StreamStatus = 'live' | 'resync';

export interface StreamState {
  cursor: number;
  status: StreamStatus;
  applied: number;
  duplicates: number;
  gaps: number;
  resets: number;
}

export type Outcome = 'applied' | 'duplicate' | 'gap' | 'ignored';

export function initialStream(cursor: number): StreamState {
  return { cursor, status: 'live', applied: 0, duplicates: 0, gaps: 0, resets: 0 };
}

/** Feed one event. While resyncing, events are ignored until a snapshot arrives. */
export function onEvent(s: StreamState, e: StreamEvent): { state: StreamState; outcome: Outcome } {
  if (s.status === 'resync') return { state: s, outcome: 'ignored' };
  if (!Number.isInteger(e.seq) || e.seq <= s.cursor) return { state: { ...s, duplicates: s.duplicates + 1 }, outcome: 'duplicate' };
  if (e.seq !== s.cursor + 1) return { state: { ...s, status: 'resync', gaps: s.gaps + 1 }, outcome: 'gap' };
  return { state: { ...s, cursor: e.seq, applied: s.applied + 1 }, outcome: 'applied' };
}

/** The server said our cursor is too old: drop everything and take a snapshot. */
export function onReset(s: StreamState): StreamState {
  return { ...s, status: 'resync', resets: s.resets + 1 };
}

/** A fresh snapshot replaces local state and moves the cursor to the snapshot's high-water mark. */
export function onSnapshot(s: StreamState, cursor: number): StreamState {
  return { ...s, cursor, status: 'live' };
}

/** Reconnect delay with full jitter between 0.5 s and 30 s (plan: 0.5-30 s). */
export function backoffMs(attempt: number, rnd: () => number = Math.random): number {
  const cap = Math.min(30_000, 500 * 2 ** Math.max(0, attempt));
  return Math.round(500 + rnd() * (cap - 500));
}
