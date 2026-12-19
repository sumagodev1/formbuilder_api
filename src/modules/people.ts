import { z } from 'zod';
import { Where } from '../applications/query';
import { one, rows, type Db } from '../db/pool';
import type { FieldDef, FormSchema } from '../engine';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, custom, ok } from '../http/respond';
import { contains, offset, pageMeta } from '../lib/paging';
import { FILE_FORMATS } from '../lib/table-file';
import { hasControlChars, idParams, text, uuid } from '../lib/text';
import { signFileLink } from '../lib/tokens';
import { toCsv, toXlsx } from '../lib/xlsx';
import {
  CORE_FIELDS,
  fieldText,
  isListSql,
  peopleSettings,
  saveSettings,
  settingsBody,
  SYSTEM_FIELDS,
  systemText,
  type PeopleField,
  type PeopleFieldType,
} from '../people/fields';
import { identityOfApplication, linkPending, lockIdentity, normalMobile, pendingCount, refreshPerson } from '../people/identity';
import { audit, platformActor } from '../services/audit';
import { DEFAULT_STATUSES } from './applications';
import { optionalRichText } from '../lib/rich-html';

/*
 * People (Super Admin): every applicant of every project in one place. A person is linked to their submitted
 * applications (people/identity.ts); what is listed, filtered, sorted and exported are the applications' own answers,
 * read through the People fields of People settings (people/fields.ts), so a new form field is a new filter without a
 * change here. Filtering, sorting, paging and exports are done here, never in the browser. Applications in a project's
 * trash are left out until restored.
 */
export const peopleApi = new Api('People');
const api = peopleApi;

/* --------------------------------------------------------------------------------------------------- conditions */

const OPS = ['contains', 'notContains', 'equals', 'startsWith', 'empty', 'notEmpty', 'eq', 'gt', 'lt', 'between', 'on', 'before', 'after', 'is', 'isNot', 'anyOf', 'yes', 'no'] as const;
type Op = (typeof OPS)[number];

/* The conditions each kind of field offers. */
export const OPERATORS: Record<PeopleFieldType, Op[]> = {
  text: ['contains', 'notContains', 'equals', 'startsWith', 'empty', 'notEmpty', 'anyOf'],
  number: ['eq', 'gt', 'lt', 'between', 'empty', 'notEmpty'],
  date: ['on', 'before', 'after', 'between', 'empty', 'notEmpty'],
  choice: ['is', 'isNot', 'anyOf', 'empty', 'notEmpty'],
  boolean: ['yes', 'no'],
};

const scalar = z.union([z.string().max(200), z.number().finite()]);
const condition = z
  .object({
    field: z.string().min(1).max(81),
    op: z.enum(OPS),
    value: z.union([scalar, z.array(scalar).max(200)]).optional(),
  })
  .strict();
type Condition = z.infer<typeof condition>;

const searchText = z
  .string()
  .trim()
  .max(100, 'Search must be at most 100 characters')
  .refine((v) => !hasControlChars(v), 'Search contains characters that cannot be searched');

