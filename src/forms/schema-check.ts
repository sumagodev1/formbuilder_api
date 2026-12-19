import { z } from 'zod';
import {
  CHOICE_TYPES,
  CONDITION_OPS,
  DECORATIVE_TYPES,
  FIELD_TYPES,
  FILE_TYPES,
  ID_RE,
  KEY_RE,
  LIMITS,
  REPEATER_CHILD_TYPES,
  SCHEMA_VERSION,
  UPLOAD_KINDS,
  calcRefs,
  conditionRefs,
  emptyPages,
  locatedFields,
  patternProblem,
  type CalcExpr,
  type Condition,
  type FieldDef,
  type FormSchema,
} from '../engine';
import { richDescription } from '../lib/rich-html';

/*
 * The builder's checks of a schema. Structure (zod, strict: unknown properties are refused) on every save; meaning
 * (references, cycles, limits, safe patterns, master lists, key stability across versions) as a list of issues. A draft
 * may be saved with issues while it is being built; it can be published only without any.
 */
const label = (max: number) => z.string().trim().max(max);
const id = z.string().regex(ID_RE, 'Invalid id');
const scalar = z.union([z.string().max(500), z.number().finite(), z.boolean()]);

const comparison = z
  .object({ field: z.string().max(LIMITS.keyMax), op: z.enum(CONDITION_OPS), value: z.union([scalar, z.array(scalar).max(100)]).optional() })
  .strict();
export const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).max(LIMITS.conditionClauses) }).strict(),
    z.object({ any: z.array(conditionSchema).max(LIMITS.conditionClauses) }).strict(),
    z.object({ not: conditionSchema }).strict(),
    comparison,
  ]),
) as z.ZodType<Condition>;

const operand: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.object({ field: z.string().max(LIMITS.keyMax) }).strict(),
    z.object({ const: z.union([z.number().finite(), z.string().max(200)]) }).strict(),
    calcSchema,
  ]),
);
export const calcSchema: z.ZodType<CalcExpr> = z.lazy(() =>
  z.union([
    z
      .object({
        op: z.enum(['sum', 'subtract', 'multiply', 'divide', 'min', 'max', 'avg']),
        args: z.array(operand).min(1).max(LIMITS.calcArgs),
        decimals: z.number().int().min(0).max(6).optional(),
      })
      .strict(),
    z.object({ op: z.literal('round'), args: z.tuple([operand]), decimals: z.number().int().min(0).max(6).optional() }).strict(),
    z.object({ op: z.literal('age'), field: z.string().max(LIMITS.keyMax) }).strict(),
    z.object({ op: z.literal('count'), field: z.string().max(LIMITS.keyMax) }).strict(),
    z.object({ op: z.literal('dateDiff'), from: operand, to: operand, unit: z.enum(['days', 'years']) }).strict(),
    z.object({ op: z.literal('concat'), args: z.array(operand).min(1).max(LIMITS.calcArgs), separator: z.string().max(10).optional() }).strict(),
  ]),
) as z.ZodType<CalcExpr>;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const validationSchema = z
  .object({
    minLength: z.number().int().min(0).max(LIMITS.textMax).optional(),
    maxLength: z.number().int().min(1).max(LIMITS.textMax).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    decimals: z.number().int().min(0).max(6).optional(),
    pattern: z.string().max(LIMITS.patternLength).optional(),
    patternMessage: label(300).optional(),
    minDate: isoDate.optional(),
    maxDate: isoDate.optional(),
    notFuture: z.boolean().optional(),
    notPast: z.boolean().optional(),
    minAge: z.number().int().min(0).max(150).optional(),
    maxAge: z.number().int().min(0).max(150).optional(),
    minSelected: z.number().int().min(0).max(LIMITS.options).optional(),
    maxSelected: z.number().int().min(1).max(LIMITS.options).optional(),
    maxFiles: z.number().int().min(1).max(LIMITS.filesPerField).optional(),
    maxSizeMb: z.number().min(0.1).max(LIMITS.fileMaxMb).optional(),
    fileTypes: z.array(z.enum(UPLOAD_KINDS)).min(1).max(UPLOAD_KINDS.length).optional(),
    unique: z.enum(['form', 'project']).optional(),
    compare: z
      .array(z.object({ op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'neq']), field: z.string().max(LIMITS.keyMax), message: label(300).optional() }).strict())
      .max(5)
      .optional(),
    message: label(300).optional(),
  })
  .strict();

