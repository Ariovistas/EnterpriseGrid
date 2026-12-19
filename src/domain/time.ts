// Wall-clock <-> UTC conversion for IANA zones using the platform's Intl data (no extra library).
// Rules from the plan: a local time that does not exist (spring-forward gap) moves to the first
// valid instant at or after it; a local time that happens twice (fall-back fold) takes the earlier one.

export interface LocalDateTime {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(zone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(zone, f);
  }
  return f;
}

export function isValidZone(zone: string): boolean {
  try {
    fmt(zone);
    return true;
  } catch {
    return false;
  }
}

/** Local wall-clock parts of a UTC instant in a zone. */
export function partsAt(ms: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const x of fmt(zone).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute, s: p.second };
}

/** UTC offset of a zone at an instant, in minutes (Berlin in winter = 60). */
export function offsetMinutes(ms: number, zone: string): number {
  const p = partsAt(ms, zone);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

export function toLocal(ms: number, zone: string): LocalDateTime {
  const p = partsAt(ms, zone);
  return { date: `${p.y}-${pad(p.mo)}-${pad(p.d)}`, time: `${pad(p.h)}:${pad(p.mi)}` };
}

export function formatLocal(ms: number, zone: string): string {
  const l = toLocal(ms, zone);
  const off = offsetMinutes(ms, zone);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${l.date} ${l.time} (UTC${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)})`;
}

export function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function wallMs(date: string, time: string): number {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  return Date.UTC(y, mo - 1, d, h, mi);
}

export type Resolution = 'exact' | 'gap_shifted' | 'fold_earlier';

/** Map a local date + time in a zone to a UTC instant (ms). */
export function localToUtc(date: string, time: string, zone: string): { ms: number; resolution: Resolution } {
  const wall = wallMs(date, time);
  // Every real zone offset is within +/-14h, and no zone changes offset twice within ~28h,
  // so the offsets just before and after the wall time cover all candidates.
  const offs = new Set([offsetMinutes(wall - 14 * 3600_000, zone), offsetMinutes(wall + 14 * 3600_000, zone), offsetMinutes(wall, zone)]);
  const hits: number[] = [];
  for (const o of offs) {
    const ms = wall - o * 60_000;
    const l = toLocal(ms, zone);
    if (wallMs(l.date, l.time) === wall) hits.push(ms);
  }
  if (hits.length) {
    hits.sort((a, b) => a - b);
    return { ms: hits[0], resolution: hits.length > 1 ? 'fold_earlier' : 'exact' };
  }
  // Gap: find the first instant whose wall time is at or after the wanted wall time.
  let lo = wall - 15 * 3600_000; // wall time here is earlier than wanted
  let hi = wall + 15 * 3600_000; // wall time here is later than wanted
  const wallAt = (ms: number) => {
    const l = toLocal(ms, zone);
    return wallMs(l.date, l.time);
  };
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (wallAt(mid) >= wall) hi = mid;
    else lo = mid;
  }
  return { ms: hi, resolution: 'gap_shifted' };
}

// ---- calendar date arithmetic on YYYY-MM-DD (no time zone involved) ----

export function dateToDays(date: string): number {
  const [y, mo, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y, mo - 1, d) / 86_400_000);
}

export function daysToDate(days: number): string {
  const dt = new Date(days * 86_400_000);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Anchor date plus n months, clamping the day to the month's last day. */
export function addMonthsClamped(anchor: string, n: number): string {
  const [y, mo, d] = anchor.split('-').map(Number);
  const total = y * 12 + (mo - 1) + n;
  const ny = Math.floor(total / 12);
  const nmo = (total % 12) + 1;
  return `${ny}-${pad(nmo)}-${pad(Math.min(d, daysInMonth(ny, nmo)))}`;
}