const criteriaShape = {
  /* None: every project. */
  projects: z.array(uuid('Project')).max(500).default([]),
  search: searchText.optional(),
  /* Quick filters: every one must match. */
  quick: z.array(condition).max(40).default([]),
  /* The filter builder: all of them, or any of them (`match`). */
  conditions: z.array(condition).max(40).default([]),
  match: z.enum(['all', 'any']).default('all'),
  /* Only people who may be someone else too. */
  duplicates: z.boolean().default(false),
  /* One row per person (their newest matching application), or one per application. */
  rows: z.enum(['people', 'applications']).default('people'),
};
const criteria = z.object(criteriaShape).strict();
type Criteria = z.infer<typeof criteria>;
const columnIds = z.array(z.string().min(1).max(81)).max(150);
const sorting = {
  sortBy: z.string().min(1).max(81).default('@date'),
  sortOrder: z
    .enum(['ASC', 'DESC', 'asc', 'desc'])
    .default('DESC')
    .transform((v) => v.toUpperCase() as 'ASC' | 'DESC'),
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const startsWith = (v: string) => `${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/* Whether `v` is one item of the list text `t` ("A, B, C"), case ignored. */
const inList = (t: string, v: string) => `position(', ' || lower(${v}) || ', ' IN ', ' || lower(${t}) || ', ') > 0`;
const YES = `('true', 'yes', 'y', '1')`;
const numberOf = (t: string) => `(CASE WHEN ${t} ~ '^-?[0-9]+([.][0-9]+)?$' THEN (${t})::numeric END)`;
const dayOf = (t: string) => `(CASE WHEN ${t} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(${t}, 10) END)`;

function conditionSql(fields: PeopleField[], c: Condition, path: string, p: (v: unknown) => string): string {
  const bad = (message: string): never => {
    throw AppError.validation([{ field: path, message }], message);
  };
  const sys = SYSTEM_FIELDS.find((s) => s.id === c.field);
  let label: string;
  let type: PeopleFieldType;
  let t: string;
  let list = 'false';
  let mobile = false;
  if (sys) {
    label = sys.label;
    type = sys.type;
    t = systemText(sys.id)!;
  } else {
    const f = fields.find((x) => x.id === c.field) ?? bad(`There is no People field “${c.field}”. It may have been removed in People settings.`);
    if (!f.filter) bad(`“${f.label}” is not a filter. Turn it on in People settings.`);
    label = f.label;
    type = f.type;
    t = fieldText(f);
    list = isListSql(f);
    mobile = f.id === 'mobile';
  }
  if (!OPERATORS[type].includes(c.op)) bad(`“${label}” cannot use this condition`);
  const values = (Array.isArray(c.value) ? c.value : c.value === undefined ? [] : [c.value]).map((v) => String(v).trim()).filter(Boolean);
  const need = (n: number) => {
    if (values.length < n) bad(n === 2 ? `“${label}”: enter both values` : `“${label}”: enter a value`);
  };
  const num = (v: string) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : bad(`“${label}”: enter a number`);
  };
  const day = (v: string) => (isDay(v) ? v : bad(`“${label}”: enter a date (YYYY-MM-DD)`));

  if (c.field === '@project' && ['is', 'isNot', 'anyOf'].includes(c.op)) {
    need(1);
    if (!values.every((v) => UUID.test(v))) bad('Choose a project');
    const ids = p(c.op === 'anyOf' ? values : values.slice(0, 1));
    return c.op === 'isNot' ? `a.project_id <> ALL(${ids}::uuid[])` : `a.project_id = ANY(${ids}::uuid[])`;
  }
  switch (c.op) {
    case 'empty':
      return `${t} IS NULL`;
    case 'notEmpty':
      return `${t} IS NOT NULL`;
    case 'contains': {
      need(1);
      const digits = values[0]!.replace(/[\s()+-]/g, '');
      if (mobile && /^\d{3,}$/.test(digits)) return `regexp_replace(coalesce(${t}, ''), '[^0-9]', '', 'g') LIKE ${p(contains(digits))}`;
      return `${t} ILIKE ${p(contains(values[0]!))}`;
    }
    case 'notContains':
      need(1);
      return `NOT coalesce(${t} ILIKE ${p(contains(values[0]!))}, false)`;
    case 'equals': {
      need(1);
      const m = mobile ? normalMobile(values[0]) : null;
      /* A mobile number is the same however it is written (+91, spaces, a leading 0). */
      if (m) return `(${t} IS NOT NULL AND regexp_replace(${t}, '[^0-9]', '', 'g') LIKE ${p(`%${m}`)})`;
      return `lower(${t}) = lower(${p(values[0])})`;
    }
    case 'startsWith':
      need(1);
      return `${t} ILIKE ${p(startsWith(values[0]!))}`;
    case 'anyOf': {
      need(1);
      const vs = p(values);
      const exact = `lower(${t}) = ANY(SELECT lower(wanted.w) FROM unnest(${vs}::text[]) AS wanted(w))`;
      return type === 'choice' ? `(${exact} OR (${list} AND EXISTS (SELECT 1 FROM unnest(${vs}::text[]) AS wanted(w) WHERE ${inList(t, 'wanted.w')})))` : exact;
    }
    case 'is':
    case 'isNot': {
      need(1);
      const v = p(values[0]);
      const is = `(lower(${t}) = lower(${v}) OR (${list} AND ${inList(t, v)}))`;
      return c.op === 'is' ? is : `NOT coalesce(${is}, false)`;
    }
    case 'eq':
    case 'gt':
    case 'lt':
      need(1);
      return `${numberOf(t)} ${c.op === 'eq' ? '=' : c.op === 'gt' ? '>' : '<'} ${p(num(values[0]!))}::numeric`;
    case 'on':
    case 'before':
    case 'after':
      need(1);
      return `${dayOf(t)} ${c.op === 'on' ? '=' : c.op === 'before' ? '<' : '>'} ${p(day(values[0]!))}::text`;
    case 'between': {
      need(2);
      if (type === 'number') {
        const [a, b] = [num(values[0]!), num(values[1]!)].sort((x, y) => x - y);
        return `${numberOf(t)} BETWEEN ${p(a)}::numeric AND ${p(b)}::numeric`;
      }
      const [a, b] = [day(values[0]!), day(values[1]!)].sort();
      return `${dayOf(t)} BETWEEN ${p(a)}::text AND ${p(b)}::text`;
    }
    case 'yes':
      return `coalesce(lower(${t}) IN ${YES}, false)`;
    case 'no':
      return `NOT coalesce(lower(${t}) IN ${YES}, false)`;
  }
}

/* ------------------------------------------------------------------------------------------------------- query */

const JOINS = `JOIN people pe ON pe.id = pa.person_id
  JOIN applications a ON a.id = pa.application_id AND a.status = 'SUBMITTED' AND a.deleted_at IS NULL
  JOIN projects pr ON pr.id = a.project_id
  JOIN forms f ON f.id = a.form_id
  LEFT JOIN candidates c ON c.id = a.candidate_id`;
const FROM = `FROM person_applications pa ${JOINS}`;

/* People who share an e-mail or a mobile number with someone not marked as a different person. */
const duplicateOf = (p: string) => `EXISTS (SELECT 1 FROM people o WHERE o.id <> ${p}.id
  AND ((${p}.email IS NOT NULL AND o.email = ${p}.email) OR (${p}.mobile IS NOT NULL AND o.mobile = ${p}.mobile))
  AND NOT EXISTS (SELECT 1 FROM people_distinct d WHERE d.person_a = least(${p}.id, o.id) AND d.person_b = greatest(${p}.id, o.id)))`;

function searchSql(fields: PeopleField[], search: string, p: (v: unknown) => string): string {
  const q = p(contains(search));
  const core = fields.filter((f) => (CORE_FIELDS as readonly string[]).includes(f.id));
  const parts = [`pe.code ILIKE ${q}`, `a.application_number ILIKE ${q}`, `pr.name ILIKE ${q}`, ...core.map((f) => `${fieldText(f)} ILIKE ${q}`)];
  const digits = search.replace(/[\s()+-]/g, '');
  if (/^\d{4,}$/.test(digits)) parts.push(`pe.mobile LIKE ${p(contains(normalMobile(digits) ?? digits))}`);
  return `(${parts.join(' OR ')})`;
}

function whereOf(fields: PeopleField[], c: Criteria): Where {
  const w = new Where();
  if (c.projects.length) w.add((p) => `a.project_id = ANY(${p(c.projects)}::uuid[])`);
  if (c.search) w.add((p) => searchSql(fields, c.search!, p));
  if (c.duplicates) w.add(() => duplicateOf('pe'));
  c.quick.forEach((q, i) => w.add((p) => conditionSql(fields, q, `quick.${i}`, p)));
  if (c.conditions.length)
    w.add((p) => `(${c.conditions.map((x, i) => conditionSql(fields, x, `conditions.${i}`, p)).join(c.match === 'all' ? ' AND ' : ' OR ')})`);
  return w;
}

const safeId = (id: string) => id.replace(/[^a-z0-9_]/g, '');

/* The values of the chosen People fields, as one JSON object per row. */
function valuesSql(fields: PeopleField[], ids: string[]): string {
  const chosen = [...new Set(ids)].map((id) => fields.find((f) => f.id === id)).filter((f): f is PeopleField => !!f);
  if (!chosen.length) return `'{}'::jsonb`;
  const chunks: string[] = [];
  for (let i = 0; i < chosen.length; i += 40)
    chunks.push(`jsonb_build_object(${chosen.slice(i, i + 40).map((f) => `'${safeId(f.id)}', ${fieldText(f)}`).join(', ')})`);
  return chunks.join(' || ');
}

function sortSql(fields: PeopleField[], by: string): string {
  switch (by) {
    case '@date':
      return 'a.submitted_at';
    case '@code':
      return 'pe.code';
    case '@number':
      return 'a.application_number';
    case '@project':
      return 'lower(pr.name)';
    case '@form':
      return 'lower(f.name)';
    case '@status':
      return `lower(coalesce(a.review_status, 'New'))`;
  }
  const f = fields.find((x) => x.id === by);
  if (!f) throw AppError.validation([{ field: 'sortBy', message: 'You cannot sort by this column' }]);
  const t = fieldText(f);
  return f.type === 'number' ? numberOf(t) : f.type === 'date' ? dayOf(t) : `lower(${t})`;
}

interface PersonRow {
  rn: number;
  matched: number;
  person_id: string;
  code: string;
  application_id: string;
  application_number: string;
  submitted_at: string;
  submitted_local: string;
  review_status: string | null;
  project_id: string;
  project_name: string;
  project_code: string | null;
  project_status: string;
  form_id: string;
  form_name: string;
  applications: number;
  values: Record<string, string | null>;
}

const ROW_COLUMNS = (fields: PeopleField[], columns: string[]) => `pe.id AS person_id, pe.code, a.id AS application_id, a.application_number, a.submitted_at,
  to_char(a.submitted_at AT TIME ZONE f.timezone, 'YYYY-MM-DD HH24:MI') AS submitted_local, a.review_status,
  pr.id AS project_id, pr.name AS project_name, pr.code AS project_code, pr.status AS project_status, f.id AS form_id, f.name AS form_name,
  (SELECT count(*)::int FROM person_applications x JOIN applications y ON y.id = x.application_id AND y.status = 'SUBMITTED' AND y.deleted_at IS NULL
   WHERE x.person_id = pe.id) AS applications,
  ${valuesSql(fields, columns)} AS values`;

async function fetchRows(
  db: Db,
  fields: PeopleField[],
  c: Criteria,
  sort: { sortBy: string; sortOrder: 'ASC' | 'DESC' },
  columns: string[],
  page: { limit: number; offset: number },
): Promise<PersonRow[]> {
  const w = whereOf(fields, c);
  const distinct = c.rows === 'people';
  const n = w.params.length;
  const matching = (select: string) => `SELECT ${distinct ? 'DISTINCT ON (pa.person_id)' : ''} ${select}, a.submitted_at AS at_, a.id AS id_,
       ${sortSql(fields, sort.sortBy)} AS sort_key, count(*) OVER (PARTITION BY pa.person_id)::int AS matched
     ${FROM} WHERE ${w.sql}
     ${distinct ? 'ORDER BY pa.person_id, a.submitted_at DESC, a.id' : ''}`;
  const order = `ORDER BY sort_key ${sort.sortOrder} NULLS LAST, at_ DESC, id_ LIMIT $${n + 1} OFFSET $${n + 2}`;
  const params = [...w.params, page.limit, page.offset];
  const numbered = (list: PersonRow[]) => list.map((r, i) => ({ ...r, rn: page.offset + i + 1 }));
  /* An export reads every matching row once, with what it shows. */
  if (page.limit > 100) return numbered(await rows<PersonRow>(`SELECT * FROM (${matching(ROW_COLUMNS(fields, columns))}) m ${order}`, params, db));
  /*
   * A page: which rows, in order (ids only), then what they show by primary key; the values are worked out for the
   * rows of the page only.
   */
  const picked = await rows<{ application_id: string; matched: number }>(`SELECT application_id, matched FROM (${matching('a.id AS application_id')}) m ${order}`, params, db);
  if (!picked.length) return [];
  const found = await rows<PersonRow>(`SELECT ${ROW_COLUMNS(fields, columns)} ${FROM} WHERE pa.application_id = ANY($1::uuid[])`, [picked.map((p) => p.application_id)], db);
  const byId = new Map(found.map((r) => [r.application_id, r]));
  return numbered(picked.flatMap((p) => {
    const r = byId.get(p.application_id);
    return r ? [{ ...r, matched: p.matched }] : [];
  }));
}

async function countsOf(db: Db, fields: PeopleField[], c: Criteria) {
  const w = whereOf(fields, c);
  return (await one<{ people: number; applications: number; projects: number }>(
    `SELECT count(DISTINCT pa.person_id)::int AS people, count(*)::int AS applications, count(DISTINCT a.project_id)::int AS projects ${FROM} WHERE ${w.sql}`,
    w.params,
    db,
  ))!;
}

const VISIBLE = `EXISTS (SELECT 1 FROM person_applications x JOIN applications y ON y.id = x.application_id AND y.status = 'SUBMITTED' AND y.deleted_at IS NULL WHERE x.person_id = pe.id)`;

async function totalsOf(db: Db) {
  return (await one<{ people: number; applications: number; projects: number; duplicates: number }>(
    `SELECT count(DISTINCT pa.person_id)::int AS people, count(*)::int AS applications, count(DISTINCT a.project_id)::int AS projects,
            (SELECT count(*)::int FROM people pe WHERE ${VISIBLE} AND ${duplicateOf('pe')}) AS duplicates
     FROM person_applications pa JOIN applications a ON a.id = pa.application_id AND a.status = 'SUBMITTED' AND a.deleted_at IS NULL`,
    [],
    db,
  ))!;
}

const rowOut = (r: PersonRow) => ({
  personId: r.person_id,
  code: r.code,
  applicationId: r.application_id,
  applicationNumber: r.application_number,
  submittedAt: r.submitted_at,
  status: r.review_status,
  project: { id: r.project_id, name: r.project_name, code: r.project_code, status: r.project_status },
  form: { id: r.form_id, name: r.form_name },
  applications: r.applications,
  matched: r.matched,
  values: r.values,
});

const fieldOut = (f: PeopleField) => ({
  id: f.id,
  label: f.label,
  type: f.type,
  filter: f.filter,
  quick: f.quick,
  column: f.column,
  core: f.core ?? null,
  auto: !!f.auto,
  sensitive: !!f.sensitive,
});

/* ------------------------------------------------------------------------------------------------- list, export */

/* The applications submitted before People existed are linked first (for a few seconds at most; the jobs do the rest). */
const LINK_BUDGET_MS = 2500;

api.get('/platform/people/fields', { auth: 'platform', summary: 'The People fields, conditions and projects for filtering' }, async ({ db }) => {
  const { fields } = await peopleSettings(db);
  const projects = await rows(`SELECT id, name, code, status FROM projects ORDER BY lower(name), id`, [], db);
  return ok({ fields: fields.map(fieldOut), system: SYSTEM_FIELDS, operators: OPERATORS, projects, pending: await pendingCount(db) });
});

const projectList = z
  .string()
  .max(20_000)
  .optional()
  .transform((v, ctx) => {
    const ids = (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.some((id) => !UUID.test(id))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid project' });
      return z.NEVER;
    }
    return ids;
  });

api.get(
  '/platform/people/fields/:fieldId/values',
  {
    auth: 'platform',
    summary: 'The values a People field has, most used first (for filter choices)',
    params: z.object({ fieldId: z.string().min(1).max(81) }),
    query: z.object({ search: searchText.optional(), projects: projectList }),
  },
  async ({ db, params, query }) => {
    const w = new Where();
    if (query.projects?.length) w.add((p) => `a.project_id = ANY(${p(query.projects)}::uuid[])`);
    if (params.fieldId === '@project') {
      const found = await rows<{ value: string; label: string; count: number }>(
        `SELECT p.id AS value, p.name AS label,
                (SELECT count(*)::int FROM person_applications pa JOIN applications a ON a.id = pa.application_id AND a.status = 'SUBMITTED' AND a.deleted_at IS NULL
                 WHERE pa.project_id = p.id) AS count
         FROM projects p WHERE $1::text IS NULL OR p.name ILIKE $1 ORDER BY lower(p.name)`,
        [query.search ? contains(query.search) : null],
        db,
      );
      return ok(found);
    }
    let t: string;
    let list = 'false';
    const sys = SYSTEM_FIELDS.find((s) => s.id === params.fieldId);
    if (sys) t = systemText(sys.id)!;
    else {
      const { fields } = await peopleSettings(db);
      const f = fields.find((x) => x.id === params.fieldId);
      if (!f) throw AppError.notFound('There is no such People field');
      t = fieldText(f);
      list = isListSql(f);
    }
    if (query.search) w.add((p) => `${t} ILIKE ${p(contains(query.search!))}`);
    const found = await rows<{ value: string; count: number }>(
      `SELECT mode() WITHIN GROUP (ORDER BY v) AS value, count(*)::int AS count
       FROM (SELECT btrim(unnest(CASE WHEN ${list} THEN string_to_array(${t}, ', ') ELSE ARRAY[${t}] END)) AS v ${FROM} WHERE ${w.sql}) s
       WHERE v IS NOT NULL AND v <> '' GROUP BY lower(v) ORDER BY count(*) DESC, lower(v) LIMIT 200`,
      w.params,
      db,
    );
    if (params.fieldId === '@status') {
      /* Every status a project can set, used yet or not. */
      const configured = await rows<{ statuses: string[] | null }>(`SELECT settings -> 'statuses' AS statuses FROM projects`, [], db);
      const all = new Set(['New', ...configured.flatMap((p) => (Array.isArray(p.statuses) ? p.statuses : DEFAULT_STATUSES))]);
      for (const s of all) if (!found.some((x) => x.value.toLowerCase() === s.toLowerCase())) found.push({ value: s, count: 0 });
    }
    return ok(found.map((v) => ({ value: v.value, label: v.value, count: v.count })));
  },
);

const listBody = z
  .object({
    ...criteriaShape,
    ...sorting,
    page: z.number().int().min(1).max(1_000_000).default(1),
    limit: z.number().int().min(1).max(100).default(25),
    /* People fields to return (default: the columns of People settings). */
    columns: columnIds.optional(),
  })
  .strict();

api.post('/platform/people/search', { auth: 'platform', summary: 'People and their applications, filtered, sorted and paged', body: listBody }, async ({ db, body }) => {
  const pending = await linkPending(LINK_BUDGET_MS);
  const { fields } = await peopleSettings(db);
  const columns = body.columns ?? fields.filter((f) => f.column).map((f) => f.id);
  const [found, counts, totals] = await Promise.all([
    fetchRows(db, fields, body, body, columns, { limit: body.limit, offset: offset(body) }),
    countsOf(db, fields, body),
    totalsOf(db),
  ]);
  const total = body.rows === 'people' ? counts.people : counts.applications;
  return ok(found.map(rowOut), 'People retrieved', { ...pageMeta(body, total), counts, totals, pending });
});

const EXPORT_MAX = 50_000;
const SYSTEM_COLUMNS: Record<string, { label: string; value: (r: PersonRow) => string }> = {
  '@code': { label: 'Person ID', value: (r) => r.code },
  '@number': { label: 'Application number', value: (r) => r.application_number },
  '@project': { label: 'Project', value: (r) => r.project_name },
  '@form': { label: 'Form', value: (r) => r.form_name },
  '@date': { label: 'Application date', value: (r) => r.submitted_local },
  '@status': { label: 'Application status', value: (r) => r.review_status ?? 'New' },
  '@applications': { label: 'Applications', value: (r) => String(r.applications) },
};

api.post(
  '/platform/people/export',
  {
    auth: 'platform',
    summary: 'Export the people that match the filters (CSV or Excel)',
    body: criteria.extend({ ...sorting, format: z.enum(['CSV', 'XLSX']), columns: columnIds.min(1, 'Choose at least one column') }),
    file: 'CSV or XLSX',
  },
  async ({ db, admin, body, req }) => {
    await linkPending(LINK_BUDGET_MS);
    const { fields } = await peopleSettings(db);
    const counts = await countsOf(db, fields, body);
    const total = body.rows === 'people' ? counts.people : counts.applications;
    if (total > EXPORT_MAX)
      throw AppError.validation([{ field: 'filters', message: `${total} rows match: narrow the filters to at most ${EXPORT_MAX}.` }], `Too many rows to export (${total}).`);
    const columns = body.columns.filter((id) => SYSTEM_COLUMNS[id] || fields.some((f) => f.id === id));
    if (!columns.length) throw AppError.validation([{ field: 'columns', message: 'Choose at least one column' }]);
    const found = await fetchRows(db, fields, body, body, columns, { limit: EXPORT_MAX, offset: 0 });
    const header = columns.map((id) => SYSTEM_COLUMNS[id]?.label ?? fields.find((f) => f.id === id)!.label);
    const table = found.map((r) =>
      columns.map((id) => {
        const sys = SYSTEM_COLUMNS[id];
        if (sys) return sys.value(r);
        const f = fields.find((x) => x.id === id)!;
        const v = r.values[id] ?? '';
        return f.type === 'boolean' && v ? (['true', 'yes', 'y', '1'].includes(v.toLowerCase()) ? 'Yes' : 'No') : v;
      }),
    );
    const numeric = columns.map((id) => id === '@applications' || fields.find((f) => f.id === id)?.type === 'number');
    const file = body.format === 'CSV' ? toCsv(header, table) : await toXlsx(header, table, 'People', numeric);
    await audit(db, req, {
      projectId: null,
      action: 'people.exported',
      resource: 'people',
      actor: platformActor(admin),
      details: { format: body.format, rows: found.length, columns: columns.length, filters: body.quick.length + body.conditions.length, projects: body.projects.length, by: body.rows },
    });
    const name = `people-${new Date().toISOString().slice(0, 10)}.${FILE_FORMATS[body.format].extension}`;
    return custom((res) => {
      res.setHeader('Content-Type', FILE_FORMATS[body.format].mime);
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(file);
    });
  },
);

/* ----------------------------------------------------------------------------------------------------- settings */

async function settingsOut(db: Db) {
  const s = await peopleSettings(db);
  return { fields: s.fields.map((f) => ({ ...fieldOut(f), sources: f.sources })), autoFields: s.autoFields, saved: s.saved, updatedAt: s.updatedAt, updatedBy: s.updatedBy, formFields: s.discovered };
}

api.get('/platform/people/settings', { auth: 'platform', summary: 'People settings: the People fields and the form fields applicants answer' }, async ({ db }) =>
  ok(await settingsOut(db)),
);

api.put('/platform/people/settings', { auth: 'platform', summary: 'Save People settings', body: settingsBody }, async ({ db, admin, body, req }) => {
  const current = await peopleSettings(db);
  const known = new Set([...current.discovered.map((d) => d.key), ...current.fields.filter((f) => !f.auto).flatMap((f) => f.sources)]);
  const unknown = body.fields.flatMap((f, i) => f.sources.map((k, j) => ({ k, path: `fields.${i}.sources.${j}` }))).filter((s) => !known.has(s.k));
  if (unknown.length) throw AppError.validation(unknown.map((u) => ({ field: u.path, message: `No form has a field “${u.k}”` })));
  await saveSettings(db, body, admin.id);
  await audit(db, req, {
    projectId: null,
    action: 'people.settings_updated',
    resource: 'people_settings',
    actor: platformActor(admin),
    details: {
      fields: body.fields.length,
      filters: body.fields.filter((f) => f.filter).length,
      quickFilters: body.fields.filter((f) => f.quick).map((f) => f.label),
      columns: body.fields.filter((f) => f.column).map((f) => f.label),
      autoFields: body.autoFields,
    },
  });
  return ok(await settingsOut(db), 'People settings saved');
});

api.post('/platform/people/settings/reset', { auth: 'platform', summary: 'Go back to the default People fields' }, async ({ db, admin, req }) => {
  await db.query(`DELETE FROM people_settings`);
  await audit(db, req, { projectId: null, action: 'people.settings_reset', resource: 'people_settings', actor: platformActor(admin) });
  return ok(await settingsOut(db), 'People settings reset to the defaults');
});

/* -------------------------------------------------------------------------------------------------- saved views */

const viewState = z
  .object({
    ...criteriaShape,
    sortBy: z.string().min(1).max(81).optional(),
    sortOrder: z.enum(['ASC', 'DESC']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    columns: columnIds.optional(),
  })
  .strict();
const viewBody = z.object({ name: text('Name', 80), description: optionalRichText('Description', 300), state: viewState }).strict();

interface ViewRow {
  id: string;
  name: string;
  description: string | null;
  state: Record<string, unknown>;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}
const VIEW_SQL = `SELECT v.id, v.name, v.description, v.state, cb.name AS created_by, ub.name AS updated_by, v.created_at, v.updated_at
  FROM people_views v LEFT JOIN platform_admins cb ON cb.id = v.created_by LEFT JOIN platform_admins ub ON ub.id = v.updated_by`;
const viewOut = (v: ViewRow) => ({ id: v.id, name: v.name, description: v.description, state: v.state, createdBy: v.created_by, updatedBy: v.updated_by, createdAt: v.created_at, updatedAt: v.updated_at });

/* A saved view must work now: its filters are checked like a search. */
async function checkView(db: Db, body: z.infer<typeof viewBody>, id: string | null) {
  const { fields } = await peopleSettings(db);
  const s = body.state;
  whereOf(fields, { projects: s.projects, search: s.search, quick: s.quick, conditions: s.conditions, match: s.match, duplicates: s.duplicates, rows: s.rows });
  const taken = await one(`SELECT 1 FROM people_views WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)`, [body.name, id], db);
  if (taken) throw AppError.conflict('A saved view with this name already exists.');
}

api.get('/platform/people/views', { auth: 'platform', summary: 'Saved views of People' }, async ({ db }) =>
  ok((await rows<ViewRow>(`${VIEW_SQL} ORDER BY lower(v.name)`, [], db)).map(viewOut)),
);

api.post('/platform/people/views', { auth: 'platform', summary: 'Save a view of People', body: viewBody, status: 201 }, async ({ db, admin, body, req }) => {
  await checkView(db, body, null);
  const v = (await one<{ id: string }>(
    `INSERT INTO people_views (name, description, state, created_by, updated_by) VALUES ($1, $2, $3, $4, $4) RETURNING id`,
    [body.name, body.description ?? null, JSON.stringify(body.state), admin.id],
    db,
  ))!;
  await audit(db, req, { projectId: null, action: 'people.view_created', resource: 'people_view', resourceId: v.id, actor: platformActor(admin), details: { name: body.name } });
  return created(viewOut((await one<ViewRow>(`${VIEW_SQL} WHERE v.id = $1`, [v.id], db))!), 'View saved');
});

api.put('/platform/people/views/:id', { auth: 'platform', summary: 'Change a saved view', params: idParams, notFound: 'View not found', body: viewBody }, async ({ db, admin, params, body, req }) => {
  const before = await one<{ name: string }>(`SELECT name FROM people_views WHERE id = $1 FOR UPDATE`, [params.id], db);
  if (!before) throw AppError.notFound('View not found');
  await checkView(db, body, params.id);
  await db.query(`UPDATE people_views SET name = $2, description = $3, state = $4, updated_by = $5 WHERE id = $1`, [params.id, body.name, body.description ?? null, JSON.stringify(body.state), admin.id]);
  await audit(db, req, { projectId: null, action: 'people.view_updated', resource: 'people_view', resourceId: params.id, actor: platformActor(admin), details: { name: body.name, from: before.name } });
  return ok(viewOut((await one<ViewRow>(`${VIEW_SQL} WHERE v.id = $1`, [params.id], db))!), 'View saved');
});

api.delete('/platform/people/views/:id', { auth: 'platform', summary: 'Delete a saved view', params: idParams, notFound: 'View not found' }, async ({ db, admin, params, req }) => {
  const v = await one<{ name: string }>(`DELETE FROM people_views WHERE id = $1 RETURNING name`, [params.id], db);
  if (!v) throw AppError.notFound('View not found');
  await audit(db, req, { projectId: null, action: 'people.view_deleted', resource: 'people_view', resourceId: params.id, actor: platformActor(admin), details: { name: v.name } });
  return ok(null, 'View deleted');
});

/* ------------------------------------------------------------------------------------------------------ profile */

interface Doc {
  id: string;
  application_id: string;
  field_key: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
}

const YES_TEXT = ['true', 'yes', 'y', '1'];

/* An answer as text, the way the application shows it. */
function answerText(field: FieldDef, raw: unknown, label: string | undefined): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (label) return label;
  if (field.type === 'checkbox') return raw === true || YES_TEXT.includes(String(raw).toLowerCase()) ? 'Yes' : 'No';
  if (field.type === 'repeater' && Array.isArray(raw)) {
    const sub = field.repeater?.fields ?? [];
    return (raw as Record<string, unknown>[])
      .map((item, i) => `${i + 1}. ${sub.map((s) => `${s.label}: ${answerText(s, item?.[s.key], undefined) ?? '—'}`).join('; ')}`)
      .join('\n');
  }
  if (Array.isArray(raw)) return raw.length ? raw.map(String).join(field.type === 'location' ? ' / ' : ', ') : null;
  if (typeof raw === 'object') return null;
  return String(raw);
}

const FILE_TYPES = ['file', 'image', 'signature'];

function pagesOf(schema: FormSchema, answers: Record<string, unknown>, labels: Record<string, string> | null, docs: Doc[]) {
  const pages: { title: string; sections: { title: string | null; fields: { key: string; label: string; type: string; value: string | null; sensitive: boolean; documents: ReturnType<typeof docOut>[] }[] }[] }[] = [];
  for (const page of schema.pages) {
    const sections = page.sections
      .map((section) => ({
        title: section.title ?? null,
        fields: section.fields
          .filter((field) => !['heading', 'paragraph', 'divider'].includes(field.type))
          .map((field) => {
            const raw = answers[field.key];
            const files = FILE_TYPES.includes(field.type) && Array.isArray(raw) ? docs.filter((d) => (raw as unknown[]).includes(d.id)).map(docOut) : [];
            return {
              key: field.key,
              label: field.label,
              type: field.type,
              value: FILE_TYPES.includes(field.type) ? null : answerText(field, raw, labels?.[field.key]),
              sensitive: !!field.flags?.sensitive,
              documents: files,
            };
          })
          .filter((f) => f.value !== null || f.documents.length > 0),
      }))
      .filter((s) => s.fields.length > 0);
    if (sections.length) pages.push({ title: page.title, sections });
  }
  return pages;
}

const docOut = (d: Doc) => ({ id: d.id, fieldKey: d.field_key, name: d.original_name, mimeType: d.mime_type, size: d.size_bytes, uploadedAt: d.created_at });

interface PersonCore {
  id: string;
  code: string;
  name: string | null;
  email: string | null;
  mobile: string | null;
  first_applied_at: string | null;
  last_applied_at: string | null;
  created_at: string;
}

async function personOr404(db: Db, id: string, lock = false): Promise<PersonCore> {
  const p = await one<PersonCore>(
    `SELECT id, code, name, email, mobile, first_applied_at, last_applied_at, created_at FROM people WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [id],
    db,
  );
  if (!p) throw AppError.notFound('Person not found');
  return p;
}