const answerValue = z.union([z.string().max(LIMITS.textMax), z.number().finite(), z.boolean(), z.null(), z.array(z.string().max(200)).max(100)]);

const fieldBase = {
  id,
  key: z.string().regex(KEY_RE, 'Key: lower-case letters, digits and _ , starting with a letter (max 60)'),
  type: z.enum(FIELD_TYPES),
  label: label(LIMITS.labelMax),
  placeholder: label(200).optional(),
  help: label(1000).optional(),
  content: label(LIMITS.textMax).optional(),
  required: z.boolean().optional(),
  requiredWhen: conditionSchema.optional(),
  visibleWhen: conditionSchema.optional(),
  defaultValue: answerValue.optional(),
  readOnly: z.boolean().optional(),
  active: z.boolean().optional(),
  width: z.enum(['full', 'half', 'third']).optional(),
  options: z
    .array(z.object({ value: z.string().trim().min(1).max(120), label: label(200).min(1), active: z.boolean().optional() }).strict())
    .max(LIMITS.options)
    .optional(),
  optionsSource: z
    .object({ type: z.literal('master'), listId: z.string().uuid(), parentField: z.string().max(LIMITS.keyMax).optional() })
    .strict()
    .optional(),
  searchable: z.boolean().optional(),
  multiple: z.boolean().optional(),
  validation: validationSchema.optional(),
  calc: calcSchema.optional(),
  location: z
    .object({ levels: z.array(z.object({ label: label(100).min(1), listId: z.string().uuid() }).strict()).min(1).max(5) })
    .strict()
    .optional(),
  rating: z.object({ max: z.number().int().min(2).max(10) }).strict().optional(),
  flags: z
    .object({ sensitive: z.boolean().optional(), listable: z.boolean().optional(), searchable: z.boolean().optional(), exportable: z.boolean().optional() })
    .strict()
    .optional(),
};
const childField = z.object(fieldBase).strict();
const fieldSchema = z
  .object({
    ...fieldBase,
    repeater: z
      .object({
        fields: z.array(childField).min(1).max(LIMITS.repeaterFields),
        minItems: z.number().int().min(0).max(LIMITS.repeaterItems).optional(),
        maxItems: z.number().int().min(1).max(LIMITS.repeaterItems).optional(),
        addLabel: label(60).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const formSchemaSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    pages: z
      .array(
        z
          .object({
            id,
            title: label(200),
            description: richDescription(2000).optional(),
            visibleWhen: conditionSchema.optional(),
            sections: z
              .array(
                z
                  .object({
                    id,
                    title: label(200).optional(),
                    description: richDescription(2000).optional(),
                    visibleWhen: conditionSchema.optional(),
                    fields: z.array(fieldSchema).max(LIMITS.fields),
                  })
                  .strict(),
              )
              .max(LIMITS.sectionsPerPage),
          })
          .strict(),
      )
      .max(LIMITS.pages),
    eligibility: z
      .array(z.object({ id, when: conditionSchema, message: label(300).min(1) }).strict())
      .max(LIMITS.eligibilityRules)
      .optional(),
  })
  .strict();

export interface SchemaIssue {
  path: string;
  message: string;
}

export interface CheckEnv {
  /* Master lists of the project: id → { active, parentListId }. */
  masterLists: Map<string, { active: boolean; parentListId: string | null }>;
  /* Every key ever published in this form with its type (key stability across versions). */
  publishedKeys: Map<string, string>;
  /* A provider exists for mobile OTP (checked at publication). */
  smsAvailable?: boolean;
  /* The platform's configured limits (FORM_MAX_PAGES, FORM_MAX_FIELDS), at most the hard maxima. */
  limits?: { pages: number; fields: number };
}

const depthOf = (c: Condition): number =>
  'all' in c ? 1 + Math.max(0, ...c.all.map(depthOf)) : 'any' in c ? 1 + Math.max(0, ...c.any.map(depthOf)) : 'not' in c ? 1 + depthOf(c.not) : 1;
const clausesOf = (c: Condition): number =>
  'all' in c ? c.all.reduce((s, x) => s + clausesOf(x), 0) : 'any' in c ? c.any.reduce((s, x) => s + clausesOf(x), 0) : 'not' in c ? clausesOf(c.not) : 1;
const calcDepth = (e: unknown): number => {
  if (!e || typeof e !== 'object' || !('op' in e)) return 0;
  const x = e as CalcExpr;
  if (x.op === 'age' || x.op === 'count') return 1;
  if (x.op === 'dateDiff') return 1 + Math.max(calcDepth(x.from), calcDepth(x.to));
  return 1 + Math.max(0, ...x.args.map(calcDepth));
};

/* Everything that is wrong with a schema's meaning; [] = it may be published. */
export function schemaIssues(schema: FormSchema, envr: CheckEnv): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const located = locatedFields(schema);
  const byKey = new Map<string, FieldDef>();
  const ids = new Set<string>();
  const order = new Map<string, number>();

  const maxPages = Math.min(envr.limits?.pages ?? LIMITS.pages, LIMITS.pages);
  const maxFields = Math.min(envr.limits?.fields ?? LIMITS.fields, LIMITS.fields);
  if (!schema.pages.length) add('pages', 'Add at least one page');
  if (schema.pages.length > maxPages) add('pages', `A form may have at most ${maxPages} pages`);
  if (located.length > maxFields) add('pages', `A form may have at most ${maxFields} fields`);
  const seenId = (path: string, x: string) => {
    if (ids.has(x)) add(path, `Duplicate id ${x}`);
    ids.add(x);
  };
  schema.pages.forEach((p, pi) => {
    seenId(`pages.${pi}.id`, p.id);
    if (!p.title) add(`pages.${pi}.title`, 'Page title is required');
    p.sections.forEach((s, si) => seenId(`pages.${pi}.sections.${si}.id`, s.id));
    if (!p.sections.length) add(`pages.${pi}`, `Page "${p.title || pi + 1}" has no section`);
  });
  /* Every page of a form with several pages has a form field (a page with no section is reported just above). */
  for (const { index, page } of emptyPages(schema))
    if (page.sections.length) add(`pages.${index}.fields`, `Page ${index + 1} "${page.title || 'Untitled'}" has no form fields: add a field to it or delete the page`);
  located.forEach(({ field }, i) => {
    seenId(`fields.${field.key}.id`, field.id);
    if (byKey.has(field.key)) add(`fields.${field.key}`, `Duplicate field key ${field.key}`);
    byKey.set(field.key, field);
    order.set(field.key, i);
  });

  const inputs = located.filter(({ field }) => !DECORATIVE_TYPES.includes(field.type));
  if (!inputs.some(({ field }) => field.active !== false && !['calculated', 'generated_id'].includes(field.type)))
    add('pages', 'The form needs at least one active field to answer');

  const refOk = (path: string, key: string, what: string) => {
    const target = byKey.get(key);
    if (!target) add(path, `${what} refers to an unknown field "${key}"`);
    else if (DECORATIVE_TYPES.includes(target.type)) add(path, `${what} refers to "${key}", which has no answer`);
    return target;
  };
  const checkCondition = (path: string, c: Condition | undefined, what: string) => {
    if (!c) return;
    if (depthOf(c) > LIMITS.conditionDepth) add(path, `${what} is nested too deeply (max ${LIMITS.conditionDepth})`);
    if (clausesOf(c) > LIMITS.conditionClauses) add(path, `${what} has too many clauses (max ${LIMITS.conditionClauses})`);
    for (const k of conditionRefs(c)) {
      const t = refOk(path, k, what);
      if (t?.type === 'repeater') add(path, `${what} cannot read the repeating group "${k}"`);
    }
  };

  schema.pages.forEach((p, pi) => {
    checkCondition(`pages.${pi}.visibleWhen`, p.visibleWhen, `Page "${p.title}" condition`);
    p.sections.forEach((s, si) => checkCondition(`pages.${pi}.sections.${si}.visibleWhen`, s.visibleWhen, 'Section condition'));
  });

  const checkField = (f: FieldDef, path: string, inRepeater: boolean) => {
    const name = `"${f.label || f.key}"`;
    if (!f.label && !DECORATIVE_TYPES.includes(f.type)) add(`${path}.label`, `Field ${f.key} needs a label`);
    if (inRepeater && !REPEATER_CHILD_TYPES.includes(f.type)) add(`${path}.type`, `${name}: type ${f.type} is not allowed in a repeating group`);
    if (CHOICE_TYPES.includes(f.type)) {
      if (f.optionsSource) {
        const list = envr.masterLists.get(f.optionsSource.listId);
        if (!list) add(`${path}.optionsSource`, `${name}: the master list does not exist`);
        else if (!list.active) add(`${path}.optionsSource`, `${name}: the master list is inactive`);
        if (f.optionsSource.parentField) {
          const parent = inRepeater ? undefined : refOk(`${path}.optionsSource.parentField`, f.optionsSource.parentField, `${name} parent`);
          if (inRepeater) add(`${path}.optionsSource`, `${name}: dependent choices are not available in a repeating group`);
          else if (parent && !['select', 'radio'].includes(parent.type)) add(`${path}.optionsSource.parentField`, `${name}: the parent must be a dropdown or radio field`);
          else if (parent && (order.get(parent.key) ?? 0) > (order.get(f.key) ?? 0)) add(`${path}.optionsSource.parentField`, `${name}: the parent field must come before it`);
        }
      } else {
        const opts = f.options ?? [];
        if (!opts.length) add(`${path}.options`, `${name}: add at least one option or choose a master list`);
        const values = new Set<string>();
        for (const o of opts) {
          if (values.has(o.value)) add(`${path}.options`, `${name}: duplicate option value "${o.value}"`);
          values.add(o.value);
        }
        if (opts.length && !opts.some((o) => o.active !== false)) add(`${path}.options`, `${name}: every option is inactive`);
      }
    } else if (f.options?.length || f.optionsSource) add(`${path}.options`, `${name}: options are only for choice fields`);
    const v = f.validation ?? {};
    if (v.pattern) {
      const problem = patternProblem(v.pattern);
      if (problem) add(`${path}.validation.pattern`, `${name}: ${problem}`);
    }
    if (v.minLength !== undefined && v.maxLength !== undefined && v.minLength > v.maxLength) add(`${path}.validation`, `${name}: minimum length is above the maximum`);
    /* A phone number has 7 to 15 digits: limits outside that can never be met. */
    if (f.type === 'phone' && ((v.minLength ?? 7) > 15 || (v.maxLength ?? 15) < 7)) add(`${path}.validation`, `${name}: a phone number has 7 to 15 digits`);
    if (v.min !== undefined && v.max !== undefined && v.min > v.max) add(`${path}.validation`, `${name}: minimum is above the maximum`);
    if (v.minDate && v.maxDate && v.minDate > v.maxDate) add(`${path}.validation`, `${name}: earliest date is after the latest date`);
    if (v.minAge !== undefined && v.maxAge !== undefined && v.minAge > v.maxAge) add(`${path}.validation`, `${name}: minimum age is above the maximum`);
    if (v.minSelected !== undefined && v.maxSelected !== undefined && v.minSelected > v.maxSelected) add(`${path}.validation`, `${name}: minimum choices are above the maximum`);
    if (v.unique && (inRepeater || !['text', 'email', 'phone', 'number', 'url'].includes(f.type))) add(`${path}.validation.unique`, `${name}: uniqueness is available for text, e-mail, phone, number and URL fields`);
    if (FILE_TYPES.includes(f.type) && v.fileTypes && f.type !== 'file' && v.fileTypes.some((t) => !['jpg', 'png', 'webp'].includes(t)))
      add(`${path}.validation.fileTypes`, `${name}: an image field accepts JPG, PNG and WEBP only`);
    for (const c of v.compare ?? []) {
      if (inRepeater) add(`${path}.validation.compare`, `${name}: comparisons are not available in a repeating group`);
      else refOk(`${path}.validation.compare`, c.field, `${name} comparison`);
    }
    if (!inRepeater) {
      checkCondition(`${path}.visibleWhen`, f.visibleWhen, `${name} visibility`);
      checkCondition(`${path}.requiredWhen`, f.requiredWhen, `${name} requirement`);
    } else if (f.visibleWhen || f.requiredWhen) add(path, `${name}: conditions are not available inside a repeating group`);
    if (f.type === 'calculated') {
      if (!f.calc) add(`${path}.calc`, `${name}: choose what it calculates`);
      else {
        if (calcDepth(f.calc) > LIMITS.calcDepth) add(`${path}.calc`, `${name}: the calculation is nested too deeply`);
        for (const k of calcRefs(f.calc)) refOk(`${path}.calc`, k, `${name} calculation`);
      }
    } else if (f.calc) add(`${path}.calc`, `${name}: only calculated fields have a calculation`);
    if (f.type === 'location') {
      const levels = f.location?.levels ?? [];
      if (!levels.length) add(`${path}.location`, `${name}: add the levels of the location`);
      levels.forEach((l, i) => {
        const list = envr.masterLists.get(l.listId);
        if (!list) add(`${path}.location.levels.${i}`, `${name}: the master list of "${l.label}" does not exist`);
        else if (i > 0 && list.parentListId !== levels[i - 1]!.listId)
          add(`${path}.location.levels.${i}`, `${name}: "${l.label}" must be the child list of "${levels[i - 1]!.label}"`);
      });
    }
    if (f.type === 'repeater') {
      const children = f.repeater?.fields ?? [];
      if (!children.length) add(`${path}.repeater`, `${name}: add the fields of the repeating group`);
      const keys = new Set<string>();
      children.forEach((c, i) => {
        if (keys.has(c.key)) add(`${path}.repeater.fields.${i}`, `${name}: duplicate key ${c.key}`);
        keys.add(c.key);
        checkField(c, `${path}.repeater.fields.${i}`, true);
      });
      if (f.repeater?.minItems !== undefined && f.repeater.maxItems !== undefined && f.repeater.minItems > f.repeater.maxItems)
        add(`${path}.repeater`, `${name}: minimum entries are above the maximum`);
    } else if (f.repeater) add(`${path}.repeater`, `${name}: only repeating groups have fields of their own`);
    if (['heading', 'paragraph'].includes(f.type) && !f.content && !f.label) add(path, `${name}: add the text to show`);
    const before = envr.publishedKeys.get(f.key);
    if (!inRepeater && before && before !== f.type)
      add(`${path}.type`, `${name}: the key "${f.key}" was a ${before} field in a published version; use a new key for another type`);
  };

  located.forEach(({ field }) => checkField(field, `fields.${field.key}`, false));
  for (const rule of schema.eligibility ?? []) checkCondition(`eligibility.${rule.id}`, rule.when, 'Eligibility rule');

  /* Cycles: a field depends on what its visibility, requirement, calculation and parent read, and on its page/section. */
  const deps = new Map<string, Set<string>>();
  for (const { field, page, section } of located) {
    const d = new Set<string>();
    conditionRefs(field.visibleWhen, d);
    conditionRefs(field.requiredWhen, d);
    conditionRefs(page.visibleWhen, d);
    conditionRefs(section.visibleWhen, d);
    if (field.calc) calcRefs(field.calc, d);
    if (field.optionsSource?.parentField) d.add(field.optionsSource.parentField);
    deps.set(field.key, d);
  }
  const state = new Map<string, 1 | 2>();
  const cyclic = new Set<string>();
  const visit = (k: string, trail: string[]) => {
    if (state.get(k) === 2) return;
    if (state.get(k) === 1) {
      const loop = trail.slice(trail.indexOf(k));
      const key = [...loop].sort().join('>');
      if (!cyclic.has(key)) {
        cyclic.add(key);
        add(`fields.${k}`, `Circular dependency: ${[...loop, k].join(' → ')}`);
      }
      return;
    }
    state.set(k, 1);
    for (const d of deps.get(k) ?? []) if (deps.has(d)) visit(d, [...trail, k]);
    state.set(k, 2);
  };
  for (const k of deps.keys()) visit(k, []);
  return issues;
}

/* The master lists a schema refers to (for loading their items). */
export function masterListIds(schema: FormSchema): string[] {
  const out = new Set<string>();
  for (const { field } of locatedFields(schema)) {
    if (field.optionsSource?.listId) out.add(field.optionsSource.listId);
    for (const l of field.location?.levels ?? []) out.add(l.listId);
    for (const c of field.repeater?.fields ?? []) if (c.optionsSource?.listId) out.add(c.optionsSource.listId);
  }
  return [...out];
}

/* An empty schema for a new form. */
export const emptySchema = (): FormSchema => ({
  schemaVersion: SCHEMA_VERSION,
  pages: [
    {
      id: 'page_1',
      title: 'Details',
      sections: [
        {
          id: 'section_1',
          fields: [
            { id: 'f_name', key: 'full_name', type: 'text', label: 'Full name', required: true, validation: { maxLength: 150 }, flags: { listable: true } },
            { id: 'f_email', key: 'email', type: 'email', label: 'Email address', required: true, flags: { listable: true } },
          ],
        },
      ],
    },
  ],
});
