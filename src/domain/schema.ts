// Inspection-schema compiler and evaluator (C05).
// One evaluator runs in the browser and on the server, so the form and the API agree.
// The server never trusts browser-supplied validity: it re-runs evaluate() on submit.
// Browser-safe: no Node imports.

import { cmpDec, Dec, formatDec, parseDec } from './decimal.js';

export type FieldType = 'text' | 'number' | 'boolean' | 'enum' | 'date';

export type Operand = { field: string } | { value: string | number | boolean | null };
export type Cond =
  | { and: Cond[] }
  | { or: Cond[] }
  | { not: Cond }
  | { eq: [Operand, Operand] }
  | { lt: [Operand, Operand] }
  | { lte: [Operand, Operand] }
  | { gt: [Operand, Operand] }
  | { gte: [Operand, Operand] }
  | { present: string };

export interface FieldDef {
  id: string;
  type: FieldType;
  label: string;
  required?: boolean;
  unit?: string;
  scale?: number;
  min?: string | number;
  max?: string | number;
  options?: string[];
  maxLength?: number;
  visibleWhen?: Cond;
}

export interface ConstraintDef {
  id: string;
  field: string; // which field the message attaches to
  predicate: Cond;
  message: string;
}

export interface TemplateSource {
  version: 1;
  title: string;
  fields: FieldDef[];
  constraints?: ConstraintDef[];
}

export interface CompiledTemplate {
  title: string;
  fields: FieldDef[]; // normalized, in author order
  constraints: ConstraintDef[];
  order: string[]; // evaluation order (topological over visibility dependencies)
  canonical: string; // canonical JSON; the server hashes this
}

export interface Diagnostic {
  path: string;
  code: string;
  message: string;
}

export interface FieldError {
  fieldId: string;
  code: string;
  args?: Record<string, string | number>;
}

export class CompileError extends Error {
  constructor(public diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '));
  }
}

export const LIMITS = {
  maxJsonBytes: 64 * 1024,
  maxFields: 200,
  maxOptions: 50,
  maxDepth: 12,
  maxTextLength: 2000,
  defaultTextLength: 500,
};