api.get('/platform/people/:id', { auth: 'platform', summary: 'A person with all their applications', params: idParams, notFound: 'Person not found' }, async ({ db, params }) => {
  const pe = await personOr404(db, params.id);
  const { fields } = await peopleSettings(db);
  const apps = await rows<{
    id: string;
    application_number: string;
    submitted_at: string;
    submitted_local: string;
    review_status: string | null;
    answers: Record<string, unknown>;
    answer_labels: Record<string, string> | null;
    matched_by: string;
    linked_at: string;
    project_id: string;
    project_name: string;
    project_code: string | null;
    project_status: string;
    form_id: string;
    form_name: string;
    version_no: number;
    schema: FormSchema;
    values: Record<string, string | null>;
  }>(
    `SELECT a.id, a.application_number, a.submitted_at, to_char(a.submitted_at AT TIME ZONE f.timezone, 'YYYY-MM-DD HH24:MI') AS submitted_local,
            a.review_status, a.answers, a.answer_labels, pa.matched_by, pa.linked_at, pr.id AS project_id, pr.name AS project_name, pr.code AS project_code,
            pr.status AS project_status, f.id AS form_id, f.name AS form_name, v.version_no, v.schema, ${valuesSql(fields, fields.map((f) => f.id))} AS values
     ${FROM} JOIN form_versions v ON v.id = a.version_id
     WHERE pa.person_id = $1 ORDER BY a.submitted_at DESC, a.id`,
    [pe.id],
    db,
  );
  const ids = apps.map((a) => a.id);
  const [docs, history, duplicates] = await Promise.all([
    rows<Doc>(
      `SELECT id, application_id, field_key, original_name, mime_type, size_bytes, created_at FROM application_documents WHERE application_id = ANY($1::uuid[]) ORDER BY created_at`,
      [ids],
      db,
    ),
    rows<{ application_id: string; kind: string; changes: unknown; actor_kind: string; actor_label: string | null; created_at: string }>(
      `SELECT application_id, kind, changes, actor_kind, actor_label, created_at FROM application_history WHERE application_id = ANY($1::uuid[]) ORDER BY seq DESC`,
      [ids],
      db,
    ),
    rows<{ id: string; code: string; name: string | null; email: string | null; mobile: string | null; same_email: boolean; same_mobile: boolean; applications: number; last_applied_at: string | null }>(
      `SELECT o.id, o.code, o.name, o.email, o.mobile, coalesce(o.email = $2, false) AS same_email, coalesce(o.mobile = $3, false) AS same_mobile, o.last_applied_at,
              (SELECT count(*)::int FROM person_applications x JOIN applications y ON y.id = x.application_id AND y.status = 'SUBMITTED' AND y.deleted_at IS NULL WHERE x.person_id = o.id) AS applications
       FROM people o
       WHERE o.id <> $1 AND (o.email = $2 OR o.mobile = $3)
         AND NOT EXISTS (SELECT 1 FROM people_distinct d WHERE d.person_a = least($1::uuid, o.id) AND d.person_b = greatest($1::uuid, o.id))
       ORDER BY o.created_at`,
      [pe.id, pe.email, pe.mobile],
      db,
    ),
  ]);
  /* Each People field from the newest application that answers it. */
  const details = fields
    .map((f) => {
      const from = apps.find((a) => a.values[f.id]);
      return from ? { id: f.id, label: f.label, type: f.type, core: f.core ?? null, value: from.values[f.id]!, applicationId: from.id } : null;
    })
    .filter(Boolean);
  return ok({
    person: {
      id: pe.id,
      code: pe.code,
      name: pe.name,
      email: pe.email,
      mobile: pe.mobile,
      firstAppliedAt: pe.first_applied_at,
      lastAppliedAt: pe.last_applied_at,
      createdAt: pe.created_at,
      projects: new Set(apps.map((a) => a.project_id)).size,
    },
    details,
    applications: apps.map((a) => ({
      id: a.id,
      number: a.application_number,
      submittedAt: a.submitted_at,
      submittedLocal: a.submitted_local,
      status: a.review_status,
      matchedBy: a.matched_by,
      linkedAt: a.linked_at,
      project: { id: a.project_id, name: a.project_name, code: a.project_code, status: a.project_status },
      form: { id: a.form_id, name: a.form_name, version: a.version_no },
      pages: pagesOf(a.schema, a.answers, a.answer_labels, docs.filter((d) => d.application_id === a.id)),
      documents: docs.filter((d) => d.application_id === a.id && Object.values(a.answers).some((v) => Array.isArray(v) && (v as unknown[]).includes(d.id))).map(docOut),
      history: history
        .filter((h) => h.application_id === a.id)
        .map((h) => ({ kind: h.kind, changes: h.changes, actorKind: h.actor_kind, actor: h.actor_label, at: h.created_at })),
    })),
    duplicates: duplicates.map((d) => ({
      id: d.id,
      code: d.code,
      name: d.name,
      email: d.email,
      mobile: d.mobile,
      applications: d.applications,
      lastAppliedAt: d.last_applied_at,
      reasons: [...(d.same_email ? ['email'] : []), ...(d.same_mobile ? ['mobile'] : [])],
    })),
  });
});

