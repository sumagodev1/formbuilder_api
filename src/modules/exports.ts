import { z } from 'zod';
import { config } from '../config';
import { one, rows, withSystem, withTenant, type Db } from '../db/pool';
import { catalogOf, displayValue, labelsFor, SYSTEM_COLUMNS, visibleValue } from '../applications/catalog';
import { configFor } from '../applications/dashboard-config';
import { buildWhere, criteriaSchema, type Criteria } from '../applications/query';
import { formById } from '../forms/service';
import { Api } from '../http/api';
import { loadRoles, type StaffContext } from '../http/auth';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { idParams } from '../lib/text';
import { signFileLink } from '../lib/tokens';
import { logger } from '../lib/logger';
import { toCsv, toXlsx } from '../lib/xlsx';
import { Access } from '../rbac/access';
import { levelRank } from '../rbac/permissions';
import { audit, staffActor } from '../services/audit';
import { storage } from '../services/storage';
import { loadProjectPlan } from '../subscriptions/plans';
import { stageOf, type AppRecord } from './applications';
import { utcToZoned } from '../lib/dates';

/*
 * Exports of applications (CSV / Excel) as background jobs: the columns the member chose among those they may see (masked
 * fields are exported masked, hidden ones never), the same filters and record scope as the listing, historical labels.
 * The file is private (projects/{id}/exports/…), expires, and is downloaded only by the member who asked for it, with the
 * export permission checked again at download.
 */
export const exportsApi = new Api('Exports');
const api = exportsApi;

const exportBody = criteriaSchema.extend({
  format: z.enum(['CSV', 'XLSX']),
  columns: z.array(z.string().max(61)).min(1).max(150),
});
type ExportParams = z.infer<typeof exportBody>;

api.post('/manage/exports', { auth: 'staff', permission: ['applications.view', 'applications.export'], summary: 'Start an export', status: 201, body: exportBody }, async ({ db, staff, body, req }) => {
  if (body.trash) throw AppError.validation([{ field: 'body.trash', message: 'The trash cannot be exported' }]);
  const form = await formById(db, body.formId);
  if (!staff.access.formAllowed(form.id)) throw AppError.notFound('Form not found');
  const catalog = await catalogOf(db, form.id, staff.access);
  const bad = body.columns.filter((k) => !k.startsWith('@') && !catalog.some((f) => f.key === k && f.exportLevel !== 'none'));
  if (bad.length) throw AppError.forbidden(`You cannot export: ${bad.join(', ')}`);
  const job = await one<{ id: string }>(
    `INSERT INTO export_jobs (project_id, form_id, requested_by, format, params, expires_at) VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING id`,
    [staff.project.id, form.id, staff.id, body.format, JSON.stringify(body), config.exportTtlHours],
    db,
  );
  await audit(db, req, { projectId: staff.project.id, action: 'applications.export_requested', resource: 'export', resourceId: job!.id, actor: staffActor(staff), details: { formId: form.id, format: body.format, columns: body.columns, filters: body.filters.length, stage: body.stage } });
  db.afterCommit(() => void runExports().catch((err) => logger.error({ err }, 'export failed')));
  return created({ id: job!.id, status: 'PENDING' }, 'Export started');
});

api.get('/manage/exports', { auth: 'staff', permission: 'applications.export', summary: 'My recent exports' }, async ({ db, staff }) =>
  ok(
    await rows(
      `SELECT e.id, e.form_id, f.name AS form_name, e.format, e.status, e.row_count, e.error, e.created_at, e.finished_at, e.expires_at, (e.expires_at <= now()) AS expired
       FROM export_jobs e JOIN forms f ON f.id = e.form_id WHERE e.requested_by = $1 ORDER BY e.created_at DESC LIMIT 20`,
      [staff.id],
      db,
    ),
  ),
);

api.get('/manage/exports/:id', { auth: 'staff', permission: 'applications.export', summary: 'One export (and a short-lived download link when ready)', params: idParams }, async ({ db, staff, params, req }) => {
  const e = await one<{ id: string; status: string; row_count: number | null; error: string | null; expired: boolean; format: string }>(
    `SELECT id, status, row_count, error, (expires_at <= now()) AS expired, format FROM export_jobs WHERE id = $1 AND requested_by = $2`,
    [params.id, staff.id],
    db,
  );
  if (!e) throw AppError.notFound('Export not found');
  let url: string | null = null;
  if (e.status === 'DONE' && !e.expired) {
    url = `/api/v1/files/${signFileLink({ kind: 'export', id: e.id, pid: staff.project.id })}`;
    await audit(db, req, { projectId: staff.project.id, action: 'applications.export_downloaded', resource: 'export', resourceId: e.id, actor: staffActor(staff) });
  }
  return ok({ ...e, url });
});

const SYSTEM_LABEL = new Map<string, string>(SYSTEM_COLUMNS.map((c) => [c.key, c.label]));

