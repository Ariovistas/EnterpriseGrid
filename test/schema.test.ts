import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompileError, compileTemplate, evaluate } from '../src/domain/schema.js';
import { PUMP_TEMPLATE } from '../src/server/seed.js';
import { mulberry32 } from '../src/domain/telemetry.js';

const codes = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => d.code);
    throw e;
  }
  return [];
};

test('compiler rejects unknown properties, bad references, type mismatches and cycles', () => {
  const base = (fields: unknown[], extra: Record<string, unknown> = {}) => ({ version: 1, title: 'T', fields, ...extra });
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'a', type: 'text', label: 'A', colour: 'red' }]))), ['unknown_property']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'a', type: 'text', label: 'A' }], { extra: 1 }))), ['unknown_property']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'a', type: 'text', label: 'A', visibleWhen: { present: 'zz' } }]))), ['unknown_field']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'n', type: 'number', label: 'N' }, { id: 'b', type: 'boolean', label: 'B', visibleWhen: { gt: [{ field: 'n' }, { value: true }] } }]))), ['operand_type']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'e', type: 'enum', label: 'E', options: ['x', 'y'] }, { id: 't', type: 'text', label: 'T', visibleWhen: { eq: [{ field: 'e' }, { value: 'z' }] } }]))), ['enum_value']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'a', type: 'number', label: 'A', visibleWhen: { gt: [{ field: 'a' }, { value: '1' }] } }]))), ['cycle']);
  assert.deepEqual(codes(() => compileTemplate(base([
    { id: 'a', type: 'number', label: 'A', visibleWhen: { present: 'c' } },
    { id: 'b', type: 'number', label: 'B', visibleWhen: { present: 'a' } },
    { id: 'c', type: 'number', label: 'C', visibleWhen: { present: 'b' } },
  ]))), ['cycle']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'a', type: 'text', label: 'A' }, { id: 'a', type: 'text', label: 'A2' }]))), ['duplicate_id']);
  assert.deepEqual(codes(() => compileTemplate(base([{ id: 'n', type: 'number', label: 'N', min: '5', max: '1' }]))), ['bounds']);
  assert.deepEqual(codes(() => compileTemplate('{not json')), ['bad_json']);
  let deep: any = { present: 'a' };
  for (let i = 0; i < 20; i++) deep = { not: deep };
  assert.ok(codes(() => compileTemplate(base([{ id: 'a', type: 'text', label: 'A' }, { id: 'b', type: 'text', label: 'B', visibleWhen: deep }]))).includes('depth'));
});

test('compiled output is canonical: key order does not change it, and order follows dependencies', () => {
  const a = compileTemplate(PUMP_TEMPLATE);
  const reverseKeys = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(reverseKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverseKeys(x)])) : v;
  const b = compileTemplate(reverseKeys(JSON.parse(JSON.stringify(PUMP_TEMPLATE))));
  assert.equal(a.canonical, b.canonical);
  assert.ok(a.order.indexOf('seal_leak') < a.order.indexOf('leak_rate'));
  assert.ok(a.order.indexOf('vibration') < a.order.indexOf('next_check'));
});

test('missing is not null, false, zero or empty; hidden fields are dropped', () => {
  const t = compileTemplate({ version: 1, title: 'T', fields: [
    { id: 'n', type: 'number', label: 'N', required: true },
    { id: 'b', type: 'boolean', label: 'B', required: true },
    { id: 's', type: 'text', label: 'S', visibleWhen: { eq: [{ field: 'b' }, { value: true }] } },
  ] });
  const r1 = evaluate(t, { n: '0', b: false, s: 'ignored because hidden' });
  assert.equal(r1.valid, true);
  assert.deepEqual(r1.normalized, { n: '0.00', b: false });
  const r2 = evaluate(t, { n: null, b: true });
  assert.deepEqual(r2.errors, [{ fieldId: 'n', code: 'required' }]);
  assert.deepEqual(evaluate(t, { n: '', b: false }).errors.map((e) => e.code), ['required']);
  assert.deepEqual(evaluate(t, { b: false, extra: 1 }).errors.map((e) => e.code), ['required', 'unknown_field']);
});

