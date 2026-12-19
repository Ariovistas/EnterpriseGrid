import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, initialStream, onEvent, onReset, onSnapshot } from '../src/domain/stream.js';
import { CATALOGS, errorMessage, format, formatDecimalString, formatInZone, LOCALES, missingKeys, placeholders, pseudo, t } from '../src/domain/i18n.js';

const ev = (seq: number) => ({ seq, kind: 'work_order', resourceId: `wo_${seq}` });

test('stream: in-order events apply and move the cursor', () => {
  let s = initialStream(10);
  for (const n of [11, 12, 13]) s = onEvent(s, ev(n)).state;
  assert.equal(s.cursor, 13);
  assert.equal(s.applied, 3);
  assert.equal(s.status, 'live');
});

test('stream: a replayed event is a duplicate and changes nothing', () => {
  const s = onEvent(initialStream(5), ev(6)).state;
  const r = onEvent(s, ev(6));
  assert.equal(r.outcome, 'duplicate');
  assert.equal(r.state.cursor, 6);
  assert.equal(onEvent(s, ev(2)).outcome, 'duplicate');
});

test('stream: a gap switches to resync and ignores events until a snapshot', () => {
  const g = onEvent(initialStream(5), ev(8));
  assert.equal(g.outcome, 'gap');
  assert.equal(g.state.status, 'resync');
  assert.equal(onEvent(g.state, ev(6)).outcome, 'ignored');
  const s = onSnapshot(g.state, 20);
  assert.equal(s.status, 'live');
  assert.equal(onEvent(s, ev(21)).outcome, 'applied');
});

test('stream: reset from the server forces a resync', () => {
  const s = onReset(initialStream(3));
  assert.equal(s.status, 'resync');
  assert.equal(s.resets, 1);
});

test('stream: any shuffle of events ends at the same cursor as a snapshot, or asks for one', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let trial = 0; trial < 50; trial++) {
    const seqs = Array.from({ length: 12 }, (_, i) => i + 1);
    const extra = seqs.filter(() => rnd() < 0.3); // duplicates
    const all = [...seqs, ...extra].sort(() => rnd() - 0.5);
    let s = initialStream(0);
    for (const n of all) s = onEvent(s, ev(n)).state;
    if (s.status === 'live') assert.equal(s.cursor, 12);
    else assert.equal(onSnapshot(s, 12).cursor, 12);
  }
});

test('stream: backoff stays between 0.5 s and 30 s', () => {
  for (let a = 0; a < 20; a++) {
    for (const r of [0, 0.5, 0.999]) {
      const ms = backoffMs(a, () => r);
      assert.ok(ms >= 500 && ms <= 30_000, `${a} ${r} ${ms}`);
    }
  }
  assert.equal(backoffMs(0, () => 0.99), backoffMs(0, () => 0.99));
});

test('i18n: every locale has every key', () => {
  for (const l of LOCALES) assert.deepEqual(missingKeys(l), [], l);
});

test('i18n: placeholders survive translation', () => {
  const en = CATALOGS.en as Record<string, string>;
  const hi = CATALOGS.hi as Record<string, string>;
  for (const k of Object.keys(en)) assert.deepEqual(placeholders(hi[k]), placeholders(en[k]), k);
});

test('i18n: no catalog has stray English-only keys', () => {
  assert.deepEqual(Object.keys(CATALOGS.hi).sort(), Object.keys(CATALOGS.en).sort());
});

test('i18n: plural rules pick one or other', () => {
  const msg = '{n, plural, one {# order} other {# orders}}';
  assert.equal(format(msg, { n: 1 }), '1 order');
  assert.equal(format(msg, { n: 3 }), '3 orders');
  assert.equal(format(msg, { n: 1200 }), '1,200 orders');
});

test('i18n: unknown placeholders stay visible, unknown keys fall back', () => {
  assert.equal(format('hi {name} {x}', { name: 'A' }), 'hi A {x}');
  assert.equal(t('hi', 'no.such.key'), 'no.such.key');
  assert.notEqual(t('hi', 'nav.maintenance'), t('en', 'nav.maintenance'));
});

test('i18n: error codes map to sentences and unknown codes keep the trace id', () => {
  assert.ok(errorMessage('en', 'version_conflict').length > 10);
  assert.match(errorMessage('en', 'zz_unknown', 'req-123'), /req-123/);
  assert.match(errorMessage('hi', 'zz_unknown', 'req-123'), /req-123/);
});

test('i18n: pseudo-locale keeps placeholders and adds length', () => {
  const p = pseudo('Due {date} for {name}');
  assert.match(p, /\{date\}/);
  assert.match(p, /\{name\}/);
  assert.ok(p.length > 'Due {date} for {name}'.length * 1.3);
});

test('i18n: dates show the site zone offset and decimals keep their digits', () => {
  const ms = Date.parse('2027-03-28T00:30:00Z');
  assert.match(formatInZone(ms, 'Europe/Berlin'), /GMT\+1/);
  assert.match(formatInZone(ms + 3 * 3600_000, 'Europe/Berlin'), /GMT\+2/);
  assert.equal(formatDecimalString('1234567.250'), '12,34,567.250');
  assert.equal(formatDecimalString('-0.10'), '-0.10');
  assert.equal(formatDecimalString('abc'), 'abc');
});
