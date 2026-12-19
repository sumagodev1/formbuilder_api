import { z } from 'zod';
import { one, rows, type Db } from '../db/pool';
import { checkAnswers, locatedFields, progressOf, type AnswerValue, type Answers } from '../engine';
import { catalogOf, displayValue, labelsFor, SYSTEM_COLUMNS, visibleValue, type CatalogField, type Labels } from '../applications/catalog';
import { configFor, dashboardConfigSchema, filterProblems, unknownKeys, usableConfig, type DashboardConfig } from '../applications/dashboard-config';
import { buildWhere, criteriaSchema, filtersParam, orderBy, STAGES, viewable, type Criteria } from '../applications/query';
import { takenUniqueAnswers } from '../applications/unique';
import { formById, labelSnapshot, mastersFor, todayFor, versionById } from '../forms/service';
import { Api } from '../http/api';
import type { StaffContext } from '../http/auth';
import { AppError, ERROR_CODES } from '../http/errors';
import { custom, ok } from '../http/respond';
import { offset, pageMeta } from '../lib/paging';
import { idParams, uuid } from '../lib/text';
import { signFileLink } from '../lib/tokens';
import { formLink, notify } from '../notifications/service';
import { maskValue } from '../rbac/access';
import { levelRank } from '../rbac/permissions';
import { audit, staffActor } from '../services/audit';
import { storage } from '../services/storage';
import { utcToZoned } from '../lib/dates';
import { FILE_FORMAT_KEYS, FILE_FORMATS, tableFile } from '../lib/table-file';

/*
 * Applications of the active project for staff: the configurable listing, counts and charts, details, corrections, review
 * status, assignment, trash and documents. Every read goes through the same authorized query (applications/query.ts) and
 * the same field access levels (rbac/access.ts).
 */
export const applicationsApi = new Api('Applications');
const api = applicationsApi;

export interface AppRecord {
  id: string;
  form_id: string;
  version_id: string;
  version_no: number;
  candidate_id: string | null;
  status: 'DRAFT' | 'SUBMITTED';
  application_number: string | null;
  review_status: string | null;
  answers: Answers;
  answered_count: number;
  progress: { pages?: { id: string; title: string; status: string; required: number; answeredRequired: number }[] };
  progress_percent: number;
  current_page_id: string | null;
  revision: number;
  submitted_at: Date | null;
  created_at: Date;
  updated_at: Date;
  last_activity_at: Date;
  deleted_at: Date | null;
  candidate_name: string | null;
  candidate_email: string | null;
  candidate_mobile: string | null;
  answer_labels: Record<string, string> | null;
}

const SELECT = `SELECT a.id, a.form_id, a.version_id, v.version_no, a.candidate_id, a.status, a.application_number, a.review_status, a.answers, a.answer_labels,
  a.answered_count, a.progress, a.progress_percent, a.current_page_id, a.revision, a.submitted_at, a.created_at, a.updated_at,
  a.last_activity_at, a.deleted_at, c.name AS candidate_name, c.email AS candidate_email, c.mobile AS candidate_mobile
  FROM applications a JOIN form_versions v ON v.id = a.version_id LEFT JOIN candidates c ON c.id = a.candidate_id`;

export const stageOf = (a: Pick<AppRecord, 'status' | 'answered_count'>) => (a.status === 'SUBMITTED' ? 'SUBMITTED' : a.answered_count > 0 ? 'IN_PROGRESS' : 'NOT_STARTED');

/* One row as the listing shows it: system values, and the answers the member may see (masked where they must be). */
export function rowOf(a: AppRecord, catalog: CatalogField[], labels: Labels, keys: string[]) {
  const values: Record<string, string | null> = {};
  for (const k of keys) {
    const f = catalog.find((c) => c.key === k);
    if (!f || f.level === 'none') continue;
    values[k] = visibleValue(f.level, displayValue(f, a.answers[k], labels, a.version_id, a.answer_labels));
  }
  return {
    id: a.id,
    number: a.application_number,
    stage: stageOf(a),
    status: a.status,
    reviewStatus: a.review_status,
    progressPercent: a.progress_percent,
    versionNo: a.version_no,
    candidate: a.candidate_id ? { name: a.candidate_name, email: a.candidate_email, mobile: a.candidate_mobile } : null,
    submittedAt: a.submitted_at,
    createdAt: a.created_at,
    updatedAt: a.last_activity_at,
    deletedAt: a.deleted_at,
    values,
  };
}

export async function context(db: Db, staff: StaffContext, formId: string) {
  const form = await formById(db, formId);
  /* A role limited to other forms sees nothing of this one: as if it did not exist. */
  if (!staff.access.formAllowed(form.id)) throw AppError.notFound('Form not found');
  const catalog = await catalogOf(db, formId, staff.access);
  return { form, catalog };
}

const listQuerySchema = z.object({
  formId: uuid('Form'),
  stage: z.enum(STAGES).optional(),
  reviewStatus: z.string().max(40).optional(),
  versionId: uuid().optional(),
  search: z.string().trim().max(100).optional(),
  filters: filtersParam,
  sortBy: z.string().max(61).optional(),
  sortOrder: z.enum(['ASC', 'DESC', 'asc', 'desc']).optional().transform((v) => v?.toUpperCase() as 'ASC' | 'DESC' | undefined),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  trash: z.enum(['true', 'false']).optional(),
});