test('decimal bounds are exact (0.1 + 0.2 style traps)', () => {
  const t = compileTemplate({ version: 1, title: 'T', fields: [{ id: 'x', type: 'number', label: 'X', scale: 2, max: '0.3' }] });
  assert.equal(evaluate(t, { x: '0.30' }).valid, true);
  assert.equal(evaluate(t, { x: 0.3 }).valid, true);
  assert.deepEqual(evaluate(t, { x: '0.31' }).errors.map((e) => e.code), ['max']);
  assert.deepEqual(evaluate(t, { x: '0.301' }).errors.map((e) => e.code), ['number']);
  assert.deepEqual(evaluate(t, { x: 'abc' }).errors.map((e) => e.code), ['number']);
});

test('invalid dates and enum values are rejected', () => {
  const t = compileTemplate({ version: 1, title: 'T', fields: [{ id: 'd', type: 'date', label: 'D' }, { id: 'e', type: 'enum', label: 'E', options: ['a', 'b'] }] });
  assert.deepEqual(evaluate(t, { d: '2027-02-29', e: 'c' }).errors.map((e) => e.code), ['date', 'enum']);
  assert.equal(evaluate(t, { d: '2028-02-29', e: 'a' }).valid, true);
});

// Hand-written oracle for the pump template, written from its prose rules, not from the evaluator.
function pumpOracle(a: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const num = (v: unknown, scale: number) => (typeof v === 'string' || typeof v === 'number') && new RegExp(`^-?\\d+(\\.\\d{1,${scale}})?$`).test(String(v)) ? Number(v) : null;
  const present = (k: string) => k in a && a[k] !== null && a[k] !== '';
  const vib = present('vibration') ? num(a.vibration, 2) : undefined;
  if (!present('vibration')) errs.push('vibration:required');
  else if (vib === null) errs.push('vibration:number');
  else if (vib! < 0) errs.push('vibration:min');
  else if (vib! > 50) errs.push('vibration:max');
  const temp = present('bearing_temp') ? num(a.bearing_temp, 1) : undefined;
  if (!present('bearing_temp')) errs.push('bearing_temp:required');
  else if (temp === null) errs.push('bearing_temp:number');
  else if (temp! < -20) errs.push('bearing_temp:min');
  else if (temp! > 150) errs.push('bearing_temp:max');
  if (!present('seal_leak')) errs.push('seal_leak:required');
  const leakVisible = a.seal_leak === true;
  if (leakVisible && !present('leak_rate')) errs.push('leak_rate:required');
  if (!present('guard_ok')) errs.push('guard_ok:required');
  const highVib = typeof vib === 'number' && vib >= 7.1;
  if (highVib && !present('next_check')) errs.push('next_check:required');
  if (highVib && !present('notes')) errs.push('notes:constraint');
  if (leakVisible && a.leak_rate === 'spray' && a.guard_ok === false) errs.push('guard_ok:constraint');
  return errs.sort();
}

test('evaluator agrees with an independent oracle on 3000 random pump inspections', () => {
  const t = compileTemplate(PUMP_TEMPLATE);
  const rnd = mulberry32(2026);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  for (let i = 0; i < 3000; i++) {
    const a: Record<string, unknown> = {};
    const maybe = (k: string, v: () => unknown) => {
      if (rnd() < 0.85) a[k] = v();
    };
    maybe('vibration', () => pick(['0', '3.20', '7.09', '7.10', '7.1', '12.5', '50.00', '50.01', '-0.01', '1.234', 'x', null]));
    maybe('bearing_temp', () => pick(['48', '48.5', '-20', '150.0', '150.1', '48.55', null]));
    maybe('seal_leak', () => pick([true, false]));
    if (a.seal_leak === true) maybe('leak_rate', () => pick(['drip', 'steady', 'spray']));
    maybe('guard_ok', () => pick([true, false]));
    if (rnd() < 0.5) a.next_check = '2027-01-15';
    if (rnd() < 0.5) a.notes = pick(['ok', 'Bearing noise']);
    const got = evaluate(t, a).errors.map((e) => `${e.fieldId}:${e.code}`).sort();
    assert.deepEqual(got, pumpOracle(a), JSON.stringify(a));
  }
});
