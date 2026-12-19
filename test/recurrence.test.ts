import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occurrencesBetween, Recurrence } from '../src/domain/recurrence.js';
import { formatLocal, localToUtc } from '../src/domain/time.js';

// ---- independent oracle: walk every calendar day, and convert wall time by scanning minutes ----

const fmts = new Map<string, Intl.DateTimeFormat>();
function wallOf(ms: number, zone: string): string {
  let f = fmts.get(zone);
  if (!f) fmts.set(zone, (f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })));
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** First instant whose wall clock reads `want`, or (in a gap) the first instant reading later than it.
 * Coarse 15-minute scan, then a 1-minute scan inside the step where it was crossed. */
function oracleUtc(date: string, time: string, zone: string): number {
  const want = `${date}T${time}`;
  const guess = Date.parse(`${want}:00Z`);
  for (let ms = guess - 15 * 3600_000; ms <= guess + 15 * 3600_000; ms += 15 * 60_000) {
    if (wallOf(ms, zone) >= want) {
      for (let m = ms - 15 * 60_000; m <= ms; m += 60_000) if (wallOf(m, zone) >= want) return m;
    }
  }
  throw new Error('no instant found');
}

function oracle(r: Recurrence, from: number, to: number) {
  const [ay, am, ad] = r.anchorDate.split('-').map(Number);
  const out: { localKey: string; dueMs: number }[] = [];
  for (let day = Date.UTC(ay, am - 1, ad); day < to + 3 * 86_400_000; day += 86_400_000) {
    const d = new Date(day);
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, dd = d.getUTCDate();
    const daysSince = Math.round((day - Date.UTC(ay, am - 1, ad)) / 86_400_000);
    let hit: boolean;
    if (r.unit === 'day') hit = daysSince % r.interval === 0;
    else if (r.unit === 'week') hit = daysSince % (7 * r.interval) === 0;
    else {
      const months = (y - ay) * 12 + (m - am);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      hit = months % r.interval === 0 && dd === Math.min(ad, last);
    }
    if (!hit) continue;
    const date = `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    const ms = oracleUtc(date, r.time, r.zone);
    if (ms >= from && ms < to) out.push({ localKey: `${date}T${r.time}`, dueMs: ms });
  }
  return out;
}

const ZONES = ['Asia/Kolkata', 'Europe/Berlin', 'America/New_York'];
const CASES: Omit<Recurrence, 'zone'>[] = [
  { anchorDate: '2026-01-31', time: '02:30', unit: 'month', interval: 1 },
  { anchorDate: '2027-02-28', time: '23:45', unit: 'month', interval: 2 },
  { anchorDate: '2026-12-31', time: '09:00', unit: 'month', interval: 3 },
  { anchorDate: '2026-03-01', time: '02:30', unit: 'day', interval: 1 },
  { anchorDate: '2026-11-01', time: '01:30', unit: 'day', interval: 3 },
  { anchorDate: '2026-03-08', time: '02:15', unit: 'week', interval: 1 },
  { anchorDate: '2026-10-25', time: '02:00', unit: 'week', interval: 2 },
];

test('planner matches the day-by-day oracle for 24 months incl. a leap year and DST in 3 zones', () => {
  const from = Date.parse('2027-01-01T00:00:00Z');
  const to = Date.parse('2029-01-01T00:00:00Z'); // 2028 is a leap year
  let compared = 0;
  for (const zone of ZONES) for (const c of CASES) {
    const r = { ...c, zone };
    const got = occurrencesBetween(r, from, to).items.map(({ localKey, dueMs }) => ({ localKey, dueMs }));
    const want = oracle(r, from, to);
    assert.deepEqual(got, want, `${zone} ${JSON.stringify(c)}`);
    compared += want.length;
  }
  assert.ok(compared > 3000, `compared ${compared} occurrences`);
});

test('monthly dates come from the anchor, not from the previous clamped date', () => {
  const r: Recurrence = { anchorDate: '2027-01-31', time: '09:00', zone: 'Asia/Kolkata', unit: 'month', interval: 1 };
  const got = occurrencesBetween(r, Date.parse('2027-01-01T00:00:00Z'), Date.parse('2028-04-01T00:00:00Z')).items.map((o) => o.localKey.slice(0, 10));
  assert.deepEqual(got.slice(0, 4), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  assert.ok(got.includes('2028-02-29'));
  assert.ok(got.includes('2028-03-31'));
});

test('DST gap moves to the first valid instant; a repeated hour takes the earlier one', () => {
  const gap = localToUtc('2027-03-28', '02:30', 'Europe/Berlin');
  assert.equal(gap.resolution, 'gap_shifted');
  assert.equal(new Date(gap.ms).toISOString(), '2027-03-28T01:00:00.000Z'); // 03:00 CEST
  const fold = localToUtc('2027-10-31', '02:30', 'Europe/Berlin');
  assert.equal(fold.resolution, 'fold_earlier');
  assert.equal(new Date(fold.ms).toISOString(), '2027-10-31T00:30:00.000Z'); // 02:30 CEST, not CET
  assert.equal(formatLocal(fold.ms, 'Europe/Berlin'), '2027-10-31 02:30 (UTC+02:00)');
  const ny = localToUtc('2027-03-14', '02:10', 'America/New_York');
  assert.equal(new Date(ny.ms).toISOString(), '2027-03-14T07:00:00.000Z'); // 03:00 EDT
  const ist = localToUtc('2027-03-28', '02:30', 'Asia/Kolkata');
  assert.equal(ist.resolution, 'exact');
});

test('occurrence keys use the intended local time, so a shifted time keeps its key', () => {
  const r: Recurrence = { anchorDate: '2027-03-27', time: '02:30', zone: 'Europe/Berlin', unit: 'day', interval: 1 };
  const items = occurrencesBetween(r, Date.parse('2027-03-27T00:00:00Z'), Date.parse('2027-03-30T00:00:00Z')).items;
  assert.deepEqual(items.map((o) => o.localKey), ['2027-03-27T02:30', '2027-03-28T02:30', '2027-03-29T02:30']);
  assert.deepEqual(items.map((o) => o.resolution), ['exact', 'gap_shifted', 'exact']);
});

test('the generation cap reports truncation instead of silently dropping work', () => {
  const r: Recurrence = { anchorDate: '2027-01-01', time: '08:00', zone: 'Asia/Kolkata', unit: 'day', interval: 1 };
  const out = occurrencesBetween(r, Date.parse('2027-01-01T00:00:00Z'), Date.parse('2027-12-31T00:00:00Z'), 10);
  assert.equal(out.items.length, 10);
  assert.equal(out.truncated, true);
});