const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const TYPES: FieldType[] = ['text', 'number', 'boolean', 'enum', 'date'];
const FIELD_KEYS = new Set(['id', 'type', 'label', 'required', 'unit', 'scale', 'min', 'max', 'options', 'maxLength', 'visibleWhen']);
const TOP_KEYS = new Set(['version', 'title', 'fields', 'constraints']);
const CONSTRAINT_KEYS = new Set(['id', 'field', 'predicate', 'message']);
const CMP_OPS = ['eq', 'lt', 'lte', 'gt', 'gte'] as const;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Stable JSON with sorted keys. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (isObj(v)) {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export function compileTemplate(input: unknown): CompiledTemplate {
  const diags: Diagnostic[] = [];
  const add = (path: string, code: string, message: string): void => {
    diags.push({ path, code, message });
  };

  let src: unknown = input;
  if (typeof input === 'string') {
    if (input.length > LIMITS.maxJsonBytes) throw new CompileError([{ path: '$', code: 'too_large', message: 'template JSON is too large' }]);
    try {
      src = JSON.parse(input);
    } catch {
      throw new CompileError([{ path: '$', code: 'bad_json', message: 'not valid JSON' }]);
    }
  }
  if (!isObj(src)) throw new CompileError([{ path: '$', code: 'type', message: 'template must be an object' }]);
  for (const k of Object.keys(src)) if (!TOP_KEYS.has(k)) add(`$.${k}`, 'unknown_property', `unknown property "${k}"`);
  if (src.version !== 1) add('$.version', 'version', 'version must be 1');
  if (typeof src.title !== 'string' || !src.title.trim() || src.title.length > 120) add('$.title', 'title', 'title must be 1-120 characters');
  if (!Array.isArray(src.fields) || src.fields.length === 0) {
    add('$.fields', 'fields', 'fields must be a non-empty array');
    throw new CompileError(diags);
  }
  if (src.fields.length > LIMITS.maxFields) add('$.fields', 'too_many', `at most ${LIMITS.maxFields} fields`);

  // 1. Symbol table and per-field checks.
  const fields: FieldDef[] = [];
  const byId = new Map<string, FieldDef>();
  src.fields.forEach((raw, i) => {
    const p = `$.fields[${i}]`;
    if (!isObj(raw)) return add(p, 'type', 'field must be an object');
    for (const k of Object.keys(raw)) if (!FIELD_KEYS.has(k)) add(`${p}.${k}`, 'unknown_property', `unknown property "${k}"`);
    const id = raw.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) return add(`${p}.id`, 'id', 'id must be lower_snake_case, starting with a letter');
    if (byId.has(id)) return add(`${p}.id`, 'duplicate_id', `duplicate field id "${id}"`);
    const type = raw.type as FieldType;
    if (!TYPES.includes(type)) return add(`${p}.type`, 'type', `type must be one of ${TYPES.join(', ')}`);
    if (typeof raw.label !== 'string' || !raw.label.trim()) add(`${p}.label`, 'label', 'label is required');
    const f: FieldDef = { id, type, label: String(raw.label ?? ''), required: raw.required === true };
    if (raw.required !== undefined && typeof raw.required !== 'boolean') add(`${p}.required`, 'type', 'required must be true or false');
    if (raw.unit !== undefined) {
      if (type !== 'number' || typeof raw.unit !== 'string') add(`${p}.unit`, 'unit', 'unit is only for number fields');
      else f.unit = raw.unit;
    }
    if (type === 'number') {
      const scale = raw.scale ?? 2;
      if (!Number.isInteger(scale) || (scale as number) < 0 || (scale as number) > 6) add(`${p}.scale`, 'scale', 'scale must be 0-6');
      f.scale = Number(scale);
      for (const b of ['min', 'max'] as const) {
        if (raw[b] === undefined) continue;
        const d = parseDec(raw[b], f.scale);
        if (!d) add(`${p}.${b}`, 'bound', `${b} must be a decimal with at most ${f.scale} places`);
        else f[b] = String(raw[b]);
      }
      if (f.min !== undefined && f.max !== undefined && cmpDec(parseDec(f.min, f.scale)!, parseDec(f.max, f.scale)!) > 0) add(p, 'bounds', 'min is greater than max');
    } else {
      for (const k of ['scale', 'min', 'max'] as const) if (raw[k] !== undefined) add(`${p}.${k}`, k, `${k} is only for number fields`);
    }
    if (type === 'enum') {
      const opts = raw.options;
      if (!Array.isArray(opts) || opts.length === 0 || opts.length > LIMITS.maxOptions || !opts.every((o) => typeof o === 'string' && o.length > 0 && o.length <= 60)) {
        add(`${p}.options`, 'options', `enum needs 1-${LIMITS.maxOptions} non-empty string options`);
      } else if (new Set(opts).size !== opts.length) {
        add(`${p}.options`, 'options', 'enum options must be unique');
      } else f.options = opts as string[];
    } else if (raw.options !== undefined) add(`${p}.options`, 'options', 'options are only for enum fields');
    if (type === 'text') {
      const ml = raw.maxLength ?? LIMITS.defaultTextLength;
      if (!Number.isInteger(ml) || (ml as number) < 1 || (ml as number) > LIMITS.maxTextLength) add(`${p}.maxLength`, 'maxLength', `maxLength must be 1-${LIMITS.maxTextLength}`);
      f.maxLength = Number(ml);
    } else if (raw.maxLength !== undefined) add(`${p}.maxLength`, 'maxLength', 'maxLength is only for text fields');
    if (raw.visibleWhen !== undefined) f.visibleWhen = raw.visibleWhen as Cond;
    fields.push(f);
    byId.set(id, f);
  });

  // 2. Conditions: shape, references and operand types.
  const typeOf = (op: unknown, path: string): FieldType | 'literal_text' | 'literal_number' | 'literal_bool' | 'null' | null => {
    if (!isObj(op)) return add(path, 'operand', 'operand must be {field} or {value}'), null;
    const keys = Object.keys(op);
    if (keys.length !== 1) return add(path, 'operand', 'operand must have exactly one of field or value'), null;
    if ('field' in op) {
      const f = typeof op.field === 'string' ? byId.get(op.field) : undefined;
      if (!f) return add(path, 'unknown_field', `unknown field "${String(op.field)}"`), null;
      return f.type;
    }
    if ('value' in op) {
      const v = op.value;
      if (v === null) return 'null';
      if (typeof v === 'string') return 'literal_text';
      if (typeof v === 'number' && Number.isFinite(v)) return 'literal_number';
      if (typeof v === 'boolean') return 'literal_bool';
      return add(path, 'operand', 'literal must be a string, finite number, boolean or null'), null;
    }
    return add(path, 'operand', 'operand must be {field} or {value}'), null;
  };

  const compatible = (a: string, b: string, ordered: boolean): boolean => {
    const norm = (t: string) => (t === 'literal_number' ? 'number' : t === 'literal_bool' ? 'boolean' : t);
    const [x, y] = [norm(a), norm(b)];
    if (x === 'null' || y === 'null') return !ordered;
    const textish = (t: string) => t === 'text' || t === 'enum' || t === 'date' || t === 'literal_text';
    if (x === 'number' || y === 'number') return (x === 'number' || x === 'literal_text') && (y === 'number' || y === 'literal_text') && !(x === 'literal_text' && y === 'literal_text');
    if (x === 'boolean' || y === 'boolean') return !ordered && x === y;
    if (ordered) return (x === 'date' || x === 'literal_text') && (y === 'date' || y === 'literal_text') && (x === 'date' || y === 'date');
    return textish(x) && textish(y);
  };

  const refs = (c: unknown, path: string, depth: number, out: Set<string>): void => {
    if (depth > LIMITS.maxDepth) return add(path, 'depth', `condition nested deeper than ${LIMITS.maxDepth}`);
    if (!isObj(c) || Object.keys(c).length !== 1) return add(path, 'condition', 'condition must have exactly one operator');
    const [op] = Object.keys(c);
    const arg = c[op];
    if (op === 'and' || op === 'or') {
      if (!Array.isArray(arg) || arg.length === 0) return add(path, 'condition', `${op} needs a non-empty list`);
      arg.forEach((x, i) => refs(x, `${path}.${op}[${i}]`, depth + 1, out));
    } else if (op === 'not') {
      refs(arg, `${path}.not`, depth + 1, out);
    } else if (op === 'present') {
      if (typeof arg !== 'string' || !byId.has(arg)) return add(path, 'unknown_field', `unknown field "${String(arg)}"`);
      out.add(arg);
    } else if ((CMP_OPS as readonly string[]).includes(op)) {
      if (!Array.isArray(arg) || arg.length !== 2) return add(path, 'condition', `${op} needs two operands`);
      const ta = typeOf(arg[0], `${path}.${op}[0]`);
      const tb = typeOf(arg[1], `${path}.${op}[1]`);
      for (const o of arg) if (isObj(o) && typeof o.field === 'string' && byId.has(o.field)) out.add(o.field);
      if (ta && tb && !compatible(ta, tb, op !== 'eq')) add(path, 'operand_type', `cannot compare ${ta} with ${tb} using ${op}`);
      for (const [i, t] of [ta, tb].entries()) {
        const o = arg[i] as { value?: unknown };
        const other = i === 0 ? tb : ta;
        if (t === 'literal_text' && other === 'number' && !parseDec(o.value, 6)) add(`${path}.${op}[${i}]`, 'operand_type', 'number literal must be a decimal');
        if (t === 'literal_text' && other === 'enum') {
          const fieldOp = arg[i === 0 ? 1 : 0] as { field: string };
          const f = byId.get(fieldOp.field);
          if (f?.options && !f.options.includes(String(o.value))) add(`${path}.${op}[${i}]`, 'enum_value', `"${String(o.value)}" is not an option of ${f.id}`);
        }
        if (t === 'literal_text' && other === 'date' && !isValidDate(String(o.value))) add(`${path}.${op}[${i}]`, 'operand_type', 'date literal must be YYYY-MM-DD');
      }
    } else {
      add(path, 'condition', `unknown operator "${op}"`);
    }
  };

  // 3. Dependency graph from visibility; detect cycles with Kahn's algorithm.
  const deps = new Map<string, Set<string>>();
  fields.forEach((f, i) => {
    const s = new Set<string>();
    if (f.visibleWhen !== undefined) refs(f.visibleWhen, `$.fields[${i}].visibleWhen`, 1, s);
    if (s.has(f.id)) add(`$.fields[${i}].visibleWhen`, 'cycle', `${f.id} depends on itself`);
    deps.set(f.id, s);
  });

  const constraints: ConstraintDef[] = [];
  const rawCons = src.constraints ?? [];
  if (!Array.isArray(rawCons)) add('$.constraints', 'type', 'constraints must be an array');
  else {
    const seen = new Set<string>();
    rawCons.forEach((raw, i) => {
      const p = `$.constraints[${i}]`;
      if (!isObj(raw)) return add(p, 'type', 'constraint must be an object');
      for (const k of Object.keys(raw)) if (!CONSTRAINT_KEYS.has(k)) add(`${p}.${k}`, 'unknown_property', `unknown property "${k}"`);
      if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return add(`${p}.id`, 'id', 'constraint id must be lower_snake_case');
      if (seen.has(raw.id)) return add(`${p}.id`, 'duplicate_id', `duplicate constraint id "${raw.id}"`);
      seen.add(raw.id);
      if (typeof raw.field !== 'string' || !byId.has(raw.field)) add(`${p}.field`, 'unknown_field', 'constraint must attach to a known field');
      if (typeof raw.message !== 'string' || !raw.message.trim()) add(`${p}.message`, 'message', 'message is required');
      refs(raw.predicate, `${p}.predicate`, 1, new Set());
      constraints.push({ id: raw.id, field: String(raw.field), predicate: raw.predicate as Cond, message: String(raw.message ?? '') });
    });
  }

  const order: string[] = [];
  const indeg = new Map<string, number>();
  for (const f of fields) indeg.set(f.id, deps.get(f.id)!.size);
  const ready = fields.filter((f) => indeg.get(f.id) === 0).map((f) => f.id);
  const users = new Map<string, string[]>();
  for (const f of fields) for (const d of deps.get(f.id)!) users.set(d, [...(users.get(d) ?? []), f.id]);
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const u of users.get(id) ?? []) {
      indeg.set(u, indeg.get(u)! - 1);
      if (indeg.get(u) === 0) ready.push(u);
    }
  }
  if (order.length !== fields.length && !diags.some((d) => d.code === 'cycle')) {
    const stuck = fields.filter((f) => !order.includes(f.id)).map((f) => f.id);
    add('$.fields', 'cycle', `visibility conditions form a cycle: ${stuck.join(', ')}`);
  }

  if (diags.length) throw new CompileError(diags);
  const title = String(src.title).trim();
  const canonical = canonicalJson({ version: 1, title, fields, constraints });
  return { title, fields, constraints, order, canonical };
}