/* The listing: rows, their total and the configuration in force (columns / fields the member may see). */
api.get('/manage/applications', { auth: 'staff', permission: 'applications.view', summary: 'Applications of a form (filtered, sorted, paged)', query: listQuerySchema }, async ({ db, staff, query }) => {
  if (query.trash === 'true' && !staff.access.can('applications.restore') && !staff.access.can('applications.purge'))
    throw AppError.forbidden('You do not have permission to see the trash.');
  const { form, catalog } = await context(db, staff, query.formId);
  const { config, source } = await configFor(db, form.id, staff.id, catalog);
  const criteria: Criteria = {
    formId: form.id,
    stage: query.stage,
    reviewStatus: query.reviewStatus,
    versionId: query.versionId,
    search: query.search,
    filters: query.filters,
    trash: query.trash === 'true',
  };
  const w = buildWhere(staff, catalog, criteria, config.searchFields);
  const limit = query.limit ?? config.pageSize;
  const order = orderBy(catalog, query.sortBy ?? config.sort.key, query.sortOrder ?? config.sort.dir);
  const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql}`, w.params, db))!.n;
  const list = await rows<AppRecord>(`${SELECT} WHERE ${w.sql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset({ page: query.page, limit })}`, w.params, db);
  const labels = await labelsFor(db, form.id);
  const columns = config.columns.filter((c) => c.key.startsWith('@') || catalog.find((f) => f.key === c.key && f.level !== 'none'));
  const keys = columns.filter((c) => !c.key.startsWith('@')).map((c) => c.key);
  const versions = await rows<{ id: string; version_no: number; status: string }>(
    `SELECT id, version_no, status FROM form_versions WHERE form_id = $1 AND status <> 'DRAFT' ORDER BY version_no DESC`,
    [form.id],
    db,
  );
  return ok(
    list.map((a) => rowOf(a, catalog, labels, keys)),
    'Applications',
    {
      ...pageMeta({ page: query.page, limit }, total),
      config: { ...config, columns },
      configSource: source,
      versions,
      fields: catalog.filter((f) => f.level !== 'none').map((f) => ({ key: f.key, label: f.label, type: f.type, level: f.level, current: f.current, listable: f.listable, searchable: f.searchable, exportLevel: f.exportLevel })),
      systemColumns: SYSTEM_COLUMNS,
    },
  );
});

/* -------------------------------------------------------------------------------------------- dashboard & charts */

export async function stageCounts(db: Db, staff: StaffContext, catalog: CatalogField[], criteria: Criteria, searchKeys: string[]) {
  const w = buildWhere(staff, catalog, criteria, searchKeys, { ignoreStage: true });
  return (await one<{ not_started: number; in_progress: number; submitted: number; applications: number }>(
    `SELECT count(*) FILTER (WHERE a.status = 'DRAFT' AND a.answered_count = 0) AS not_started,
            count(*) FILTER (WHERE a.status = 'DRAFT' AND a.answered_count > 0) AS in_progress,
            count(*) FILTER (WHERE a.status = 'SUBMITTED') AS submitted,
            count(*) AS applications
     FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql}`,
    w.params,
    db,
  ))!;
}

const MULTI = ['checkboxes', 'multiselect'];
export async function groupCounts(db: Db, staff: StaffContext, catalog: CatalogField[], criteria: Criteria, searchKeys: string[], key: string, labels: Labels) {
  if (key === '@review') {
    /* The review statuses in use (no status yet is "New"), for the review status filter. */
    const w = buildWhere(staff, catalog, criteria, searchKeys);
    const list = await rows<{ value: string | null; n: number }>(`SELECT a.review_status AS value, count(*) AS n FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql} GROUP BY 1 ORDER BY n DESC LIMIT 50`, w.params, db);
    return list.map((r) => ({ value: r.value, label: r.value ?? 'New', count: r.n }));
  }
  const f = viewable(catalog, key);
  if (!f) throw AppError.validation([{ field: 'key', message: 'You cannot group by this field' }]);
  const w = buildWhere(staff, catalog, criteria, searchKeys);
  const k = f.key.replace(/[^a-z0-9_]/g, '');
  const valueSql = MULTI.includes(f.type) ? `jsonb_array_elements_text(CASE WHEN jsonb_typeof(a.answers -> '${k}') = 'array' THEN a.answers -> '${k}' ELSE '[]' END)` : `a.answers ->> '${k}'`;
  const list = await rows<{ value: string | null; version_id: string; n: number }>(
    MULTI.includes(f.type)
      ? `SELECT x.value, min(a.version_id::text)::uuid AS version_id, count(*) AS n FROM applications a JOIN form_versions v ON v.id = a.version_id, LATERAL ${valueSql} AS x(value) WHERE ${w.sql} GROUP BY x.value ORDER BY n DESC LIMIT 50`
      : `SELECT ${valueSql} AS value, min(a.version_id::text)::uuid AS version_id, count(*) AS n FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql} GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    w.params,
    db,
  );
  return list.map((r) => ({
    value: r.value,
    label: r.value === null ? '(no answer)' : f.type === 'location' ? r.value : displayValue({ ...f, type: MULTI.includes(f.type) ? 'select' : f.type }, coerce(f.type, r.value), labels, r.version_id),
    count: r.n,
  }));
}
const coerce = (type: string, v: string): AnswerValue => (type === 'checkbox' ? v === 'true' : v);

const statsQuery = listQuerySchema.pick({ formId: true, search: true, filters: true, versionId: true, reviewStatus: true });

