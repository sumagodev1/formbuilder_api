import { z } from 'zod';
import { one, rows, type Db } from '../db/pool';
import { AppError } from '../http/errors';
import { content } from '../lib/text';

/*
 * The People fields: what the Super Admin filters, shows and exports in People. Each one reads one or more form fields
 * (its sources, by answer key: "city" in one project and "current_city" in another can be one City), in order: the first
 * that has an answer wins. They are chosen in People settings; until then, and for any form field no People field uses
 * (when automatic fields are on), they are made from the fields the forms have. Nothing about projects or answers is
 * hard-coded: only the five core fields every applicant has (name, mobile, e-mail, city, state), whose sources are
 * guessed from the forms until the Super Admin sets them.
 */

export const PEOPLE_FIELD_TYPES = ['text', 'number', 'date', 'choice', 'boolean'] as const;
export type PeopleFieldType = (typeof PEOPLE_FIELD_TYPES)[number];
export const CORE_FIELDS = ['name', 'mobile', 'email', 'city', 'state'] as const;
export type CoreField = (typeof CORE_FIELDS)[number];
const CORE_LABELS: Record<CoreField, string> = { name: 'Full name', mobile: 'Mobile number', email: 'Email address', city: 'City', state: 'State' };
/* Identity fields are text: they are matched and searched as typed. */
const TEXT_ONLY: readonly string[] = ['name', 'mobile', 'email'];

export interface PeopleField {
  id: string;
  label: string;
  type: PeopleFieldType;
  /* Answer keys of form fields, first answered wins. */
  sources: string[];
  /* Offered in the filter builder. */
  filter: boolean;
  /* A quick filter above the list. */
  quick: boolean;
  /* A column of the list unless the Super Admin hides it. */
  column: boolean;
  core?: CoreField;
  /* Not saved: made from a form field no saved People field uses. */
  auto?: boolean;
  /* One of its form fields is marked sensitive (shown in full to Super Admins, as chosen). */
  sensitive?: boolean;
}

/* Form field types without a value to filter by (files are shown in the profile). */
const SKIPPED_TYPES = ['heading', 'paragraph', 'divider', 'file', 'image', 'signature', 'repeater', 'generated_id'];

export function peopleTypeOf(formType: string): PeopleFieldType {
  if (['number', 'rating', 'calculated'].includes(formType)) return 'number';
  if (['date', 'datetime'].includes(formType)) return 'date';
  if (['select', 'radio', 'checkboxes', 'multiselect', 'location'].includes(formType)) return 'choice';
  if (formType === 'checkbox') return 'boolean';
  return 'text';
}

/* --------------------------------------------------------------------------------------------------- discovery */

export interface FormFieldInfo {
  key: string;
  label: string;
  /* Every label it has, most used first. */
  labels: string[];
  /* The form field types, most used first. */
  types: string[];
  type: PeopleFieldType;
  sensitive: boolean;
  forms: number;
  projects: { id: string; name: string }[];
}

