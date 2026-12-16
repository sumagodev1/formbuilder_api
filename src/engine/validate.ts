import { applicability, evaluate, fieldMap, isDecorative, isEmpty, isInput, locatedFields, yearsBetween } from './logic';
import { matchesPattern, PATTERN_INPUT_MAX } from './regex';
import {
  FILE_TYPES,
  LIMITS,
  type AnswerValue,
  type Answers,
  type EvalContext,
  type FieldDef,
  type FormSchema,
  type MasterItemRef,
} from './types';

/*
 * What an answer must look like, by the field's type and its declared checks. Used for each autosave (format only), for
 * "Save & continue" of a page (and its required fields) and for the final submission (everything that applies). The same
 * function runs in the browser for immediate feedback; the server's result is the one that counts.
 */

export type Errors = Record<string, string>;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isRealDate(v: string): boolean {
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDateTime = (v: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) && isRealDate(v.slice(0, 10)) && TIME_RE.test(v.slice(11));
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const URL_RE = /^https?:\/\/[^\s/$.?#][^\s]*\.[^\s]{2,}$/i;
const PHONE_RE = /^\+?\d{7,15}$/;
const DOC_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const normalisePhone = (v: string) => v.replace(/[\s\-().]/g, '');
/* A phone number as phone fields accept it: an optional + with the country code, 7–15 digits; spaces, dashes, dots, brackets. */
export const isPhoneNumber = (v: string) => PHONE_RE.test(normalisePhone(v));
const fmt = (d: string) => d.split('-').reverse().join('/');

export interface CheckContext extends EvalContext {
  /* The answer as stored: an unchanged value stays accepted even if its option was switched off since. */
  stored?: AnswerValue;
  /* Other answers, for checks across fields and dependent choices. */
  answers?: Answers;
}

const same = (a: AnswerValue | undefined, b: AnswerValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* The choices a field offers (value → active), static or from a master list (filtered by its parent's answer). */
export function choicesOf(f: FieldDef, ctx: CheckContext): { value: string; label: string; active: boolean }[] {
  if (f.optionsSource?.type === 'master') {
    const items: MasterItemRef[] = ctx.masters?.[f.optionsSource.listId] ?? [];
    const parentKey = f.optionsSource.parentField;
    const parent = parentKey ? ctx.answers?.[parentKey] : undefined;
    return items
      .filter((i) => !parentKey || (typeof parent === 'string' && i.parentCode === parent))
      .map((i) => ({ value: i.code, label: i.label, active: i.active }));
  }
  return (f.options ?? []).map((o) => ({ value: o.value, label: o.label, active: o.active !== false }));
}

export interface ValueResult {
  value: AnswerValue;
  error: string | null;
}

/* Checks and normalises one given (non-empty) answer of a top-level or repeater field. */
export function checkValue(f: FieldDef, raw: unknown, ctx: CheckContext): ValueResult {
  const v = f.validation ?? {};
  const say = (generated: string): ValueResult => ({ value: null, error: v.message || generated });
  const ok = (value: AnswerValue): ValueResult => ({ value, error: null });
  const label = f.label;
  const unchanged = (x: AnswerValue) => ctx.stored !== undefined && same(x, ctx.stored);

  switch (f.type) {
    case 'text':
    case 'textarea':
    case 'email':
    case 'phone':
    case 'url': {
      if (typeof raw !== 'string' && typeof raw !== 'number') return say(`${label} must be text`);
      let s = String(raw).trim();
      if (s.length > LIMITS.textMax) return say(`${label} is too long`);
      if (f.type === 'email') {
        if (s.length > 254 || !EMAIL_RE.test(s)) return say(`${label} must be a valid email address`);
      } else if (f.type === 'phone') {
        s = normalisePhone(s);
        if (!PHONE_RE.test(s)) return say(`${label} must be a valid phone number (digits only, 7 to 15)`);
        /* A phone number's lengths count its digits, not the + of a country code. */
        const digits = s.replace(/\D/g, '').length;
        if (v.minLength !== undefined && v.minLength === v.maxLength && digits !== v.minLength) return say(`${label} must have exactly ${v.minLength} digits`);
        if (v.minLength !== undefined && digits < v.minLength) return say(`${label} must have at least ${v.minLength} digits`);
        if (v.maxLength !== undefined && digits > v.maxLength) return say(`${label} must have at most ${v.maxLength} digits`);
      } else if (f.type === 'url') {
        if (s.length > 2000 || !URL_RE.test(s)) return say(`${label} must be a web address starting with http:// or https://`);
      }
      if (f.type !== 'phone') {
        if (v.minLength !== undefined && s.length < v.minLength) return say(`${label} must be at least ${v.minLength} characters`);
        if (v.maxLength !== undefined && s.length > v.maxLength) return say(`${label} must be at most ${v.maxLength} characters`);
      }
      if (v.pattern) {
        if (s.length > PATTERN_INPUT_MAX || !matchesPattern(v.pattern, s))
          return { value: null, error: v.patternMessage || v.message || `${label} is not in the expected format` };
      }
      return ok(s);
    }
    case 'number':
    case 'rating': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
      if (!Number.isFinite(n) || Math.abs(n) > 1e15) return say(`${label} must be a number`);
      if (f.type === 'rating') {
        const max = f.rating?.max ?? 5;
        return Number.isInteger(n) && n >= 1 && n <= max ? ok(n) : say(`${label} must be from 1 to ${max}`);
      }
      const decimals = v.decimals ?? 4;
      const places = (String(n).split('.')[1] ?? '').length;
      if (places > decimals)
        return say(decimals === 0 ? `${label} must be a whole number` : `${label} may have at most ${decimals} decimal places`);
      if (v.min !== undefined && n < v.min) return say(`${label} must be at least ${v.min}`);
      if (v.max !== undefined && n > v.max) return say(`${label} must be at most ${v.max}`);
      if (v.pattern && !matchesPattern(v.pattern, String(n)))
        return { value: null, error: v.patternMessage || v.message || `${label} is not in the expected format` };
      return ok(n);
    }
    case 'date': {
      if (typeof raw !== 'string' || !isRealDate(raw)) return say(`${label} must be a valid date`);
      if (v.notFuture && raw > ctx.today) return say(`${label} cannot be in the future`);
      if (v.notPast && raw < ctx.today) return say(`${label} cannot be in the past`);
      if (v.minDate && raw < v.minDate) return say(`${label} must be on or after ${fmt(v.minDate)}`);
      if (v.maxDate && raw > v.maxDate) return say(`${label} must be on or before ${fmt(v.maxDate)}`);
      const age = yearsBetween(raw, ctx.today);
      if (v.minAge !== undefined && (age ?? -1) < v.minAge) return say(`Age must be at least ${v.minAge} years`);
      if (v.maxAge !== undefined && (age ?? Infinity) > v.maxAge) return say(`Age must be at most ${v.maxAge} years`);
      return ok(raw);
    }
    case 'time':
      return typeof raw === 'string' && TIME_RE.test(raw) ? ok(raw) : say(`${label} must be a time (HH:MM)`);
    case 'datetime': {
      if (typeof raw !== 'string' || !isDateTime(raw)) return say(`${label} must be a date and time`);
      if (v.minDate && raw.slice(0, 10) < v.minDate) return say(`${label} must be on or after ${fmt(v.minDate)}`);
      if (v.maxDate && raw.slice(0, 10) > v.maxDate) return say(`${label} must be on or before ${fmt(v.maxDate)}`);
      return ok(raw);
    }
    case 'checkbox':
      if (typeof raw !== 'boolean') return say(`${label} must be ticked or not`);
      return ok(raw);
    case 'select':
    case 'radio': {
      if (typeof raw !== 'string') return say(`Select a valid ${label}`);
      const choice = choicesOf(f, ctx).find((c) => c.value === raw);
      if (!choice || (!choice.active && !unchanged(raw))) return say(`Select a valid ${label}`);
      return ok(raw);
    }
    case 'checkboxes':
    case 'multiselect': {
      if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) return say(`Select valid choices for ${label}`);
      const list = raw as string[];
      if (new Set(list).size !== list.length) return say(`Select valid choices for ${label}`);
      const choices = choicesOf(f, ctx);
      const before = Array.isArray(ctx.stored) ? (ctx.stored as string[]) : [];
      for (const x of list) {
        const c = choices.find((o) => o.value === x);
        if (!c || (!c.active && !before.includes(x))) return say(`Select valid choices for ${label}`);
      }
      if (v.minSelected !== undefined && list.length < v.minSelected) return say(`${label}: choose at least ${v.minSelected}`);
      if (v.maxSelected !== undefined && list.length > v.maxSelected) return say(`${label}: choose at most ${v.maxSelected}`);
      return ok(list);
    }
    case 'file':
    case 'image':
    case 'signature': {
      if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string' && DOC_ID_RE.test(x))) return say(`${label}: upload a file`);
      const max = f.type === 'signature' ? 1 : (v.maxFiles ?? (f.multiple ? LIMITS.filesPerField : 1));
      if (raw.length > max) return say(`${label}: at most ${max} file${max === 1 ? '' : 's'}`);
      if (new Set(raw).size !== raw.length) return say(`${label}: upload a file`);
      return ok(raw as string[]);
    }
    case 'location': {
      const levels = f.location?.levels ?? [];
      if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string') || raw.length > levels.length)
        return say(`Select a valid ${label}`);
      const codes = raw as string[];
      const before = Array.isArray(ctx.stored) ? (ctx.stored as string[]) : [];
      for (let i = 0; i < codes.length; i++) {
        const item = (ctx.masters?.[levels[i]!.listId] ?? []).find((x) => x.code === codes[i]);
        const keep = before[i] === codes[i];
        if (!item || (!item.active && !keep)) return say(`Select a valid ${levels[i]!.label}`);
        if (i > 0 && item.parentCode !== codes[i - 1]) return say(`Select a valid ${levels[i]!.label}`);
      }
      return ok(codes);
    }
    case 'repeater': {
      const children = f.repeater?.fields ?? [];
      const max = Math.min(f.repeater?.maxItems ?? LIMITS.repeaterItems, LIMITS.repeaterItems);
      if (!Array.isArray(raw)) return say(`${label} must be a list`);
      if (raw.length > max) return say(`${label}: at most ${max} entries`);
      if (f.repeater?.minItems !== undefined && raw.length < f.repeater.minItems)
        return say(`${label}: add at least ${f.repeater.minItems} entr${f.repeater.minItems === 1 ? 'y' : 'ies'}`);
      const rows: Record<string, string | number | boolean | null>[] = [];
      const stored = Array.isArray(ctx.stored) ? (ctx.stored as Record<string, AnswerValue>[]) : [];
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) return say(`${label}: entry ${i + 1} is not valid`);
        const row: Record<string, string | number | boolean | null> = {};
        for (const k of Object.keys(item)) if (!children.some((c) => c.key === k)) return say(`${label}: unknown field ${k}`);
        for (const c of children) {
          const given = (item as Record<string, unknown>)[c.key];
          if (given === undefined || given === null || (typeof given === 'string' && given.trim() === '')) {
            if (c.required) return say(`${label} ${i + 1}: ${c.label} is required`);
            continue;
          }
          const r = checkValue(c, given, { ...ctx, stored: stored[i]?.[c.key] });
          if (r.error) return { value: null, error: `${label} ${i + 1}: ${r.error}` };
          row[c.key] = r.value as string | number | boolean;
        }
        rows.push(row);
      }
      return ok(rows);
    }
    default:
      return say(`${label} cannot be answered`);
  }
}