export function isValidDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

type Val = { kind: 'number'; d: Dec } | { kind: 'text'; s: string } | { kind: 'bool'; b: boolean } | { kind: 'null' };

export interface EvalResult {
  valid: boolean;
  visible: string[];
  errors: FieldError[];
  /** Answers with hidden fields removed and numbers normalized to fixed-scale strings. */
  normalized: Record<string, unknown>;
}

/** Evaluate answers against a compiled template.
 * A key that is absent is "missing"; null, false, 0 and "" are values, not missing. */
export function evaluate(t: CompiledTemplate, answers: Record<string, unknown>): EvalResult {
  const byId = new Map(t.fields.map((f) => [f.id, f]));
  const errors: FieldError[] = [];
  const visible = new Set<string>();
  const parsed = new Map<string, Val>(); // only visible, present, well-typed values
  const normalized: Record<string, unknown> = {};

  const operand = (o: Operand, other: Operand): Val | undefined => {
    if ('field' in o) return parsed.get(o.field);
    const v = o.value;
    if (v === null) return { kind: 'null' };
    if (typeof v === 'boolean') return { kind: 'bool', b: v };
    const otherField = 'field' in other ? byId.get(other.field) : undefined;
    if (otherField?.type === 'number' || typeof v === 'number') {
      const d = parseDec(v, 6);
      return d ? { kind: 'number', d } : undefined;
    }
    return { kind: 'text', s: String(v) };
  };

  const cmp = (a: Val, b: Val): number | undefined => {
    if (a.kind === 'number' && b.kind === 'number') return cmpDec(a.d, b.d);
    if (a.kind === 'text' && b.kind === 'text') return a.s < b.s ? -1 : a.s > b.s ? 1 : 0;
    return undefined;
  };
  const eq = (a: Val, b: Val): boolean => {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'null') return true;
    if (a.kind === 'bool' && b.kind === 'bool') return a.b === b.b;
    return cmp(a, b) === 0;
  };

  // Three-valued: undefined means "an operand is missing".
  const test = (c: Cond): boolean | undefined => {
    if ('and' in c) {
      let unknown = false;
      for (const x of c.and) {
        const r = test(x);
        if (r === false) return false;
        if (r === undefined) unknown = true;
      }
      return unknown ? undefined : true;
    }
    if ('or' in c) {
      let unknown = false;
      for (const x of c.or) {
        const r = test(x);
        if (r === true) return true;
        if (r === undefined) unknown = true;
      }
      return unknown ? undefined : false;
    }
    if ('not' in c) {
      const r = test(c.not);
      return r === undefined ? undefined : !r;
    }
    if ('present' in c) return parsed.has(c.present);
    const op = Object.keys(c)[0] as (typeof CMP_OPS)[number];
    const [x, y] = (c as Record<string, [Operand, Operand]>)[op];
    const a = operand(x, y);
    const b = operand(y, x);
    if (!a || !b) return undefined;
    if (op === 'eq') return eq(a, b);
    const r = cmp(a, b);
    if (r === undefined) return undefined;
    return op === 'lt' ? r < 0 : op === 'lte' ? r <= 0 : op === 'gt' ? r > 0 : r >= 0;
  };

  for (const id of t.order) {
    const f = byId.get(id)!;
    if (f.visibleWhen !== undefined && test(f.visibleWhen) !== true) continue; // hidden = absent
    visible.add(id);
    const present = Object.prototype.hasOwnProperty.call(answers, id);
    const raw = present ? answers[id] : undefined;
    const empty = !present || raw === null || (typeof raw === 'string' && raw.trim() === '' && f.type !== 'text') || (f.type === 'text' && typeof raw === 'string' && raw.trim() === '');
    if (empty) {
      if (f.required) errors.push({ fieldId: id, code: 'required' });
      if (present && raw === null) normalized[id] = null;
      continue;
    }
    switch (f.type) {
      case 'number': {
        const d = parseDec(raw, f.scale ?? 2);
        if (!d) {
          errors.push({ fieldId: id, code: 'number', args: { scale: f.scale ?? 2 } });
          break;
        }
        if (f.min !== undefined && cmpDec(d, parseDec(f.min, f.scale ?? 2)!) < 0) errors.push({ fieldId: id, code: 'min', args: { min: f.min } });
        else if (f.max !== undefined && cmpDec(d, parseDec(f.max, f.scale ?? 2)!) > 0) errors.push({ fieldId: id, code: 'max', args: { max: f.max } });
        parsed.set(id, { kind: 'number', d });
        normalized[id] = formatDec(d);
        break;
      }
      case 'text': {
        if (typeof raw !== 'string') {
          errors.push({ fieldId: id, code: 'text' });
          break;
        }
        if (raw.length > (f.maxLength ?? LIMITS.defaultTextLength)) errors.push({ fieldId: id, code: 'max_length', args: { maxLength: f.maxLength ?? LIMITS.defaultTextLength } });
        parsed.set(id, { kind: 'text', s: raw });
        normalized[id] = raw;
        break;
      }
      case 'boolean': {
        if (typeof raw !== 'boolean') {
          errors.push({ fieldId: id, code: 'boolean' });
          break;
        }
        parsed.set(id, { kind: 'bool', b: raw });
        normalized[id] = raw;
        break;
      }
      case 'enum': {
        if (typeof raw !== 'string' || !f.options!.includes(raw)) {
          errors.push({ fieldId: id, code: 'enum' });
          break;
        }
        parsed.set(id, { kind: 'text', s: raw });
        normalized[id] = raw;
        break;
      }
      case 'date': {
        if (typeof raw !== 'string' || !isValidDate(raw)) {
          errors.push({ fieldId: id, code: 'date' });
          break;
        }
        parsed.set(id, { kind: 'text', s: raw });
        normalized[id] = raw;
        break;
      }
    }
  }

  for (const k of Object.keys(answers)) {
    if (!byId.has(k)) errors.push({ fieldId: k, code: 'unknown_field' });
  }

  for (const c of t.constraints) {
    if (!visible.has(c.field)) continue;
    if (test(c.predicate) === false) errors.push({ fieldId: c.field, code: 'constraint', args: { constraint: c.id, message: c.message } });
  }

  const pos = new Map(t.fields.map((f, i) => [f.id, i]));
  errors.sort((a, b) => (pos.get(a.fieldId) ?? 1e9) - (pos.get(b.fieldId) ?? 1e9) || a.code.localeCompare(b.code));
  return { valid: errors.length === 0, visible: t.order.filter((id) => visible.has(id)), errors, normalized };
}

export const ERROR_TEXT: Record<string, string> = {
  required: 'This field is required.',
  number: 'Enter a number with at most {scale} decimal places.',
  min: 'Must be at least {min}.',
  max: 'Must be at most {max}.',
  enum: 'Pick one of the listed options.',
  date: 'Enter a real date as YYYY-MM-DD.',
  boolean: 'Choose yes or no.',
  text: 'Enter text.',
  max_length: 'Keep this under {maxLength} characters.',
  unknown_field: 'This answer is not part of the template.',
  constraint: '{message}',
};

export function errorText(e: FieldError): string {
  const tpl = ERROR_TEXT[e.code] ?? e.code;
  return tpl.replace(/\{(\w+)\}/g, (_, k) => String(e.args?.[k] ?? ''));
}