api.get('/manage/dashboard', { auth: 'staff', permission: 'dashboard.view', summary: 'Dashboard counts and charts of a form (real data, same scope as the listing)', query: statsQuery }, async ({ db, staff, query }) => {
  const { form, catalog } = await context(db, staff, query.formId);
  const { config } = await configFor(db, form.id, staff.id, catalog);
  const criteria: Criteria = { formId: form.id, search: query.search, filters: query.filters, versionId: query.versionId, reviewStatus: query.reviewStatus, trash: false };
  const counts = await stageCounts(db, staff, catalog, criteria, config.searchFields);
  /* Candidates are people, applications are records: both are counted, never mixed. Hidden for an assigned-only member. */
  const registered = staff.access.assignedOnlyFor(form.id)
    ? null
    : (await one<{ n: number }>(
        `SELECT count(*) AS n FROM candidates c WHERE c.source_form_id = $1 OR EXISTS (SELECT 1 FROM applications a WHERE a.candidate_id = c.id AND a.form_id = $1 AND a.deleted_at IS NULL)`,
        [form.id],
        db,
      ))!.n;
  const withoutApplication = staff.access.assignedOnlyFor(form.id)
    ? null
    : (await one<{ n: number }>(
        `SELECT count(*) AS n FROM candidates c WHERE c.source_form_id = $1 AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.candidate_id = c.id AND a.form_id = $1 AND a.deleted_at IS NULL)`,
        [form.id],
        db,
      ))!.n;
  const target = form.target_count ?? null;
  const labels = await labelsFor(db, form.id);
  const charts = [];
  for (const ch of config.charts) {
    if (!viewable(catalog, ch.key)) continue;
    charts.push({ ...ch, title: ch.title ?? catalog.find((f) => f.key === ch.key)?.label ?? ch.key, data: await groupCounts(db, staff, catalog, criteria, config.searchFields, ch.key, labels) });
  }
  const w = buildWhere(staff, catalog, { ...criteria, stage: 'SUBMITTED' }, config.searchFields);
  const daily = await rows(
    `SELECT to_char(a.submitted_at AT TIME ZONE $${w.params.length + 1}, 'YYYY-MM-DD') AS day, count(*) AS n
     FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql} AND a.submitted_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`,
    [...w.params, form.timezone],
    db,
  );
  return ok({
    form: { id: form.id, name: form.name, state: form.state, targetCount: target, hardCap: form.hard_cap, submittedCount: form.submitted_count, opensAt: form.opens_at, closesAt: form.closes_at },
    counts: {
      registered,
      registeredWithoutApplication: withoutApplication,
      notStarted: counts.not_started,
      inProgress: counts.in_progress,
      submitted: counts.submitted,
      applications: counts.applications,
      target,
      remaining: target === null ? null : Math.max(0, target - counts.submitted),
      achievement: target ? Math.round((counts.submitted / target) * 1000) / 10 : null,
    },
    cards: config.cards,
    charts,
    daily,
  });
});

api.get(
  '/manage/reports/group',
  { auth: 'staff', anyPermission: ['reports.view', 'applications.view', 'dashboard.view'], summary: 'Counts of applications grouped by a field (any configured field, not hard-coded)', query: statsQuery.extend({ key: z.string().max(61), stage: z.enum(STAGES).optional() }) },
  async ({ db, staff, query }) => {
    const { form, catalog } = await context(db, staff, query.formId);
    const { config } = await configFor(db, form.id, staff.id, catalog);
    const criteria: Criteria = { formId: form.id, stage: query.stage, search: query.search, filters: query.filters, versionId: query.versionId, reviewStatus: query.reviewStatus, trash: false };
    const labels = await labelsFor(db, form.id);
    const data = await groupCounts(db, staff, catalog, criteria, config.searchFields, query.key, labels);
    const field = SYSTEM_COLUMNS.find((c) => c.key === query.key) ?? catalog.find((f) => f.key === query.key)!;
    return ok({ field: { key: field.key, label: field.label, type: field.type }, data, total: data.reduce((s, d) => s + d.count, 0) });
  },
);

const REPORT_STAGE: Record<string, string> = { NOT_STARTED: 'Not started', IN_PROGRESS: 'In progress', DRAFT: 'Drafts', SUBMITTED: 'Submitted' };

/* The same counts as a file to keep or print: Excel, PDF or CSV. */
api.get(
  '/manage/reports/group/download',
  {
    auth: 'staff',
    anyPermission: ['reports.view', 'applications.view', 'dashboard.view'],
    summary: 'Counts of applications grouped by a field, as an Excel, PDF or CSV file',
    query: statsQuery.extend({ key: z.string().max(61), stage: z.enum(STAGES).optional(), format: z.enum(FILE_FORMAT_KEYS) }),
  },
  async ({ db, staff, query, req }) => {
    const { form, catalog } = await context(db, staff, query.formId);
    const { config } = await configFor(db, form.id, staff.id, catalog);
    const criteria: Criteria = { formId: form.id, stage: query.stage, search: query.search, filters: query.filters, versionId: query.versionId, reviewStatus: query.reviewStatus, trash: false };
    const labels = await labelsFor(db, form.id);
    const data = await groupCounts(db, staff, catalog, criteria, config.searchFields, query.key, labels);
    const field = SYSTEM_COLUMNS.find((c) => c.key === query.key) ?? catalog.find((f) => f.key === query.key)!;
    const total = data.reduce((s, d) => s + d.count, 0);
    const share = (n: number) => (total ? `${Math.round((n / total) * 1000) / 10}%` : '0%');
    const now = utcToZoned(new Date(), form.timezone);
    const file = await tableFile(query.format, {
      title: `${form.name}: ${field.label}`,
      about: [
        `${total} ${total === 1 ? 'answer' : 'answers'} · ${query.stage ? `stage: ${REPORT_STAGE[query.stage]}` : 'all stages'}`,
        `Downloaded by ${staff.name} on ${now.replace('T', ' ')} (${form.timezone})`,
      ],
      header: [field.label, 'Count', 'Share'],
      body: [...data.map((d) => [d.label, String(d.count), share(d.count)]), ['Total', String(total), total ? '100%' : '0%']],
      numeric: [false, true, true],
      footer: `${staff.project.name} · ${form.name}`,
      sheet: 'Report',
    });
    await audit(db, req, {
      projectId: staff.project.id,
      action: 'report.downloaded',
      resource: 'form',
      resourceId: form.id,
      actor: staffActor(staff),
      details: { formId: form.id, key: field.key, field: field.label, format: query.format, stage: query.stage ?? null },
    });
    const name = `report-${field.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'field'}-${now.slice(0, 10)}.${FILE_FORMATS[query.format].extension}`;
    return custom((res) => {
      res.setHeader('Content-Type', FILE_FORMATS[query.format].mime);
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(file);
    });
  },
);