/* A required answer that is given: a ticked box for a checkbox, at least one entry for a list. */
export const isAnswered = (f: FieldDef, v: AnswerValue | undefined) =>
  f.type === 'checkbox' ? v === true : !isEmpty(v);

export type Scope = { kind: 'patch' } | { kind: 'pages'; pageIds: string[] } | { kind: 'all' };

export interface CheckResult {
  /* The answers to keep: applicable fields only, invalid new values left out, calculated values filled in. */
  answers: Answers;
  errors: Errors;
  /* Keys of the input that are not fields of this version (the request is refused when any). */
  unknown: string[];
}

export interface CheckOptions {
  ctx: EvalContext;
  stored?: Answers;
  scope: Scope;
}

const compareOk = (op: string, a: unknown, b: unknown): boolean => {
  const x = typeof a === 'number' ? a : String(a);
  const y = typeof b === 'number' ? b : String(b);
  if (typeof x !== typeof y) return true;
  switch (op) {
    case 'gt':
      return x > y;
    case 'gte':
      return x >= y;
    case 'lt':
      return x < y;
    case 'lte':
      return x <= y;
    case 'eq':
      return x === y;
    case 'neq':
      return x !== y;
    default:
      return true;
  }
};
const OP_TEXT: Record<string, string> = {
  gt: 'after / greater than',
  gte: 'on or after / at least',
  lt: 'before / less than',
  lte: 'on or before / at most',
  eq: 'the same as',
  neq: 'different from',
};

