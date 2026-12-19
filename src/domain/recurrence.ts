// Preventive maintenance occurrence planner (C07).
// The nth occurrence is computed from the anchor, never from the previous (possibly clamped) one,
// so Jan 31 -> Feb 28/29 -> Mar 31. The occurrence key is the intended local date and time
// plus the plan version, not the adjusted UTC instant, so re-running the planner is idempotent.

import { addMonthsClamped, dateToDays, daysToDate, localToUtc, Resolution } from './time.js';

export type RecurrenceUnit = 'day' | 'week' | 'month';

export interface Recurrence {
  anchorDate: string; // YYYY-MM-DD, local to zone
  time: string; // HH:MM local
  zone: string; // IANA zone
  unit: RecurrenceUnit;
  interval: number; // positive integer
}

export interface Occurrence {
  n: number;
  localKey: string; // e.g. 2027-03-28T02:30
  dueMs: number; // UTC instant
  resolution: Resolution;
}

export function validateRecurrence(r: Recurrence): string[] {
  const errs: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.anchorDate) || daysToDate(dateToDays(r.anchorDate)) !== r.anchorDate) errs.push('anchorDate must be a real YYYY-MM-DD date');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)) errs.push('time must be HH:MM (24-hour)');
  if (!['day', 'week', 'month'].includes(r.unit)) errs.push('unit must be day, week or month');
  if (!Number.isInteger(r.interval) || r.interval < 1 || r.interval > 366) errs.push('interval must be a whole number from 1 to 366');
  return errs;
}

export function nthLocalDate(r: Recurrence, n: number): string {
  if (r.unit === 'month') return addMonthsClamped(r.anchorDate, n * r.interval);
  const step = r.unit === 'week' ? 7 * r.interval : r.interval;
  return daysToDate(dateToDays(r.anchorDate) + n * step);
}

/** Occurrences whose UTC due instant falls in [fromMs, toMs). Capped by `limit`. */
export function occurrencesBetween(r: Recurrence, fromMs: number, toMs: number, limit = 10_000): { items: Occurrence[]; truncated: boolean } {
  const items: Occurrence[] = [];
  // Start a little before the window: local dates can differ from UTC dates by up to a day.
  const fromDays = Math.floor(fromMs / 86_400_000) - 2;
  const anchorDays = dateToDays(r.anchorDate);
  let n = 0;
  if (fromDays > anchorDays) {
    const approx = r.unit === 'month' ? Math.floor((fromDays - anchorDays) / 31 / r.interval) : Math.floor((fromDays - anchorDays) / ((r.unit === 'week' ? 7 : 1) * r.interval));
    n = Math.max(0, approx - 1);
  }
  const lastDays = Math.floor(toMs / 86_400_000) + 2;
  for (; ; n++) {
    const date = nthLocalDate(r, n);
    if (dateToDays(date) > lastDays) break;
    const { ms, resolution } = localToUtc(date, r.time, r.zone);
    if (ms >= fromMs && ms < toMs) {
      if (items.length >= limit) return { items, truncated: true };
      items.push({ n, localKey: `${date}T${r.time}`, dueMs: ms, resolution });
    }
  }
  return { items, truncated: false };
}