async function buildFile(db: Db, staff: StaffContext, p: ExportParams): Promise<{ data: Buffer; count: number }> {
  const form = await formById(db, p.formId);
  if (!staff.access.formAllowed(form.id)) throw new Error('The member no longer has access to this form');
  const catalog = await catalogOf(db, form.id, staff.access);
  const { config: dash } = await configFor(db, form.id, staff.id, catalog);
  const criteria: Criteria = { formId: form.id, stage: p.stage, reviewStatus: p.reviewStatus, versionId: p.versionId, search: p.search, filters: p.filters, trash: false };
  const w = buildWhere(staff, catalog, criteria, dash.searchFields);
  const labels = await labelsFor(db, form.id);
  const columns = p.columns.filter((k) => (k.startsWith('@') ? SYSTEM_LABEL.has(k) : catalog.some((f) => f.key === k && f.exportLevel !== 'none')));
  const header = columns.map((k) => SYSTEM_LABEL.get(k) ?? catalog.find((f) => f.key === k)!.label);
  const out: string[][] = [];
  const tz = form.timezone;
  const when = (d: Date | null) => (d ? utcToZoned(d, tz).replace('T', ' ') : '');
  for (let offset = 0; ; offset += 1000) {
    const batch = await rows<AppRecord>(
      `SELECT a.id, a.form_id, a.version_id, v.version_no, a.candidate_id, a.status, a.application_number, a.review_status, a.answers, a.answer_labels, a.answered_count,
              a.progress_percent, a.submitted_at, a.created_at, a.last_activity_at, c.name AS candidate_name, c.email AS candidate_email, c.mobile AS candidate_mobile
       FROM applications a JOIN form_versions v ON v.id = a.version_id LEFT JOIN candidates c ON c.id = a.candidate_id
       WHERE ${w.sql} ORDER BY a.created_at, a.id LIMIT 1000 OFFSET ${offset}`,
      w.params,
      db,
    );
    for (const a of batch)
      out.push(
        columns.map((k) => {
          switch (k) {
            case '@number':
              return a.application_number ?? '';
            case '@stage':
              return stageOf(a).replace('_', ' ');
            case '@review':
              return a.review_status ?? '';
            case '@progress':
              return `${a.progress_percent}%`;
            case '@candidate':
              return [a.candidate_name, a.candidate_email, a.candidate_mobile].filter(Boolean).join(' / ');
            case '@submitted':
              return when(a.submitted_at);
            case '@created':
              return when(a.created_at);
            case '@updated':
              return when(a.last_activity_at);
            case '@version':
              return String(a.version_no);
            default: {
              const f = catalog.find((c) => c.key === k)!;
              return visibleValue(f.exportLevel, displayValue(f, a.answers[k], labels, a.version_id, a.answer_labels)) ?? '';
            }
          }
        }),
      );
    if (batch.length < 1000) break;
  }
  const data = p.format === 'CSV' ? toCsv(header, out) : await toXlsx(header, out);
  return { data, count: out.length };
}

let running: Promise<void> | null = null;

/* Runs pending export jobs (one process at a time per job: rows are claimed with SKIP LOCKED). */
export function runExports(): Promise<void> {
  running ??= (async () => {
    try {
      for (;;) {
        const job = await withSystem(async (db) => {
          const j = await one<{ id: string; project_id: string; requested_by: string; format: 'CSV' | 'XLSX'; params: ExportParams }>(
            `SELECT id, project_id, requested_by, format, params FROM export_jobs WHERE status = 'PENDING' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
            [],
            db,
          );
          if (j) await db.query(`UPDATE export_jobs SET status = 'RUNNING' WHERE id = $1`, [j.id]);
          return j;
        });
        if (!job) return;
        try {
          await withTenant(job.project_id, async (db) => {
            /* The requester's authority now (a permission revoked since the request stops the export). */
            const m = await one<{ id: string; user_id: string; name: string; email: string }>(
              `SELECT m.id, u.id AS user_id, u.name, u.email FROM project_memberships m JOIN users u ON u.id = m.user_id
               WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
              [job.requested_by],
              db,
            );
            if (!m) throw new Error('The member no longer has access');
            const plan = await loadProjectPlan(db, job.project_id);
            const access = new Access(await loadRoles(db, m.id, plan?.blocked));
            if (!access.can('applications.export') || !access.can('applications.view')) throw new Error('The export permission was revoked');
            const project = (await one<{ code: string; name: string; slug: string; timezone: string; settings: Record<string, unknown>; active: boolean }>(
              `SELECT code, name, slug, timezone, settings, (status = 'ACTIVE' AND (expires_at IS NULL OR expires_at > now())) AS active FROM projects WHERE id = $1`,
              [job.project_id],
              db,
            ))!;
            /* A project deactivated or expired since the request: the job stops. */
            if (!project.active) throw new Error('The project is not active');
            const staff: StaffContext = { id: m.user_id, name: m.name, email: m.email, sessionId: '', mustChangePassword: false, sessionProjectId: job.project_id, project: { id: job.project_id, ...project }, membershipId: m.id, access, plan };
            const { data, count } = await buildFile(db, staff, { ...job.params, format: job.format });
            const key = storage.exportKey(job.project_id, job.id, job.format === 'CSV' ? 'csv' : 'xlsx');
            await storage.write(key, data, job.format === 'CSV' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            await db.query(`UPDATE export_jobs SET status = 'DONE', row_count = $2, storage_key = $3, finished_at = now() WHERE id = $1`, [job.id, count, key]);
          });
        } catch (err) {
          logger.warn({ err, job: job.id }, 'export job failed');
          await withSystem((db) => db.query(`UPDATE export_jobs SET status = 'FAILED', error = $2, finished_at = now() WHERE id = $1`, [job.id, (err instanceof Error ? err.message : 'failed').slice(0, 500)]));
        }
      }
    } finally {
      running = null;
    }
  })();
  return running;
}

void levelRank;