/* Form progress: drafts by page status, for following up incomplete applications. */
api.get('/manage/progress', { auth: 'staff', permission: 'progress.view', summary: 'Page-wise progress of drafts', query: z.object({ formId: uuid('Form') }) }, async ({ db, staff, query }) => {
  const { form, catalog } = await context(db, staff, query.formId);
  const w = buildWhere(staff, catalog, { formId: form.id, stage: 'DRAFT', filters: [], trash: false }, []);
  const pages = await rows(
    `SELECT p ->> 'id' AS id, max(p ->> 'title') AS title,
            count(*) FILTER (WHERE p ->> 'status' = 'complete') AS complete,
            count(*) FILTER (WHERE p ->> 'status' = 'in_progress') AS in_progress,
            count(*) FILTER (WHERE p ->> 'status' = 'not_started') AS not_started
     FROM applications a JOIN form_versions v ON v.id = a.version_id, jsonb_array_elements(coalesce(a.progress -> 'pages', '[]')) AS p
     WHERE ${w.sql} GROUP BY 1 ORDER BY min(a.created_at)`,
    w.params,
    db,
  );
  const buckets = await one(
    `SELECT count(*) FILTER (WHERE a.progress_percent = 0) AS p0, count(*) FILTER (WHERE a.progress_percent BETWEEN 1 AND 49) AS p1_49,
            count(*) FILTER (WHERE a.progress_percent BETWEEN 50 AND 99) AS p50_99, count(*) FILTER (WHERE a.progress_percent = 100) AS p100,
            count(*) FILTER (WHERE a.last_activity_at < now() - interval '48 hours') AS inactive_48h
     FROM applications a JOIN form_versions v ON v.id = a.version_id WHERE ${w.sql}`,
    w.params,
    db,
  );
  /* Field-wise: how many drafts have answered each field (only fields the member may view unmasked). */
  const keys = catalog.filter((f) => f.current && ['view', 'edit'].includes(f.level) && !['calculated', 'generated_id'].includes(f.type)).map((f) => f.key);
  const fieldCounts = keys.length
    ? await rows<{ key: string; answered: number; total: number }>(
        `SELECT k.key, count(*) FILTER (WHERE a.answers ? k.key) AS answered, count(*) AS total
         FROM applications a JOIN form_versions v ON v.id = a.version_id, unnest($${w.params.length + 1}::text[]) AS k(key)
         WHERE ${w.sql} GROUP BY k.key`,
        [...w.params, keys],
        db,
      )
    : [];
  const fields = keys.map((k) => {
    const c = fieldCounts.find((x) => x.key === k);
    return { key: k, label: catalog.find((f) => f.key === k)!.label, answered: c?.answered ?? 0, total: c?.total ?? 0 };
  });
  return ok({ pages, buckets, fields });
});

/* ------------------------------------------------------------------------------------------- dashboard settings */

api.get('/manage/dashboard-config', { auth: 'staff', permission: 'applications.view', summary: 'The listing configuration in force (and the project default)', query: z.object({ formId: uuid('Form') }) }, async ({ db, staff, query }) => {
  const { form, catalog } = await context(db, staff, query.formId);
  const mine = await configFor(db, form.id, staff.id, catalog);
  const project = await one<{ config: DashboardConfig }>(`SELECT config FROM dashboard_configurations WHERE form_id = $1 AND user_id IS NULL`, [form.id], db);
  return ok({
    config: mine.config,
    source: mine.source,
    projectConfig: usableConfig(project?.config, catalog),
    fields: catalog.filter((f) => f.level !== 'none').map((f) => ({ key: f.key, label: f.label, type: f.type, level: f.level, current: f.current, listable: f.listable, searchable: f.searchable, exportLevel: f.exportLevel })),
    systemColumns: SYSTEM_COLUMNS,
  });
});

