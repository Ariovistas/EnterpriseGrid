// Assignment conflicts on half-open intervals [start, end) (C08).
// Adjacent slots (one ends at 10:00, the next starts at 10:00) do not conflict.

export interface Interval {
  start: number;
  end: number;
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Existing intervals that overlap the candidate, using a sorted scan with early exit. */
export function conflicts<T extends Interval>(candidate: Interval, existing: T[]): T[] {
  if (!(candidate.end > candidate.start)) throw new RangeError('end must be after start');
  const sorted = [...existing].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: T[] = [];
  for (const e of sorted) {
    if (e.start >= candidate.end) break;
    if (e.end > candidate.start) out.push(e);
  }
  return out;
}

export function mergeIntervals(list: Interval[]): Interval[] {
  const s = [...list].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of s) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

/** Free windows inside shifts after removing busy time, keeping only gaps that fit `durationMs`. */
export function freeSlots(shifts: Interval[], busy: Interval[], durationMs: number): Interval[] {
  const merged = mergeIntervals(busy);
  const out: Interval[] = [];
  for (const shift of mergeIntervals(shifts)) {
    let cursor = shift.start;
    for (const b of merged) {
      if (b.end <= cursor || b.start >= shift.end) continue;
      if (b.start > cursor) out.push({ start: cursor, end: Math.min(b.start, shift.end) });
      cursor = Math.max(cursor, b.end);
      if (cursor >= shift.end) break;
    }
    if (cursor < shift.end) out.push({ start: cursor, end: shift.end });
  }
  return out.filter((i) => i.end - i.start >= durationMs);
}