/*
 * Checks given answers against a schema. `input` is what the candidate (or staff) sends: a value per key, null to clear.
 * System fields (calculated, generated) and read-only fields are never taken from the input.
 */
export function checkAnswers(schema: FormSchema, input: Record<string, unknown>, opts: CheckOptions): CheckResult {
  const fields = fieldMap(schema);
  const stored = opts.stored ?? {};
  const errors: Errors = {};
  const unknown: string[] = [];
  const merged: Answers = { ...stored };

  for (const [key, raw] of Object.entries(input)) {
    const f = fields.get(key);
    if (!f || isDecorative(f)) {
      unknown.push(key);
      continue;
    }
    if (!isInput(f) || f.readOnly) continue;
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '') || (Array.isArray(raw) && raw.length === 0)) {
      delete merged[key];
      continue;
    }
    const r = checkValue(f, raw, { ...opts.ctx, stored: stored[key], answers: { ...merged, ...(input as Answers) } });
    if (r.error) {
      errors[key] = r.error;
      if (stored[key] === undefined) delete merged[key];
      else merged[key] = stored[key]!;
    } else merged[key] = r.value;
  }
  /* Read-only fields keep their default. */
  for (const { field } of locatedFields(schema))
    if (field.readOnly && isInput(field) && field.defaultValue !== undefined && field.defaultValue !== null)
      merged[field.key] = field.defaultValue;

  const app = applicability(schema, merged, opts.ctx);
  const answers = app.effective;
  if (opts.scope.kind === 'patch') {
    for (const k of Object.keys(errors)) if (!app.fields.get(k)?.applies) delete errors[k];
    return { answers, errors, unknown };
  }

  const pageIds = opts.scope.kind === 'pages' ? new Set(opts.scope.pageIds) : null;
  for (const { field, page } of locatedFields(schema)) {
    if (pageIds && !pageIds.has(page.id)) continue;
    const state = app.fields.get(field.key);
    if (!state?.applies || !isInput(field) || errors[field.key]) continue;
    const value = answers[field.key];
    if (!isAnswered(field, value)) {
      if (state.required)
        errors[field.key] =
          field.validation?.message ||
          (field.type === 'checkbox' ? `${field.label} must be ticked` : FILE_TYPES.includes(field.type) ? `${field.label}: upload a file` : `${field.label} is required`);
      continue;
    }
    /* Everything kept is checked again as the rules are now (today's date, options switched off since). */
    const r = checkValue(field, value, { ...opts.ctx, stored: undefined, answers });
    if (r.error) {
      errors[field.key] = r.error;
      continue;
    }
    for (const rule of field.validation?.compare ?? []) {
      const other = answers[rule.field];
      const otherField = fields.get(rule.field);
      if (other === undefined || other === null || Array.isArray(other)) continue;
      if (!compareOk(rule.op, value, other)) {
        errors[field.key] = rule.message || `${field.label} must be ${OP_TEXT[rule.op]} ${otherField?.label ?? rule.field}`;
        break;
      }
    }
  }
  if (opts.scope.kind === 'all')
    for (const rule of schema.eligibility ?? [])
      if (evaluate(rule.when, answers)) {
        errors._eligibility = rule.message;
        break;
      }
  return { answers, errors, unknown };
}