api.put(
  '/manage/dashboard-config',
  {
    auth: 'staff',
    permission: 'applications.view',
    summary: 'Save the project default (dashboard_settings.manage) or personal preferences',
    body: z.object({ formId: uuid('Form'), scope: z.enum(['project', 'user']), config: dashboardConfigSchema.nullable() }).strict(),
  },
  async ({ db, staff, body, req }) => {
    if (body.scope === 'project' && !staff.access.can('dashboard_settings.manage')) throw AppError.forbidden('You cannot change the project dashboard.');
    const { form, catalog } = await context(db, staff, body.formId);
    const userId = body.scope === 'user' ? staff.id : null;
    if (!body.config) {
      await db.query(`DELETE FROM dashboard_configurations WHERE form_id = $1 AND user_id IS NOT DISTINCT FROM $2`, [form.id, userId]);
      return ok(null, 'Reset to default');
    }
    const unknown = unknownKeys(body.config, catalog);
    if (unknown.length) throw AppError.validation(unknown.map((k) => ({ field: 'body.config', message: `Unknown field ${k}` })));
    const badFilters = filterProblems(body.config, catalog);
    if (badFilters.length) throw AppError.validation(badFilters.map((message) => ({ field: 'body.config.filters', message })));
    await db.query(
      `INSERT INTO dashboard_configurations (project_id, form_id, user_id, config, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (form_id, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid)) DO UPDATE SET config = EXCLUDED.config, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [staff.project.id, form.id, userId, JSON.stringify(body.config), staff.id],
    );
    if (body.scope === 'project')
      await audit(db, req, { projectId: staff.project.id, action: 'dashboard.config_changed', resource: 'form', resourceId: form.id, actor: staffActor(staff) });
    return ok(null, 'Dashboard saved');
  },
);

/* ------------------------------------------------------------------------------------------------------ details */

async function appFor(db: Db, staff: StaffContext, id: string, opts: { lock?: boolean; trash?: boolean } = {}): Promise<AppRecord> {
  const a = await one<AppRecord>(`${SELECT} WHERE a.id = $1 ${opts.lock ? 'FOR UPDATE OF a' : ''}`, [id], db);
  if (!a || (!opts.trash && a.deleted_at)) throw AppError.notFound('Application not found');
  if (!staff.access.formAllowed(a.form_id)) throw AppError.notFound('Application not found');
  if (staff.access.assignedOnlyFor(a.form_id)) {
    const mine = await one(`SELECT 1 FROM application_assignments WHERE application_id = $1 AND membership_id = $2`, [id, staff.membershipId], db);
    if (!mine) throw AppError.notFound('Application not found');
  }
  return a;
}

api.get('/manage/applications/:id', { auth: 'staff', permission: 'applications.view', summary: 'One application with the answers the member may see', params: idParams }, async ({ db, staff, params }) => {
  const a = await appFor(db, staff, params.id, { trash: true });
  if (a.deleted_at && !staff.access.can('applications.restore') && !staff.access.can('applications.purge')) throw AppError.notFound('Application not found');
  const v = await versionById(db, a.version_id);
  const catalog = await catalogOf(db, a.form_id, staff.access);
  const labels = await labelsFor(db, a.form_id);
  const levelOf = (k: string) => catalog.find((c) => c.key === k)?.level ?? 'none';
  const docs = staff.access.can('documents.view')
    ? await rows<{ id: string; field_key: string; original_name: string; mime_type: string; size_bytes: number; created_at: Date }>(
        `SELECT id, field_key, original_name, mime_type, size_bytes, created_at FROM application_documents WHERE application_id = $1 ORDER BY created_at`,
        [a.id],
        db,
      )
    : [];
  const pages = v.schema.pages.map((p) => ({
    id: p.id,
    title: p.title,
    sections: p.sections.map((s) => ({
      id: s.id,
      title: s.title,
      fields: s.fields
        .filter((f) => !['heading', 'paragraph', 'divider'].includes(f.type))
        .filter((f) => levelOf(f.key) !== 'none')
        .map((f) => {
          const level = levelOf(f.key);
          const raw = a.answers[f.key];
          const text = displayValue({ key: f.key, type: f.type }, raw, labels, a.version_id, a.answer_labels);
          return {
            key: f.key,
            label: f.label,
            type: f.type,
            level,
            text: visibleValue(level, text),
            /* The stored value, for editing: only for fields the member may edit or view unmasked. */
            value: levelRank(level) >= levelRank('view') ? (raw ?? null) : null,
            documents: ['file', 'image', 'signature'].includes(f.type) && level !== 'masked' ? docs.filter((d) => Array.isArray(raw) && (raw as string[]).includes(d.id)) : [],
            repeater: f.type === 'repeater' && levelRank(level) >= levelRank('view') ? { fields: f.repeater?.fields.map((c) => ({ key: c.key, label: c.label, type: c.type })) ?? [] } : undefined,
          };
        }),
    })),
  }));
  /* Answers of fields the current version no longer has (kept from earlier versions). */
  const known = new Set(locatedFields(v.schema).map((x) => x.field.key));
  const other = Object.keys(a.answers)
    .filter((k) => !known.has(k) && levelOf(k) !== 'none')
    .map((k) => {
      const f = catalog.find((c) => c.key === k)!;
      return { key: k, label: f.label, type: f.type, level: f.level, text: visibleValue(f.level, displayValue(f, a.answers[k], labels, a.version_id, a.answer_labels)) };
    });
  const history = await rows<{ seq: number; kind: string; changes: { key: string; from?: unknown; to?: unknown }[]; actor_label: string | null; created_at: Date }>(
    `SELECT seq, kind, changes, actor_label, created_at FROM application_history WHERE application_id = $1 ORDER BY seq DESC LIMIT 100`,
    [a.id],
    db,
  );
  const assignees = await rows(
    `SELECT aa.membership_id, u.name, u.email FROM application_assignments aa JOIN project_memberships m ON m.id = aa.membership_id JOIN users u ON u.id = m.user_id WHERE aa.application_id = $1`,
    [a.id],
    db,
  );
  /* The members assignments name: entries hold membership ids (a list; one per entry in those written before). */
  const idsOf = (v: unknown): string[] => [v].flat().filter((x): x is string => typeof x === 'string');
  const assigned = history.flatMap((h) => h.changes.filter((c) => c.key === '@assignee').flatMap((c) => [...idsOf(c.from), ...idsOf(c.to)]));
  const members = new Map(
    assigned.length
      ? (
          await rows<{ id: string; name: string }>(`SELECT m.id, u.name FROM project_memberships m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1::uuid[])`, [[...new Set(assigned)]], db)
        ).map((m) => [m.id, m.name])
      : [],
  );
  const namesOf = (v: unknown) => idsOf(v).map((m) => members.get(m) ?? 'Former member').sort().join(', ') || null;
  const settings = staff.project.settings as { statuses?: string[] };
  /* For corrections: the application's own version and the master items it uses (editors only). */
  const editing = staff.access.can('applications.edit') && !a.deleted_at ? { schema: v.schema, masters: await mastersFor(db, v.schema) } : null;
  return ok({
    editing,
    application: {
      id: a.id,
      formId: a.form_id,
      number: a.application_number,
      status: a.status,
      stage: stageOf(a),
      reviewStatus: a.review_status,
      progressPercent: a.progress_percent,
      progress: a.progress,
      versionNo: a.version_no,
      revision: a.revision,
      candidate: a.candidate_id ? { name: a.candidate_name, email: a.candidate_email, mobile: a.candidate_mobile } : null,
      submittedAt: a.submitted_at,
      createdAt: a.created_at,
      updatedAt: a.last_activity_at,
      deletedAt: a.deleted_at,
    },
    pages,
    otherAnswers: other,
    history: history.map((h) => ({
      ...h,
      changes: h.changes.map((c) => {
        /* Not answers: the review status and the assignment, which whoever sees the application sees. */
        if (c.key === '@review') return { key: c.key, label: 'Review status', from: String(c.from ?? 'New'), to: String(c.to ?? 'New') };
        if (c.key === '@assignee') return { key: c.key, label: 'Assigned to', from: namesOf(c.from), to: namesOf(c.to) };
        const level = levelOf(c.key);
        const f = catalog.find((x) => x.key === c.key);
        const show = (v: unknown) => (level === 'none' ? null : level === 'masked' ? maskValue(v) : f ? displayValue(f, v as AnswerValue, labels, a.version_id) : String(v ?? ''));
        return { key: c.key, label: f?.label ?? c.key, from: 'from' in c ? show(c.from) : undefined, to: 'to' in c ? show(c.to) : undefined };
      }),
    })),
    assignees,
    statuses: settings.statuses ?? DEFAULT_STATUSES,
    permissions: {
      edit: staff.access.can('applications.edit') && !a.deleted_at,
      changeStatus: staff.access.can('applications.change_status') && a.status === 'SUBMITTED' && !a.deleted_at,
      assign: staff.access.can('applications.assign') && !a.deleted_at,
      delete: staff.access.can('applications.delete') && !a.deleted_at,
      restore: staff.access.can('applications.restore') && !!a.deleted_at,
      purge: staff.access.can('applications.purge') && !!a.deleted_at,
      documents: staff.access.can('documents.view'),
    },
  });
});

export const DEFAULT_STATUSES = ['Under review', 'Shortlisted', 'Accepted', 'Rejected', 'On hold'];

/* Corrections by staff: only fields the member may edit; checked like the candidate's answers; history keeps from → to. */
api.patch(
  '/manage/applications/:id',
  {
    auth: 'staff',
    permission: 'applications.edit',
    summary: 'Correct answers of an application',
    params: idParams,
    body: z.object({ answers: z.record(z.string().max(60), z.unknown()).refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 200, 'Give the answers to change'), revision: z.number().int().min(1) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const a = await appFor(db, staff, params.id, { lock: true });
    if (body.revision !== a.revision) throw AppError.conflict('The application was changed in the meantime. Reload it.', ERROR_CODES.STALE_REVISION, { revision: a.revision });
    const catalog = await catalogOf(db, a.form_id, staff.access);
    const denied = Object.keys(body.answers).filter((k) => catalog.find((c) => c.key === k)?.level !== 'edit');
    if (denied.length) throw AppError.forbidden(`You cannot change: ${denied.join(', ')}`);
    const v = await versionById(db, a.version_id);
    const form = await formById(db, a.form_id);
    const ctx = { today: todayFor(form), masters: await mastersFor(db, v.schema) };
    const r = checkAnswers(v.schema, body.answers, { ctx, stored: a.answers, scope: { kind: 'patch' } });
    if (r.unknown.length) throw AppError.validation(r.unknown.map((k) => ({ field: `answers.${k}`, message: 'Unknown field' })));
    if (Object.keys(r.errors).length) throw AppError.validation(Object.entries(r.errors).map(([k, m]) => ({ field: `answers.${k}`, message: m })));
    /* A submitted application must still be complete after the correction. */
    if (a.status === 'SUBMITTED') {
      const full = checkAnswers(v.schema, {}, { ctx, stored: r.answers, scope: { kind: 'all' } });
      delete full.errors._eligibility;
      const blocking = Object.entries(full.errors).filter(([k]) => k in body.answers || !(k in a.answers));
      if (blocking.length) throw AppError.validation(blocking.map(([k, m]) => ({ field: `answers.${k}`, message: m })));
    }
    const changes = Object.keys({ ...a.answers, ...r.answers })
      .filter((k) => JSON.stringify(a.answers[k] ?? null) !== JSON.stringify(r.answers[k] ?? null))
      .map((k) => ({ key: k, from: a.answers[k] ?? null, to: r.answers[k] ?? null }));
    if (!changes.length) return ok({ revision: a.revision }, 'Nothing changed');
    const progress = progressOf(v.schema, r.answers, ctx);
    /* The labels kept from the submission follow the corrected answers only. */
    let snapshot = a.answer_labels;
    if (a.status === 'SUBMITTED') {
      const fresh = labelSnapshot(v.schema, r.answers, ctx.masters);
      snapshot = { ...(a.answer_labels ?? {}) };
      for (const c of changes) {
        if (fresh[c.key] !== undefined) snapshot[c.key] = fresh[c.key]!;
        else delete snapshot[c.key];
      }
    }
    const updated = await one<{ revision: number }>(
      `UPDATE applications SET answers = $2, progress = $3, progress_percent = $4, answered_count = $5, answer_labels = $6, revision = revision + 1 WHERE id = $1 RETURNING revision`,
      [a.id, JSON.stringify(r.answers), JSON.stringify(progress), progress.percent, progress.answered, snapshot ? JSON.stringify(snapshot) : null],
      db,
    );
    await db.query(
      `INSERT INTO application_history (project_id, application_id, kind, changes, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'EDITED', $3, 'STAFF', $4, $5)`,
      [staff.project.id, a.id, JSON.stringify(changes), staff.id, `${staff.name} <${staff.email}>`],
    );
    await audit(db, req, { projectId: staff.project.id, action: 'application.edited', resource: 'application', resourceId: a.id, actor: staffActor(staff), details: { fields: changes.map((c) => c.key) } });
    return ok({ revision: updated!.revision }, 'Application updated');
  },
);

api.post(
  '/manage/applications/:id/status',
  { auth: 'staff', permission: 'applications.change_status', summary: 'Change the review status', params: idParams, body: z.object({ reviewStatus: z.string().trim().min(1).max(40).nullable() }).strict() },
  async ({ db, staff, params, body, req }) => {
    const a = await appFor(db, staff, params.id, { lock: true });
    if (a.status !== 'SUBMITTED') throw AppError.conflict('Only submitted applications have a review status.');
    const allowed = ((staff.project.settings as { statuses?: string[] }).statuses ?? DEFAULT_STATUSES);
    if (body.reviewStatus !== null && !allowed.includes(body.reviewStatus)) throw AppError.validation([{ field: 'body.reviewStatus', message: 'Unknown status' }]);
    if (a.review_status === body.reviewStatus) return ok(null, 'Unchanged');
    await db.query(`UPDATE applications SET review_status = $2 WHERE id = $1`, [a.id, body.reviewStatus]);
    await db.query(
      `INSERT INTO application_history (project_id, application_id, kind, changes, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'STATUS', $3, 'STAFF', $4, $5)`,
      [staff.project.id, a.id, JSON.stringify([{ key: '@review', from: a.review_status, to: body.reviewStatus }]), staff.id, `${staff.name} <${staff.email}>`],
    );
    const form = await formById(db, a.form_id);
    if (body.reviewStatus)
      await notify(db, {
        projectId: staff.project.id,
        formId: a.form_id,
        event: 'STATUS_CHANGED',
        dedupeKey: `STATUS:${a.id}:${body.reviewStatus}`,
        candidateEmail: a.candidate_email,
        vars: {
          'project.name': staff.project.name,
          'form.name': form.name,
          'form.link': formLink(staff.project.slug, form.slug),
          'form.opensAt': '',
          'form.closesAt': form.closes_at ? utcToZoned(form.closes_at, form.timezone).replace('T', ' ') : '',
          'candidate.name': a.candidate_name ?? '',
          'candidate.email': a.candidate_email ?? '',
          'application.number': a.application_number ?? '',
          'application.status': body.reviewStatus,
          'application.submittedAt': a.submitted_at ? utcToZoned(a.submitted_at, form.timezone).replace('T', ' ') : '',
          'application.progress': String(a.progress_percent),
        },
      });
    await audit(db, req, { projectId: staff.project.id, action: 'application.status_changed', resource: 'application', resourceId: a.id, actor: staffActor(staff), details: { from: a.review_status, to: body.reviewStatus } });
    return ok(null, 'Status changed');
  },
);

api.put(
  '/manage/applications/:id/assignees',
  { auth: 'staff', permission: 'applications.assign', summary: 'Assign the application to members', params: idParams, body: z.object({ membershipIds: z.array(uuid()).max(20) }).strict() },
  async ({ db, staff, params, body, req }) => {
    const a = await appFor(db, staff, params.id, { lock: true });
    const ids = [...new Set(body.membershipIds)];
    if (ids.length) {
      const found = await rows<{ id: string }>(`SELECT id FROM project_memberships WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'`, [ids], db);
      if (found.length !== ids.length) throw AppError.validation([{ field: 'body.membershipIds', message: 'Unknown or inactive member' }]);
    }
    const before = (await rows<{ membership_id: string }>(`SELECT membership_id FROM application_assignments WHERE application_id = $1`, [a.id], db)).map((x) => x.membership_id);
    if (before.length === ids.length && before.every((m) => ids.includes(m))) return ok(null, 'Unchanged');
    await db.query(`DELETE FROM application_assignments WHERE application_id = $1`, [a.id]);
    for (const m of ids)
      await db.query(`INSERT INTO application_assignments (project_id, application_id, membership_id, assigned_by) VALUES ($1, $2, $3, $4)`, [staff.project.id, a.id, m, staff.id]);
    await db.query(
      `INSERT INTO application_history (project_id, application_id, kind, changes, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'ASSIGNED', $3, 'STAFF', $4, $5)`,
      [staff.project.id, a.id, JSON.stringify([{ key: '@assignee', from: before, to: ids }]), staff.id, `${staff.name} <${staff.email}>`],
    );
    await audit(db, req, { projectId: staff.project.id, action: 'application.assigned', resource: 'application', resourceId: a.id, actor: staffActor(staff), details: { membershipIds: ids } });
    return ok(null, 'Assignment saved');
  },
);