/* Every form field applicants answer: those of published versions and of versions with submitted applications. */
export async function discoverFields(db: Db): Promise<FormFieldInfo[]> {
  const found = await rows<{ key: string; type: string; label: string; form_id: string; project_id: string; project_name: string; sensitive: boolean; n: number }>(
    `WITH used AS (SELECT DISTINCT version_id FROM applications WHERE status = 'SUBMITTED'
                   UNION SELECT id FROM form_versions WHERE status = 'PUBLISHED')
     SELECT ff.key, ff.type, ff.label, ff.form_id, ff.project_id, p.name AS project_name, bool_or(ff.is_sensitive) AS sensitive, count(*)::int AS n
     FROM form_fields ff JOIN used u ON u.version_id = ff.version_id JOIN projects p ON p.id = ff.project_id
     WHERE ff.type <> ALL($1::text[])
     GROUP BY ff.key, ff.type, ff.label, ff.form_id, ff.project_id, p.name`,
    [SKIPPED_TYPES],
    db,
  );
  const byKey = new Map<string, { labels: Map<string, number>; types: Map<string, number>; forms: Set<string>; projects: Map<string, string>; sensitive: boolean }>();
  for (const f of found) {
    const e = byKey.get(f.key) ?? { labels: new Map(), types: new Map(), forms: new Set(), projects: new Map(), sensitive: false };
    e.labels.set(f.label, (e.labels.get(f.label) ?? 0) + f.n);
    e.types.set(f.type, (e.types.get(f.type) ?? 0) + f.n);
    e.forms.add(f.form_id);
    e.projects.set(f.project_id, f.project_name);
    e.sensitive ||= f.sensitive;
    byKey.set(f.key, e);
  }
  const ranked = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  return [...byKey.entries()]
    .map(([key, e]) => {
      const types = ranked(e.types);
      return {
        key,
        label: ranked(e.labels)[0]!,
        labels: ranked(e.labels),
        types,
        type: peopleTypeOf(types[0]!),
        sensitive: e.sensitive,
        forms: e.forms.size,
        projects: [...e.projects.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

/* ------------------------------------------------------------------------------------------------------ defaults */

const NAME_KEY = /^(full_?name|name|applicant_?name|candidate_?name|student_?name|your_?name|name_of_(the_)?(applicant|candidate|student))$/;
const NAME_LABEL = /^(full name|name|applicant'?s? name|candidate'?s? name|student'?s? name|your name|name of (the )?(applicant|candidate|student))$/i;
const MOBILE_KEY = /(^|_)(mobile|phone|contact_?(no|number)|whatsapp)(_|$)/;
const word = (w: string) => ({ key: new RegExp(`(^|_)${w}(_|$)`), label: new RegExp(`\\b${w}\\b`, 'i') });
const CITY = word('city');
const STATE = word('state');

/* Which form fields are probably the five core fields. */
function guessSources(core: CoreField, fields: FormFieldInfo[]): string[] {
  const keys = (test: (f: FormFieldInfo) => boolean) => fields.filter(test).sort((a, b) => b.forms - a.forms).map((f) => f.key);
  switch (core) {
    case 'name':
      return keys((f) => f.type === 'text' && (NAME_KEY.test(f.key) || NAME_LABEL.test(f.label.trim())));
    case 'email':
      return keys((f) => f.types.includes('email'));
    case 'mobile':
      return keys((f) => f.types.includes('phone') || (f.type === 'text' && MOBILE_KEY.test(f.key)));
    case 'city':
      return keys((f) => CITY.key.test(f.key) || CITY.label.test(f.label));
    case 'state':
      return keys((f) => !CITY.key.test(f.key) && (STATE.key.test(f.key) || STATE.label.test(f.label)));
  }
}

export function defaultCore(fields: FormFieldInfo[]): PeopleField[] {
  return CORE_FIELDS.map((core) => {
    const sources = guessSources(core, fields).slice(0, 20);
    const choice = !TEXT_ONLY.includes(core) && sources.length > 0 && sources.every((k) => fields.find((f) => f.key === k)?.type === 'choice');
    return {
      id: core,
      label: CORE_LABELS[core],
      type: choice ? 'choice' : 'text',
      sources,
      filter: true,
      quick: core === 'city' || core === 'state',
      column: true,
      core,
    };
  });
}

const autoField = (f: FormFieldInfo): PeopleField => ({
  id: `f_${f.key}`.slice(0, 80),
  label: f.label.slice(0, 80),
  type: f.type,
  sources: [f.key],
  filter: true,
  quick: false,
  column: false,
  auto: true,
});

/* ------------------------------------------------------------------------------------------------------ settings */

export interface PeopleSettings {
  fields: PeopleField[];
  autoFields: boolean;
  saved: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  discovered: FormFieldInfo[];
}

export async function peopleSettings(db: Db): Promise<PeopleSettings> {
  const [stored, discovered] = await Promise.all([
    one<{ fields: PeopleField[]; auto_fields: boolean; updated_at: string; updated_by: string | null }>(
      `SELECT s.fields, s.auto_fields, s.updated_at, pa.name AS updated_by FROM people_settings s LEFT JOIN platform_admins pa ON pa.id = s.updated_by`,
      [],
      db,
    ),
    discoverFields(db),
  ]);
  const fields: PeopleField[] = stored ? stored.fields.map((f) => ({ ...f, auto: undefined })) : defaultCore(discovered);
  const autoFields = stored?.auto_fields ?? true;
  if (autoFields) {
    const used = new Set(fields.flatMap((f) => f.sources));
    const ids = new Set(fields.map((f) => f.id));
    for (const d of discovered) if (!used.has(d.key) && !ids.has(`f_${d.key}`.slice(0, 80))) fields.push(autoField(d));
  }
  const info = new Map(discovered.map((d) => [d.key, d]));
  for (const f of fields) f.sensitive = f.sources.some((k) => info.get(k)?.sensitive);
  return { fields, autoFields, saved: !!stored, updatedAt: stored?.updated_at ?? null, updatedBy: stored?.updated_by ?? null, discovered };
}

const FIELD_ID = /^[a-z][a-z0-9_]{0,79}$/;
export const ANSWER_KEY = /^[a-z][a-z0-9_]{0,59}$/;

export const settingsBody = z
  .object({
    autoFields: z.boolean(),
    fields: z
      .array(
        z
          .object({
            id: z.string().regex(FIELD_ID, 'Use lower-case letters, digits and _ (starting with a letter)'),
            label: content('Label', 80, 1),
            type: z.enum(PEOPLE_FIELD_TYPES),
            sources: z.array(z.string().regex(ANSWER_KEY, 'Not a form field key')).max(20).default([]),
            filter: z.boolean(),
            quick: z.boolean(),
            column: z.boolean(),
          })
          .strip(),
      )
      .min(CORE_FIELDS.length)
      .max(300),
  })
  .strict()
  .superRefine((v, ctx) => {
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const ids = new Map<string, number>();
    const labels = new Map<string, number>();
    const sources = new Map<string, string>();
    v.fields.forEach((f, i) => {
      if (ids.has(f.id)) fail(['fields', i, 'id'], 'Two fields have the same id');
      ids.set(f.id, i);
      const l = f.label.toLowerCase();
      if (labels.has(l)) fail(['fields', i, 'label'], `Another field is already called “${f.label}”`);
      labels.set(l, i);
      if (TEXT_ONLY.includes(f.id) && f.type !== 'text') fail(['fields', i, 'type'], `${f.label} is matched as text: its type cannot change`);
      if (!CORE_FIELDS.includes(f.id as CoreField) && f.sources.length === 0) fail(['fields', i, 'sources'], `${f.label}: choose at least one form field`);
      if (f.quick && !f.filter) fail(['fields', i, 'quick'], `${f.label}: a quick filter must also be a filter`);
      f.sources.forEach((k, j) => {
        const other = sources.get(k);
        if (other !== undefined) fail(['fields', i, 'sources', j], `The form field “${k}” is already used by ${other}`);
        sources.set(k, f.label);
      });
    });
    for (const core of CORE_FIELDS) if (!ids.has(core)) fail(['fields'], `${CORE_LABELS[core]} cannot be removed`);
  });

export async function saveSettings(db: Db, body: z.infer<typeof settingsBody>, adminId: string): Promise<void> {
  const fields = body.fields.map((f) => ({
    id: f.id,
    label: f.label,
    type: f.type,
    sources: f.sources,
    filter: f.filter,
    quick: f.quick,
    column: f.column,
    ...(CORE_FIELDS.includes(f.id as CoreField) ? { core: f.id } : {}),
  }));
  await db.query(
    `INSERT INTO people_settings (id, fields, auto_fields, updated_by, updated_at) VALUES (true, $1, $2, $3, now())
     ON CONFLICT (id) DO UPDATE SET fields = EXCLUDED.fields, auto_fields = EXCLUDED.auto_fields, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [JSON.stringify(fields), body.autoFields, adminId],
  );
}

/* ---------------------------------------------------------------------------------------------------------- SQL */

/* An answer key as an SQL literal (keys are checked when saved; anything else is dropped). */
const lit = (key: string) => `'${key.replace(/[^a-z0-9_]/g, '')}'`;

/*
 * The text of one answer of application `a`: its label as submitted (choices, locations), the answer itself, the items
 * of a list joined with ", ". An empty answer is NULL.
 */
function answerText(key: string): string {
  const k = lit(key);
  return `nullif(btrim(coalesce(a.answer_labels ->> ${k}, CASE jsonb_typeof(a.answers -> ${k})
      WHEN 'array' THEN (SELECT string_agg(item.v, ', ') FROM jsonb_array_elements_text(a.answers -> ${k}) AS item(v))
      WHEN 'object' THEN NULL ELSE a.answers ->> ${k} END)), '')`;
}

/* The value of a People field as text, for application `a` (candidate `c`, person `pe`). */
export function fieldText(f: Pick<PeopleField, 'id' | 'sources'>): string {
  /* The applicant's account (when the form has sign-in) and the person complete what the answers leave out. */
  const answers = f.sources.map(answerText);
  const parts =
    f.id === 'name' ? [...answers, 'c.name', 'pe.name'] : f.id === 'email' ? ['c.email', ...answers, 'pe.email'] : f.id === 'mobile' ? ['c.mobile', ...answers, 'pe.mobile'] : answers;
  return parts.length === 0 ? 'NULL::text' : parts.length === 1 ? parts[0]! : `coalesce(${parts.join(', ')})`;
}

/* Whether one of the answers is a list (its text is "A, B, C"). */
export function isListSql(f: Pick<PeopleField, 'sources'>): string {
  return f.sources.length ? `(${f.sources.map((k) => `jsonb_typeof(a.answers -> ${lit(k)}) = 'array'`).join(' OR ')})` : 'false';
}

/* -------------------------------------------------------------------------------------------- system fields */

/* Fields of every application, not of the forms. */
export const SYSTEM_FIELDS = [
  { id: '@project', label: 'Project', type: 'choice' as const },
  { id: '@status', label: 'Application status', type: 'choice' as const },
  { id: '@date', label: 'Application date', type: 'date' as const },
  { id: '@form', label: 'Form', type: 'text' as const },
  { id: '@number', label: 'Application number', type: 'text' as const },
  { id: '@code', label: 'Person ID', type: 'text' as const },
];
export type SystemFieldId = (typeof SYSTEM_FIELDS)[number]['id'];

export function systemText(id: string): string | null {
  switch (id) {
    case '@project':
      return 'pr.name';
    case '@status':
      return `coalesce(a.review_status, 'New')`;
    case '@date':
      return `to_char(a.submitted_at AT TIME ZONE f.timezone, 'YYYY-MM-DD')`;
    case '@form':
      return 'f.name';
    case '@number':
      return 'a.application_number';
    case '@code':
      return 'pe.code';
    default:
      return null;
  }
}

export function fieldById(fields: PeopleField[], id: string): PeopleField {
  const f = fields.find((x) => x.id === id);
  if (!f) throw AppError.validation([{ field: 'fields', message: `There is no People field “${id}”. It may have been removed in People settings.` }]);
  return f;
}