api.get(
  '/platform/people/:id/documents/:docId',
  { auth: 'platform', summary: 'A short-lived link to a document of one of the person’s applications', params: z.object({ id: uuid(), docId: uuid() }), notFound: 'Document not found' },
  async ({ db, admin, params, req }) => {
    const doc = await one<{ id: string; project_id: string; application_id: string; original_name: string }>(
      `SELECT d.id, d.project_id, d.application_id, d.original_name
       FROM application_documents d JOIN person_applications pa ON pa.application_id = d.application_id
       JOIN applications a ON a.id = d.application_id AND a.deleted_at IS NULL
       WHERE d.id = $1 AND pa.person_id = $2`,
      [params.docId, params.id],
      db,
    );
    if (!doc) throw AppError.notFound('Document not found');
    await audit(db, req, { projectId: doc.project_id, action: 'document.opened', resource: 'application_document', resourceId: doc.id, actor: platformActor(admin), details: { applicationId: doc.application_id, from: 'people' } });
    return ok({ url: `/api/v1/files/${signFileLink({ kind: 'doc', id: doc.id, pid: doc.project_id })}`, name: doc.original_name });
  },
);

/* -------------------------------------------------------------------------------------------------- duplicates */

const otherPerson = z.object({ personId: uuid('Person') }).strict();

