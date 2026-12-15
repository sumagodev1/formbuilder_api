import { z } from 'zod';
import type { StaffContext } from '../http/auth';
import { AppError } from '../http/errors';
import { contains } from '../lib/paging';
import { levelRank } from '../rbac/permissions';
import type { CatalogField } from './catalog';

/*
 * One definition of "the applications this member may see, with these filters", used by the listing, its counts, the
 * dashboard cards and charts, reports and exports, so that every number matches the rows behind it. It applies:
 *  - the tenant (Row-Level Security of the transaction) and the form;
 *  - the member's record scope (assigned applications only, when every role that can view says so);
 *  - filters, search and sorting only on fields the member may view unmasked (a masked or hidden field can never be
 *    searched, filtered or sorted by, so its content cannot be guessed through counts).
 */
export const STAGES = ['NOT_STARTED', 'IN_PROGRESS', 'DRAFT', 'SUBMITTED'] as const;

const scalar = z.union([z.string().max(200), z.number(), z.boolean()]);
export const filterSchema = z
  .object({
    key: z.string().max(61),
    op: z.enum(['eq', 'neq', 'in', 'contains', 'gte', 'lte', 'between', 'empty', 'notEmpty']),
    value: z.union([scalar, z.array(scalar).max(100)]).optional(),
  })
  .strict();
export type Filter = z.infer<typeof filterSchema>;

export const criteriaSchema = z
  .object({
    formId: z.string().uuid(),
    stage: z.enum(STAGES).optional(),
    reviewStatus: z.string().max(40).optional(),
    versionId: z.string().uuid().optional(),
    search: z.string().trim().max(100).optional(),
    filters: z.array(filterSchema).max(20).default([]),
    trash: z.boolean().default(false),
  })
  .strict();
export type Criteria = z.infer<typeof criteriaSchema>;

/* Filters arrive in a query string as JSON. */
export const filtersParam = z
  .string()
  .max(5000)
  .optional()
  .transform((v, ctx) => {
    if (!v) return [];
    try {
      const parsed = z.array(filterSchema).max(20).safeParse(JSON.parse(v));
      if (parsed.success) return parsed.data;
    } catch {
      /* below */
    }
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid filters' });
    return z.NEVER;
  });

const SYSTEM_SQL: Record<string, string> = {
  '@number': 'a.application_number',
  '@review': 'a.review_status',
  '@progress': 'a.progress_percent',
  '@submitted': 'a.submitted_at',
  '@created': 'a.created_at',
  '@updated': 'a.last_activity_at',
  '@version': 'v.version_no',
};

