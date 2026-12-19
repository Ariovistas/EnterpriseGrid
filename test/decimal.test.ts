import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDec, cmpDec, formatDec, parseDec, roundDiv } from '../src/domain/decimal.js';

test('0.1 + 0.2 equals 0.3 exactly', () => {
  const s = addDec(parseDec('0.1', 2)!, parseDec('0.2', 2)!);
  assert.equal(cmpDec(s, parseDec('0.3', 2)!), 0);
  assert.equal(formatDec(s), '0.30');
});

test('parse rejects extra precision, exponents and junk but allows trailing zeros', () => {
  assert.equal(parseDec('1.234', 2), null);
  assert.equal(parseDec('1.230', 2)!.units, 123n);
  assert.equal(parseDec('1e3', 2), null);
  assert.equal(parseDec(1e21, 2), null);
  assert.equal(parseDec('abc', 2), null);
  assert.equal(parseDec('', 2), null);
  assert.equal(parseDec(true, 2), null);
  assert.equal(formatDec(parseDec('-0.5', 3)!), '-0.500');
  assert.equal(formatDec(parseDec(7.1, 2)!), '7.10');
});

test('rounding is half away from zero', () => {
  assert.equal(roundDiv(5n, 2n), 3n);
  assert.equal(roundDiv(-5n, 2n), -3n);
  assert.equal(roundDiv(4n, 3n), 1n);
});