api.get(
  '/manage/applications/:id/documents/:docId',
  { auth: 'staff', permission: ['applications.view', 'documents.view'], summary: 'A short-lived link to an uploaded document', params: z.object({ id: uuid(), docId: uuid() }) },
  async ({ db, staff, params, req }) => {
    const a = await appFor(db, staff, params.id, { trash: true });
    const doc = await one<{ id: string; field_key: string }>(`SELECT id, field_key FROM application_documents WHERE id = $1 AND application_id = $2`, [params.docId, a.id], db);
    if (!doc) throw AppError.notFound('Document not found');
    const catalog = await catalogOf(db, a.form_id, staff.access);
    const level = catalog.find((c) => c.key === doc.field_key)?.level ?? 'none';
    if (levelRank(level) < levelRank('view')) throw AppError.notFound('Document not found');
    await audit(db, req, { projectId: staff.project.id, action: 'document.opened', resource: 'application_document', resourceId: doc.id, actor: staffActor(staff), details: { applicationId: a.id } });
    return ok({ url: `/api/v1/files/${signFileLink({ kind: 'doc', id: doc.id, pid: staff.project.id })}` });
  },
);

/* ---------------------------------------------------------------------------------------------------------- trash */

api.delete('/manage/applications/:id', { auth: 'staff', permission: 'applications.delete', summary: 'Move an application to the trash', params: idParams }, async ({ db, staff, params, req }) => {
  const a = await appFor(db, staff, params.id, { lock: true });
  await db.query(`UPDATE applications SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [a.id, staff.id]);
  await db.query(`INSERT INTO application_history (project_id, application_id, kind, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'DELETED', 'STAFF', $3, $4)`, [staff.project.id, a.id, staff.id, `${staff.name} <${staff.email}>`]);
  await audit(db, req, { projectId: staff.project.id, action: 'application.trashed', resource: 'application', resourceId: a.id, actor: staffActor(staff), details: { number: a.application_number } });
  return ok(null, 'Moved to the trash');
});

api.post('/manage/applications/:id/restore', { auth: 'staff', permission: 'applications.restore', summary: 'Restore an application from the trash', params: idParams }, async ({ db, staff, params, req }) => {
  const a = await appFor(db, staff, params.id, { lock: true, trash: true });
  if (!a.deleted_at) throw AppError.conflict('This application is not in the trash.');
  /* While it was in the trash its unique answers were free: one taken since then would make a duplicate. */
  if (a.status === 'SUBMITTED') {
    const v = await versionById(db, a.version_id);
    const taken = await takenUniqueAnswers(db, { id: a.id, projectId: staff.project.id, formId: a.form_id }, v.schema, a.answers);
    if (taken.length)
      throw AppError.conflict(
        `This application cannot be restored: its ${taken.map((t) => `“${t.field.label}”`).join(', ')} ${taken.length === 1 ? 'is' : 'are'} now used by ${[...new Set(taken.map((t) => t.takenBy ?? 'another application'))].join(', ')}. Change or delete that application first.`,
        ERROR_CODES.CONFLICT,
        { taken: taken.map((t) => ({ field: t.field.key, label: t.field.label, takenBy: t.takenBy })) },
      );
  }
  await db.query(`UPDATE applications SET deleted_at = NULL, deleted_by = NULL WHERE id = $1`, [a.id]);
  await db.query(`INSERT INTO application_history (project_id, application_id, kind, actor_kind, actor_id, actor_label) VALUES ($1, $2, 'RESTORED', 'STAFF', $3, $4)`, [staff.project.id, a.id, staff.id, `${staff.name} <${staff.email}>`]);
  await audit(db, req, { projectId: staff.project.id, action: 'application.restored', resource: 'application', resourceId: a.id, actor: staffActor(staff) });
  return ok(null, 'Restored');
});

/* Permanent deletion of a trashed application and its files; its number is never given again. */
api.delete('/manage/trash/:id', { auth: 'staff', permission: 'applications.purge', summary: 'Delete a trashed application permanently', params: idParams }, async ({ db, staff, params, req }) => {
  const a = await appFor(db, staff, params.id, { lock: true, trash: true });
  if (!a.deleted_at) throw AppError.conflict('Move the application to the trash first.');
  const docs = await rows<{ storage_key: string; size_bytes: number }>(`SELECT storage_key, size_bytes FROM application_documents WHERE application_id = $1`, [a.id], db);
  await db.query(`DELETE FROM applications WHERE id = $1`, [a.id]);
  if (a.status === 'SUBMITTED') await db.query(`UPDATE forms SET submitted_count = greatest(0, submitted_count - 1) WHERE id = $1`, [a.form_id]);
  const bytes = docs.reduce((s, d) => s + d.size_bytes, 0);
  if (bytes) await db.query(`UPDATE projects SET storage_bytes = greatest(0, storage_bytes - $2) WHERE id = $1`, [staff.project.id, bytes]);
  db.afterCommit(async () => {
    for (const d of docs) await storage.remove(d.storage_key).catch(() => undefined);
  });
  await audit(db, req, { projectId: staff.project.id, action: 'application.purged', resource: 'application', resourceId: a.id, actor: staffActor(staff), details: { number: a.application_number, documents: docs.length } });
  return ok(null, 'Deleted permanently');
});

void criteriaSchema;