api.post(
  '/platform/people/:id/merge',
  { auth: 'platform', summary: 'Merge another person into this one (their applications move here)', params: idParams, notFound: 'Person not found', body: otherPerson },
  async ({ db, admin, params, body, req }) => {
    if (body.personId === params.id) throw AppError.validation([{ field: 'personId', message: 'Choose another person' }]);
    await lockIdentity(db);
    const into = await personOr404(db, params.id, true);
    const from = await one<PersonCore>(`SELECT id, code, name, email, mobile FROM people WHERE id = $1 FOR UPDATE`, [body.personId], db);
    if (!from) throw AppError.validation([{ field: 'personId', message: 'Person not found' }]);
    const moved = (await db.query(`UPDATE person_applications SET person_id = $1, matched_by = 'MANUAL', linked_at = now() WHERE person_id = $2`, [into.id, from.id])).rowCount ?? 0;
    await db.query(`UPDATE people SET name = coalesce(name, $2), email = coalesce(email, $3), mobile = coalesce(mobile, $4) WHERE id = $1`, [into.id, from.name, from.email, from.mobile]);
    await db.query(`DELETE FROM people WHERE id = $1`, [from.id]);
    await refreshPerson(db, into.id);
    await audit(db, req, {
      projectId: null,
      action: 'people.merged',
      resource: 'person',
      resourceId: into.id,
      actor: platformActor(admin),
      details: { into: into.code, from: from.code, applications: moved },
    });
    return ok({ id: into.id, moved }, `${from.code} was merged into ${into.code}`);
  },
);

