import {
  DECORATIVE_TYPES,
  MULTI_CHOICE_TYPES,
  SYSTEM_TYPES,
  type AnswerValue,
  type Answers,
  type CalcExpr,
  type Condition,
  type EvalContext,
  type FieldDef,
  type FormSchema,
  type Operand,
  type PageDef,
  type Scalar,
  type SectionDef,
} from './types';

/*
 * Conditions, calculations and applicability: which pages, sections and fields apply to an answer set. Pure functions over
 * the schema; the same code runs in the browser (to show and hide) and on the server (to accept or reject).
 */

export interface Located {
  field: FieldDef;
  page: PageDef;
  section: SectionDef;
}

/* Every top-level field in order, with its page and section. */
export function locatedFields(schema: FormSchema): Located[] {
  const out: Located[] = [];
  for (const page of schema.pages)
    for (const section of page.sections) for (const field of section.fields) out.push({ field, page, section });
  return out;
}

export const fieldMap = (schema: FormSchema) => new Map(locatedFields(schema).map((l) => [l.field.key, l.field]));

export const isDecorative = (f: Pick<FieldDef, 'type'>) => DECORATIVE_TYPES.includes(f.type);
export const isSystemField = (f: Pick<FieldDef, 'type'>) => SYSTEM_TYPES.includes(f.type);
/* A field the candidate answers. */
export const isInput = (f: Pick<FieldDef, 'type'>) => !isDecorative(f) && !isSystemField(f);
/* A field that has a stored value of any kind. */
export const hasValue = (f: Pick<FieldDef, 'type'>) => !isDecorative(f);

/*
 * The pages of a form with several pages that have no form field: nothing but headings, paragraphs and dividers, or only
 * inactive fields (which applicants never see). Such a form is not published; the builder and the server use this same
 * list, and the pages are never deleted for anyone. A form of one page is covered by "at least one active field".
 */
export function emptyPages(schema: FormSchema): { index: number; page: PageDef }[] {
  if (schema.pages.length < 2) return [];
  return schema.pages.flatMap((page, index) =>
    page.sections.some((s) => s.fields.some((f) => !isDecorative(f) && f.active !== false)) ? [] : [{ index, page }],
  );
}

export function isEmpty(v: AnswerValue | undefined): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'boolean') return false;
  return false;
}

const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
};

/* Dates and times compare as text (YYYY-MM-DD, HH:MM, YYYY-MM-DDTHH:MM); numbers as numbers. */
function compare(a: unknown, b: unknown): number | null {
  const x = asNumber(a);
  const y = asNumber(b);
  if (x !== null && y !== null) return x === y ? 0 : x < y ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return a === b ? 0 : a < b ? -1 : 1;
  return null;
}

const same = (a: unknown, b: unknown): boolean => {
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a) === String(b);
  const c = compare(a, b);
  return c === 0;
};

const valuesOf = (v: AnswerValue | undefined): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/* Whether a condition holds for the answers (a missing answer is empty). */
export function evaluate(c: Condition, answers: Answers): boolean {
  if ('all' in c) return c.all.every((x) => evaluate(x, answers));
  if ('any' in c) return c.any.some((x) => evaluate(x, answers));
  if ('not' in c) return !evaluate(c.not, answers);
  const v = answers[c.field];
  const list = Array.isArray(c.value) ? c.value : c.value === undefined ? [] : [c.value];
  switch (c.op) {
    case 'empty':
      return isEmpty(v);
    case 'notEmpty':
      return !isEmpty(v);
    case 'eq':
      return Array.isArray(v) ? false : !isEmpty(v) && same(v, c.value);
    case 'neq':
      return Array.isArray(v) ? true : isEmpty(v) || !same(v, c.value);
    case 'in':
      return !isEmpty(v) && valuesOf(v).some((x) => list.some((y) => same(x, y)));
    case 'notIn':
      return isEmpty(v) || !valuesOf(v).some((x) => list.some((y) => same(x, y)));
    case 'contains':
      return valuesOf(v).some((x) => list.some((y) => same(x, y)));
    case 'notContains':
      return !valuesOf(v).some((x) => list.some((y) => same(x, y)));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (isEmpty(v) || Array.isArray(v)) return false;
      const r = compare(v, c.value);
      if (r === null) return false;
      return c.op === 'gt' ? r > 0 : c.op === 'gte' ? r >= 0 : c.op === 'lt' ? r < 0 : r <= 0;
    }
    default:
      return false;
  }
}

/* The fields a condition reads. */
export function conditionRefs(c: Condition | undefined, out: Set<string> = new Set()): Set<string> {
  if (!c) return out;
  if ('all' in c) c.all.forEach((x) => conditionRefs(x, out));
  else if ('any' in c) c.any.forEach((x) => conditionRefs(x, out));
  else if ('not' in c) conditionRefs(c.not, out);
  else out.add(c.field);
  return out;
}

export function calcRefs(e: CalcExpr | Operand | undefined, out: Set<string> = new Set()): Set<string> {
  if (!e) return out;
  if ('field' in e && !('op' in e)) {
    out.add(e.field);
    return out;
  }
  if ('const' in e) return out;
  const x = e as CalcExpr;
  switch (x.op) {
    case 'age':
    case 'count':
      out.add(x.field);
      break;
    case 'dateDiff':
      calcRefs(x.from, out);
      calcRefs(x.to, out);
      break;
    default:
      x.args.forEach((a) => calcRefs(a, out));
  }
  return out;
}

/* Whole years from a date (YYYY-MM-DD) to another. */
export function yearsBetween(from: string, to: string): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(from);
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(to);
  if (!a || !b) return null;
  let years = Number(b[1]) - Number(a[1]);
  if (Number(b[2]) < Number(a[2]) || (b[2] === a[2] && Number(b[3]) < Number(a[3]))) years--;
  return years;
}