/* System columns that are moments in time, and a day as date inputs give it. */
const TIMESTAMP_KEYS = new Set(['@submitted', '@created', '@updated']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/* A moment with its offset (ISO 8601), e.g. "no activity since 48 hours ago". */
const MOMENT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

export class Where {
  readonly clauses: string[] = [];
  readonly params: unknown[] = [];
  add(sql: (p: (v: unknown) => string) => string) {
    this.clauses.push(sql((v) => {
      this.params.push(v);
      return `$${this.params.length}`;
    }));
  }
  get sql() {
    return this.clauses.length ? this.clauses.join(' AND ') : 'true';
  }
}

export function viewable(catalog: CatalogField[], key: string): CatalogField | null {
  const f = catalog.find((c) => c.key === key);
  return f && levelRank(f.level) >= levelRank('view') ? f : null;
}

/* The authorized WHERE of applications `a` (joined with form_versions `v`). `ignoreStage`: for status cards. */
export function buildWhere(staff: StaffContext, catalog: CatalogField[], c: Criteria, searchKeys: string[], opts: { ignoreStage?: boolean } = {}): Where {
  const w = new Where();
  w.add((p) => `a.form_id = ${p(c.formId)}`);
  w.add(() => (c.trash ? 'a.deleted_at IS NOT NULL' : 'a.deleted_at IS NULL'));
  if (staff.access.assignedOnlyFor(c.formId))
    w.add((p) => `EXISTS (SELECT 1 FROM application_assignments aa WHERE aa.application_id = a.id AND aa.membership_id = ${p(staff.membershipId)})`);
  if (!opts.ignoreStage && c.stage) {
    if (c.stage === 'SUBMITTED') w.add(() => `a.status = 'SUBMITTED'`);
    else if (c.stage === 'DRAFT') w.add(() => `a.status = 'DRAFT'`);
    else if (c.stage === 'IN_PROGRESS') w.add(() => `a.status = 'DRAFT' AND a.answered_count > 0`);
    else w.add(() => `a.status = 'DRAFT' AND a.answered_count = 0`);
  }
  if (c.reviewStatus) w.add((p) => (c.reviewStatus === '@none' ? 'a.review_status IS NULL' : `a.review_status = ${p(c.reviewStatus)}`));
  if (c.versionId) w.add((p) => `a.version_id = ${p(c.versionId)}`);
  if (c.search) {
    const keys = searchKeys.filter((k) => viewable(catalog, k)?.searchable);
    const pattern = contains(c.search);
    w.add((p) => {
      const q = p(pattern);
      const parts = [`a.application_number ILIKE ${q}`, ...keys.map((k) => `(a.answers ->> ${p(k)}) ILIKE ${q}`)];
      if (staff.access.can('applications.view'))
        parts.push(`EXISTS (SELECT 1 FROM candidates c WHERE c.id = a.candidate_id AND (c.email ILIKE ${q} OR c.mobile ILIKE ${q} OR c.name ILIKE ${q}))`);
      return `(${parts.join(' OR ')})`;
    });
  }
  for (const f of c.filters) {
    const sys = SYSTEM_SQL[f.key];
    let col: string;
    let json = false;
    if (sys) col = sys;
    else {
      const field = viewable(catalog, f.key);
      if (!field) throw AppError.validation([{ field: `filters.${f.key}`, message: 'You cannot filter by this field' }]);
      col = `(a.answers -> '${f.key.replace(/[^a-z0-9_]/g, '')}')`;
      json = true;
    }
    const text = json ? `(${col} #>> '{}')` : `${col}::text`;
    const num = json ? `(CASE WHEN jsonb_typeof(${col}) = 'number' THEN (${col})::text::numeric END)` : col;
    const values = Array.isArray(f.value) ? f.value : f.value === undefined ? [] : [f.value];
    const isNumber = values.length > 0 && values.every((v) => typeof v === 'number');
    switch (f.op) {
      case 'empty':
        w.add(() => (json ? `(${col} IS NULL OR ${col} = 'null' OR ${col} = '""' OR ${col} = '[]')` : `${col} IS NULL`));
        break;
      case 'notEmpty':
        w.add(() => (json ? `(${col} IS NOT NULL AND ${col} NOT IN ('null', '""', '[]'))` : `${col} IS NOT NULL`));
        break;
      case 'eq':
        w.add((p) => (json ? `(${text} = ${p(String(values[0] ?? ''))} OR (jsonb_typeof(${col}) = 'array' AND ${col} ? ${p(String(values[0] ?? ''))}))` : `${text} = ${p(String(values[0] ?? ''))}`));
        break;
      case 'neq':
        w.add((p) => `(${text} IS DISTINCT FROM ${p(String(values[0] ?? ''))})`);
        break;
      case 'in':
        w.add((p) => {
          const list = p(values.map(String));
          return json ? `(${text} = ANY(${list}::text[]) OR (jsonb_typeof(${col}) = 'array' AND ${col} ?| ${list}::text[]))` : `${text} = ANY(${list}::text[])`;
        });
        break;
      case 'contains':
        w.add((p) => `${text} ILIKE ${p(contains(String(values[0] ?? '')))}`);
        break;
      case 'gte':
      case 'lte': {
        const op = f.op === 'gte' ? '>=' : '<=';
        /* A day (YYYY-MM-DD) includes all of it: "to 7 Dec" keeps what happened on 7 Dec, in the form's time zone. */
        const day = typeof values[0] === 'string' && DAY_RE.test(values[0]);
        const moment = typeof values[0] === 'string' && MOMENT_RE.test(values[0]) && !Number.isNaN(Date.parse(values[0]));
        if (day && TIMESTAMP_KEYS.has(f.key)) w.add((p) => `(${col} AT TIME ZONE (SELECT tz.timezone FROM forms tz WHERE tz.id = ${p(c.formId)}))::date ${op} ${p(values[0])}::date`);
        else if (moment && TIMESTAMP_KEYS.has(f.key)) w.add((p) => `${col} ${op} ${p(new Date(values[0] as string).toISOString())}::timestamptz`);
        else if (day && json) w.add((p) => `left(${text}, 10) ${op} ${p(values[0])}`);
        else w.add((p) => (isNumber ? `${num} ${op} ${p(values[0])}` : `${text} ${op} ${p(String(values[0] ?? ''))}`));
        break;
      }
      case 'between':
        if (values.length !== 2) throw AppError.validation([{ field: `filters.${f.key}`, message: 'Between needs two values' }]);
        w.add((p) => (isNumber ? `${num} BETWEEN ${p(values[0])} AND ${p(values[1])}` : `${text} BETWEEN ${p(String(values[0]))} AND ${p(String(values[1]))}`));
        break;
    }
  }
  return w;
}

/* ORDER BY of a whitelisted system column or a viewable field. */
export function orderBy(catalog: CatalogField[], key: string | undefined, dir: 'ASC' | 'DESC'): string {
  const d = dir === 'ASC' ? 'ASC' : 'DESC';
  if (!key || key === '@stage') return `a.last_activity_at ${d}, a.id`;
  const sys = SYSTEM_SQL[key];
  if (sys) return `${sys} ${d} NULLS LAST, a.id`;
  if (key === '@candidate') return `a.candidate_id ${d}, a.id`;
  const f = viewable(catalog, key);
  if (!f) throw AppError.validation([{ field: 'query.sortBy', message: 'You cannot sort by this field' }]);
  return `(a.answers -> '${f.key.replace(/[^a-z0-9_]/g, '')}') ${d} NULLS LAST, a.id`;
}