api.post(
  '/platform/people/:id/distinct',
  { auth: 'platform', summary: 'Mark two people as different people (no longer possible duplicates)', params: idParams, notFound: 'Person not found', body: otherPerson },
  async ({ db, admin, params, body, req }) => {
    if (body.personId === params.id) throw AppError.validation([{ field: 'personId', message: 'Choose another person' }]);
    const a = await personOr404(db, params.id);
    const b = await one<{ id: string; code: string }>(`SELECT id, code FROM people WHERE id = $1`, [body.personId], db);
    if (!b) throw AppError.validation([{ field: 'personId', message: 'Person not found' }]);
    await db.query(
      `INSERT INTO people_distinct (person_a, person_b, decided_by) VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $3) ON CONFLICT DO NOTHING`,
      [a.id, b.id, admin.id],
    );
    await audit(db, req, { projectId: null, action: 'people.marked_distinct', resource: 'person', resourceId: a.id, actor: platformActor(admin), details: { person: a.code, other: b.code } });
    return ok(null, `${a.code} and ${b.code} are marked as different people`);
  },
);

api.post(
  '/platform/people/:id/separate',
  { auth: 'platform', summary: 'Move one application to a new person (it was not theirs)', params: idParams, notFound: 'Person not found', body: z.object({ applicationId: uuid('Application') }).strict() },
  async ({ db, admin, params, body, req }) => {
    await lockIdentity(db);
    const pe = await personOr404(db, params.id, true);
    const link = await one<{ application_id: string; application_number: string }>(
      `SELECT pa.application_id, a.application_number FROM person_applications pa JOIN applications a ON a.id = pa.application_id
       WHERE pa.person_id = $1 AND pa.application_id = $2`,
      [pe.id, body.applicationId],
      db,
    );
    if (!link) throw AppError.validation([{ field: 'applicationId', message: 'This application is not one of this person’s' }]);
    const n = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM person_applications WHERE person_id = $1`, [pe.id], db))!.n;
    if (n < 2) throw AppError.conflict('This is the person’s only application: there is nothing to separate.');
    const id = await identityOfApplication(db, link.application_id);
    const np = (await one<{ id: string; code: string }>(`INSERT INTO people (name, email, mobile) VALUES ($1, $2, $3) RETURNING id, code`, [id.name, id.email, id.mobile], db))!;
    await db.query(`UPDATE person_applications SET person_id = $1, matched_by = 'MANUAL', linked_at = now() WHERE application_id = $2`, [np.id, link.application_id]);
    await db.query(`INSERT INTO people_distinct (person_a, person_b, decided_by) VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $3) ON CONFLICT DO NOTHING`, [pe.id, np.id, admin.id]);
    await refreshPerson(db, pe.id);
    await refreshPerson(db, np.id);
    await audit(db, req, {
      projectId: null,
      action: 'people.separated',
      resource: 'person',
      resourceId: np.id,
      actor: platformActor(admin),
      details: { from: pe.code, to: np.code, application: link.application_number },
    });
    return ok({ id: np.id, code: np.code }, `Application ${link.application_number} now belongs to the new person ${np.code}`);
  },
);