export function daysBetween(from: string, to: string): number | null {
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

const round = (n: number, decimals = 2) => {
  const f = 10 ** Math.max(0, Math.min(6, decimals));
  return Math.round(n * f) / f;
};

function operand(o: Operand, answers: Answers, ctx: EvalContext): number | string | null {
  if ('const' in o) return o.const;
  if ('field' in o && !('op' in o)) {
    const v = answers[o.field];
    if (typeof v === 'number' || typeof v === 'string') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return null;
  }
  return calculate(o as CalcExpr, answers, ctx);
}

/* The value of a calculation; null when an input is missing or not a number. Bounded: no loops, no code. */
export function calculate(e: CalcExpr, answers: Answers, ctx: EvalContext): number | string | null {
  switch (e.op) {
    case 'age': {
      const v = answers[e.field];
      return typeof v === 'string' ? yearsBetween(v, ctx.today) : null;
    }
    case 'count': {
      const v = answers[e.field];
      return Array.isArray(v) ? v.length : isEmpty(v) ? 0 : 1;
    }
    case 'dateDiff': {
      const a = operand(e.from, answers, ctx);
      const b = operand(e.to, answers, ctx);
      if (typeof a !== 'string' || typeof b !== 'string') return null;
      return e.unit === 'years' ? yearsBetween(a, b) : daysBetween(a, b);
    }
    case 'concat': {
      const parts = e.args.map((a) => operand(a, answers, ctx)).filter((x) => x !== null && x !== '');
      return parts.length ? parts.join(e.separator ?? ' ') : null;
    }
    case 'round': {
      const n = asNumber(operand(e.args[0], answers, ctx));
      return n === null ? null : round(n, e.decimals ?? 0);
    }
    default: {
      const nums = e.args.map((a) => asNumber(operand(a, answers, ctx)));
      if (!nums.length || nums.some((n) => n === null)) return null;
      const ns = nums as number[];
      let r: number;
      if (e.op === 'sum') r = ns.reduce((s, n) => s + n, 0);
      else if (e.op === 'subtract') r = ns.slice(1).reduce((s, n) => s - n, ns[0]!);
      else if (e.op === 'multiply') r = ns.reduce((s, n) => s * n, 1);
      else if (e.op === 'divide') {
        if (ns.slice(1).some((n) => n === 0)) return null;
        r = ns.slice(1).reduce((s, n) => s / n, ns[0]!);
      } else if (e.op === 'min') r = Math.min(...ns);
      else if (e.op === 'max') r = Math.max(...ns);
      else r = ns.reduce((s, n) => s + n, 0) / ns.length;
      return Number.isFinite(r) ? round(r, e.decimals ?? 2) : null;
    }
  }
}

export interface Applicability {
  pages: Map<string, boolean>;
  sections: Map<string, boolean>;
  /* key → applies (visible on a visible page/section, active), and whether it is required now. */
  fields: Map<string, { applies: boolean; required: boolean }>;
  /* The answers of applicable fields only, with calculated values filled in. */
  effective: Answers;
}

/*
 * Which pages, sections and fields apply. A hidden field counts as unanswered for every rule that reads it, so a chain
 * (A shows B, B shows C) collapses when A hides B. The schema has no cycles (checked before publishing), so this settles in
 * at most as many passes as the longest chain.
 */
export function applicability(schema: FormSchema, answers: Answers, ctx: EvalContext): Applicability {
  const located = locatedFields(schema);
  let effective: Answers = { ...answers };
  let result: Applicability = { pages: new Map(), sections: new Map(), fields: new Map(), effective };
  for (let pass = 0; pass < Math.max(2, located.length + 1); pass++) {
    const pages = new Map<string, boolean>();
    const sections = new Map<string, boolean>();
    const fields = new Map<string, { applies: boolean; required: boolean }>();
    for (const page of schema.pages) {
      const pageOn = !page.visibleWhen || evaluate(page.visibleWhen, effective);
      pages.set(page.id, pageOn);
      for (const section of page.sections) {
        const sectionOn = pageOn && (!section.visibleWhen || evaluate(section.visibleWhen, effective));
        sections.set(section.id, sectionOn);
        for (const f of section.fields) {
          if (isDecorative(f)) continue;
          const applies = sectionOn && f.active !== false && (!f.visibleWhen || evaluate(f.visibleWhen, effective));
          const required = applies && isInput(f) && (!!f.required || (!!f.requiredWhen && evaluate(f.requiredWhen, effective)));
          fields.set(f.key, { applies, required });
        }
      }
    }
    const next: Answers = {};
    for (const { field } of located) {
      const state = fields.get(field.key);
      if (!state?.applies) continue;
      if (field.type === 'calculated' && field.calc) {
        const v = calculate(field.calc, next, ctx);
        if (v !== null) next[field.key] = v;
      } else if (answers[field.key] !== undefined) next[field.key] = answers[field.key]!;
    }
    result = { pages, sections, fields, effective: next };
    const stable =
      Object.keys(next).length === Object.keys(effective).length &&
      Object.keys(next).every((k) => JSON.stringify(next[k]) === JSON.stringify(effective[k]));
    effective = next;
    if (stable && pass > 0) break;
  }
  return result;
}

/* Field keys of a multi-valued answer. */
export const isMulti = (f: Pick<FieldDef, 'type' | 'multiple'>) =>
  MULTI_CHOICE_TYPES.includes(f.type) || f.type === 'location' || f.type === 'repeater' || f.type === 'file' || f.type === 'image' || f.type === 'signature';

export const scalarText = (v: Scalar) => String(v);
