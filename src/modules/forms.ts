import { z } from 'zod';
import { one, rows, type Db, type TxClient } from '../db/pool';
import { invalidPatterns, type FormSchema } from '../engine';
import { emptySchema, formSchemaSchema, schemaIssues, type CheckEnv, type SchemaIssue } from '../forms/schema-check';
import { availabilityOf, FORM_COLUMNS, formById, indexFields, mastersFor, versionById, type FormRow } from '../forms/service';
import { Api } from '../http/api';
import type { StaffContext } from '../http/auth';
import { AppError, ERROR_CODES, describeDependencies } from '../http/errors';
import { expiredSql, limitError, projectLimits, requireFeature } from '../subscriptions/plans';
import { created, ok } from '../http/respond';
import { isTimeZone, utcToZoned, zonedToUtc } from '../lib/dates';
import { formSlug, suggestSlug } from '../lib/slug';
import { idParams, localTime, optionalText, text, uuid } from '../lib/text';
import { formLink } from '../notifications/service';
import { appearanceFields } from '../forms/appearance';
import { audit, sameValue, staffActor } from '../services/audit';
import { smsConfigured } from '../services/sms';
import { zodDetails } from '../http/middleware';
import { env } from '../config/env';
import { optionalRichText } from '../lib/rich-html';

/*
 * Forms of the project and their versions. The builder edits the one DRAFT version of a form (created from the published
 * one when editing starts); saving is optimistic (`revision`): a save based on an older revision is refused, so two editors
 * never overwrite each other silently. Publishing checks the schema and the schedule, then atomically supersedes the
 * previous version: published versions are immutable (a database trigger refuses changes), applications stay bound to
 * the version they were started on.
 */
export const formsApi = new Api('Forms');
const api = formsApi;

const AUTH_MODES = ['ANONYMOUS', 'ACCOUNT', 'OTP_EMAIL', 'OTP_MOBILE'] as const;

async function checkEnv(db: Db, formId: string): Promise<CheckEnv> {
  const lists = await rows<{ id: string; is_active: boolean; parent_list_id: string | null }>(`SELECT id, is_active, parent_list_id FROM master_lists`, [], db);
  const keys = await rows<{ key: string; type: string }>(
    `SELECT DISTINCT ON (ff.key) ff.key, ff.type FROM form_fields ff JOIN form_versions v ON v.id = ff.version_id
     WHERE ff.form_id = $1 AND v.status <> 'DRAFT' ORDER BY ff.key, ff.version_no DESC`,
    [formId],
    db,
  );
  return {
    masterLists: new Map(lists.map((l) => [l.id, { active: l.is_active, parentListId: l.parent_list_id }])),
    publishedKeys: new Map(keys.map((k) => [k.key, k.type])),
    smsAvailable: smsConfigured(),
    limits: { pages: env.FORM_MAX_PAGES, fields: env.FORM_MAX_FIELDS },
  };
}

const parseSchema = (raw: unknown): FormSchema => {
  const r = formSchemaSchema.safeParse(raw);
  if (!r.success) throw AppError.validation(zodDetails(r.error.issues, 'schema').slice(0, 50), 'The form structure is not valid');
  return r.data as FormSchema;
};

const projectStatus = async (db: Db) =>
  (await one<{ status: string; expired: boolean; slug: string }>(
    `SELECT status, ${expiredSql('')} AS expired, slug FROM projects WHERE id = app_project()`,
    [],
    db,
  ))!;

function present(f: FormRow, project: { status: string; expired: boolean; slug: string }, extra: Record<string, unknown> = {}) {
  const availability = availabilityOf(f, project);
  return {
    ...f,
    opens_local: f.opens_at ? utcToZoned(f.opens_at, f.timezone) : null,
    closes_local: f.closes_at ? utcToZoned(f.closes_at, f.timezone) : null,
    lifecycle: availability.lifecycle,
    availability,
    public_url: formLink(project.slug, f.slug),
    ...extra,
  };
}

/*
 * With forms.view: every form, as the builder lists them. With applications.view alone: what choosing a form takes (its
 * name and state), of the forms whose applications the member may see.
 */
api.get('/manage/forms', { auth: 'staff', anyPermission: ['forms.view', 'applications.view'], summary: 'Forms of the project (with applications.view alone: the names of the forms whose applications the member may see)' }, async ({ db, staff }) => {
  const project = await projectStatus(db);
  const list = await rows<FormRow & { drafts: number; versions: number; has_draft: boolean; is_default: boolean; published_no: number | null }>(
    `SELECT ${FORM_COLUMNS.split(',').map((c) => `f.${c.trim()}`).join(', ')},
            (SELECT count(*) FROM applications a WHERE a.form_id = f.id AND a.status = 'DRAFT' AND a.deleted_at IS NULL) AS drafts,
            (SELECT count(*) FROM form_versions v WHERE v.form_id = f.id AND v.status <> 'DRAFT') AS versions,
            EXISTS (SELECT 1 FROM form_versions v WHERE v.form_id = f.id AND v.status = 'DRAFT') AS has_draft,
            (SELECT version_no FROM form_versions v WHERE v.id = f.published_version_id) AS published_no,
            (p.default_form_id = f.id) AS is_default
     FROM forms f JOIN projects p ON p.id = f.project_id ORDER BY f.state = 'ARCHIVED', lower(f.name)`,
    [],
    db,
  );
  if (!staff.access.can('forms.view'))
    return ok(
      list
        .filter((f) => staff.access.formAllowed(f.id))
        .map((f) => ({ id: f.id, name: f.name, slug: f.slug, state: f.state, lifecycle: availabilityOf(f, project).lifecycle, published_no: f.published_no, is_default: f.is_default })),
    );
  const isRoot = (f: { is_default: boolean }) => f.is_default;
  return ok(list.map((f) => present(f, project, { public_url: isRoot(f) ? formLink(project.slug, null) : formLink(project.slug, f.slug), form_url: formLink(project.slug, f.slug) })));
});

async function draftOf(db: Db, formId: string) {
  return one<{ id: string; version_no: number; schema: FormSchema; revision: number; updated_at: Date }>(
    `SELECT id, version_no, schema, revision, updated_at FROM form_versions WHERE form_id = $1 AND status = 'DRAFT'`,
    [formId],
    db,
  );
}

async function detail(db: Db, formId: string) {
  const f = await formById(db, formId);
  const project = await projectStatus(db);
  const isDefault = !!(await one(`SELECT 1 FROM projects WHERE id = app_project() AND default_form_id = $1`, [formId], db));
  const draft = await draftOf(db, formId);
  const published = f.published_version_id ? await versionById(db, f.published_version_id) : null;
  const env = await checkEnv(db, formId);
  const working = draft?.schema ?? published?.schema ?? null;
  const aliases = await rows(`SELECT slug, is_primary FROM form_slugs WHERE form_id = $1 ORDER BY is_primary DESC, created_at`, [formId], db);
  const counts = await one(
    `SELECT count(*) FILTER (WHERE status = 'DRAFT' AND deleted_at IS NULL) AS drafts,
            count(*) FILTER (WHERE status = 'SUBMITTED' AND deleted_at IS NULL) AS submitted,
            count(*) FILTER (WHERE deleted_at IS NOT NULL) AS trashed
     FROM applications WHERE form_id = $1`,
    [formId],
    db,
  );
  return present(f, project, {
    is_default: isDefault,
    public_url: formLink(project.slug, isDefault ? null : f.slug),
    form_url: formLink(project.slug, f.slug),
    draft: draft ? { id: draft.id, version_no: draft.version_no, revision: draft.revision, schema: draft.schema, updated_at: draft.updated_at } : null,
    published: published ? { id: published.id, version_no: published.version_no, published_at: published.published_at, schema: published.schema } : null,
    issues: working ? schemaIssues(working, env) : [],
    aliases,
    counts,
  });
}

api.post(
  '/manage/forms',
  {
    auth: 'staff',
    permission: 'forms.create',
    summary: 'Create a form (with an empty draft)',
    status: 201,
    body: z.object({ name: text('Name', 150), slug: formSlug.optional(), description: optionalRichText('Description', 2000), authMode: z.enum(AUTH_MODES).default('ANONYMOUS') }).strict(),
  },
  async ({ db, staff, body, req }) => {
    const slug = body.slug ?? suggestSlug(body.name);
    const id = await createForm(db, staff, { name: body.name, slug, description: body.description ?? null, authMode: body.authMode }, emptySchema());
    await audit(db, req, { projectId: staff.project.id, action: 'form.created', resource: 'form', resourceId: id, actor: staffActor(staff), details: { name: body.name, slug } });
    return created(await detail(db, id), 'Form created');
  },
);

async function createForm(
  db: TxClient,
  staff: StaffContext,
  f: { name: string; slug: string; description: string | null; authMode: string; settings?: Partial<FormRow> },
  schema: FormSchema,
): Promise<string> {
  if (await one(`SELECT 1 FROM form_slugs WHERE slug = $1`, [f.slug], db)) throw AppError.conflict('Another form of this project uses this path.', 'SLUG_TAKEN');
  /* The form limit of the plan (or the project): every form counts, archived ones too. */
  const limits = await projectLimits(db, staff.project.id, true);
  if (limits.max_forms) {
    const n = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM forms WHERE project_id = $1`, [staff.project.id], db))!.n;
    if (n >= limits.max_forms) throw limitError('maxForms', limits.max_forms, limits.plan_name);
  }
  const s = f.settings ?? {};
  const row = await one<{ id: string }>(
    `INSERT INTO forms (project_id, name, slug, description, auth_mode, timezone, messages, branding, application_prefix,
                        allow_draft_view_after_close, allow_edit_after_submit, allow_multiple, grace_minutes, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14) RETURNING id`,
    [
      staff.project.id,
      f.name,
      f.slug,
      f.description,
      f.authMode,
      s.timezone ?? staff.project.timezone,
      JSON.stringify(s.messages ?? {}),
      JSON.stringify(s.branding ?? {}),
      s.application_prefix ?? staff.project.code.replace(/[^A-Z0-9-]/g, '').slice(0, 12) ?? 'APP',
      s.allow_draft_view_after_close ?? true,
      s.allow_edit_after_submit ?? false,
      s.allow_multiple ?? false,
      s.grace_minutes ?? 0,
      staff.id,
    ],
    db,
  );
  const id = row!.id;
  await db.query(`INSERT INTO form_slugs (project_id, slug, form_id, is_primary) VALUES ($1, $2, $3, true)`, [staff.project.id, f.slug, id]);
  const v = await one<{ id: string }>(
    `INSERT INTO form_versions (project_id, form_id, version_no, status, schema, created_by) VALUES ($1, $2, 1, 'DRAFT', $3, $4) RETURNING id`,
    [staff.project.id, id, JSON.stringify(schema), staff.id],
    db,
  );
  await indexFields(db, staff.project.id, id, v!.id, 1, schema);
  await db.query(`UPDATE projects SET default_form_id = coalesce(default_form_id, $1) WHERE id = $2`, [id, staff.project.id]);
  return id;
}

api.get('/manage/forms/:id', { auth: 'staff', permission: 'forms.view', summary: 'A form with its draft, published version and issues', params: idParams }, async ({ db, params }) =>
  ok(await detail(db, params.id)),
);

/* ------------------------------------------------------------------------------------------------- settings & slug */

const messages = z
  .object({
    comingSoon: optionalText('Coming soon message', 1000),
    closed: optionalText('Closed message', 1000),
    paused: optionalText('Maintenance message', 1000),
    capReached: optionalText('Cap reached message', 1000),
    success: optionalText('Success message', 2000),
    instructions: optionalText('Instructions', 5000),
    terms: optionalText('Terms', 10000),
    privacy: optionalText('Privacy notice', 10000),
  })
  .strict();
const brandingOverride = z
  .object({
    title: optionalText('Title', 150),
    headline: optionalText('Headline', 200),
    subheadline: optionalText('Sub-headline', 300),
    description: optionalRichText('Description', 5000),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    secondaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    buttonColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    bannerAssetId: uuid().nullable().optional(),
    logoAssetId: uuid().nullable().optional(),
    ...appearanceFields,
  })
  .strict();

api.patch(
  '/manage/forms/:id/settings',
  {
    auth: 'staff',
    permission: 'forms.edit',
    summary: 'Form settings: schedule, cap, target, access mode, messages, branding',
    params: idParams,
    body: z
      .object({
        name: text('Name', 150).optional(),
        description: optionalRichText('Description', 2000),
        authMode: z.enum(AUTH_MODES).optional(),
        timezone: z.string().refine(isTimeZone, 'Unknown time zone').optional(),
        opensLocal: localTime().nullable().optional(),
        closesLocal: localTime().nullable().optional(),
        targetCount: z.number().int().min(0).max(100_000_000).nullable().optional(),
        hardCap: z.number().int().min(1).max(100_000_000).nullable().optional(),
        graceMinutes: z.number().int().min(0).max(1440).optional(),
        allowDraftViewAfterClose: z.boolean().optional(),
        allowEditAfterSubmit: z.boolean().optional(),
        allowMultiple: z.boolean().optional(),
        applicationPrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{0,11}$/, 'Prefix: up to 12 capital letters, digits or hyphens').optional(),
        messages: messages.optional(),
        branding: brandingOverride.optional(),
      })
      .strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id, true);
    if (body.authMode === 'OTP_MOBILE' && !smsConfigured()) throw AppError.validation([{ field: 'body.authMode', message: 'Mobile OTP needs an SMS provider (not configured)' }]);
    const tz = body.timezone ?? f.timezone;
    const toUtc = (v: string | null | undefined, current: Date | null) => (v === undefined ? (body.timezone && current ? zonedToUtc(utcToZoned(current, f.timezone), tz) : current) : v === null ? null : zonedToUtc(v, tz));
    const opens = toUtc(body.opensLocal, f.opens_at);
    const closes = toUtc(body.closesLocal, f.closes_at);
    /* Without the plan's modules: no new opening or closing date (one can still be removed), no change of the form's branding. */
    const newDate = (v: string | null | undefined, at: Date | null, was: Date | null) => v !== undefined && v !== null && at?.getTime() !== was?.getTime();
    if (newDate(body.opensLocal, opens, f.opens_at) || newDate(body.closesLocal, closes, f.closes_at)) requireFeature(staff.plan, 'scheduling');
    const branding = body.branding ? stripNull({ ...f.branding, ...body.branding }) : f.branding;
    if (body.branding && JSON.stringify(sorted(branding)) !== JSON.stringify(sorted(f.branding))) requireFeature(staff.plan, 'branding');
    if (opens && closes && closes <= opens) throw AppError.validation([{ field: 'body.closesLocal', message: 'The closing time must be after the opening time' }]);
    /* As they will be saved: one sent alone is compared with the other as it is now. */
    const targetCount = body.targetCount !== undefined ? body.targetCount : f.target_count;
    const hardCap = body.hardCap !== undefined ? body.hardCap : f.hard_cap;
    if ((body.hardCap !== undefined || body.targetCount !== undefined) && hardCap !== null && targetCount !== null && hardCap < targetCount)
      throw AppError.validation([
        body.hardCap !== undefined
          ? { field: 'body.hardCap', message: 'The hard cap is below the target' }
          : { field: 'body.targetCount', message: 'The target is above the hard cap' },
      ]);
    /* The form's settings after the change; the page sends them all, the activity log names only those that changed. */
    const next: Record<string, unknown> = {
      name: body.name ?? f.name,
      description: body.description !== undefined ? body.description : f.description,
      authMode: body.authMode ?? f.auth_mode,
      timezone: tz,
      opensLocal: opens,
      closesLocal: closes,
      targetCount,
      hardCap,
      graceMinutes: body.graceMinutes ?? f.grace_minutes,
      allowDraftViewAfterClose: body.allowDraftViewAfterClose ?? f.allow_draft_view_after_close,
      allowEditAfterSubmit: body.allowEditAfterSubmit ?? f.allow_edit_after_submit,
      allowMultiple: body.allowMultiple ?? f.allow_multiple,
      applicationPrefix: body.applicationPrefix ?? f.application_prefix,
      messages: body.messages ? stripNull({ ...f.messages, ...body.messages }) : f.messages,
      branding,
    };
    const was: Record<string, unknown> = {
      name: f.name,
      description: f.description,
      authMode: f.auth_mode,
      timezone: f.timezone,
      opensLocal: f.opens_at,
      closesLocal: f.closes_at,
      targetCount: f.target_count,
      hardCap: f.hard_cap,
      graceMinutes: f.grace_minutes,
      allowDraftViewAfterClose: f.allow_draft_view_after_close,
      allowEditAfterSubmit: f.allow_edit_after_submit,
      allowMultiple: f.allow_multiple,
      applicationPrefix: f.application_prefix,
      messages: f.messages,
      branding: f.branding,
    };
    const inOrder = (v: unknown) => (v && typeof v === 'object' && !(v instanceof Date) ? sorted(v as Record<string, unknown>) : v);
    const changed = Object.keys(next).filter((k) => !sameValue(inOrder(was[k]), inOrder(next[k])));
    await db.query(
      `UPDATE forms SET name = $2, description = $3, auth_mode = $4, timezone = $5, opens_at = $6, closes_at = $7,
         target_count = $8, hard_cap = $9, grace_minutes = $10, allow_draft_view_after_close = $11, allow_edit_after_submit = $12,
         allow_multiple = $13, application_prefix = $14, messages = $15, branding = $16, updated_by = $17,
         open_notified_at = CASE WHEN $6::timestamptz IS DISTINCT FROM opens_at THEN NULL ELSE open_notified_at END,
         close_notified_at = CASE WHEN $7::timestamptz IS DISTINCT FROM closes_at THEN NULL ELSE close_notified_at END
       WHERE id = $1`,
      [
        f.id,
        next.name,
        next.description,
        next.authMode,
        tz,
        opens,
        closes,
        next.targetCount,
        next.hardCap,
        next.graceMinutes,
        next.allowDraftViewAfterClose,
        next.allowEditAfterSubmit,
        next.allowMultiple,
        next.applicationPrefix,
        JSON.stringify(next.messages),
        JSON.stringify(branding),
        staff.id,
      ],
    );
    await audit(db, req, {
      projectId: staff.project.id,
      action: 'form.settings_changed',
      resource: 'form',
      resourceId: f.id,
      actor: staffActor(staff),
      details: { changed, opensAt: opens?.toISOString() ?? null, closesAt: closes?.toISOString() ?? null, hardCap: next.hardCap, targetCount: next.targetCount },
    });
    return ok(await detail(db, f.id), 'Settings saved');
  },
);

const stripNull = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));
/* The same settings in key order (to compare two of them). */
const sorted = (o: Record<string, unknown> | null | undefined) => Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));

/* A new path; the old one stays an alias (a redirect) of this form, never given to another form. */
api.patch(
  '/manage/forms/:id/slug',
  { auth: 'staff', permission: 'forms.edit', summary: 'Change the public path of a form', params: idParams, body: z.object({ slug: formSlug }).strict() },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id, true);
    if (f.slug === body.slug) return ok(await detail(db, f.id), 'Unchanged');
    const holder = await one<{ form_id: string }>(`SELECT form_id FROM form_slugs WHERE slug = $1 FOR UPDATE`, [body.slug], db);
    if (holder && holder.form_id !== f.id) throw AppError.conflict('Another form of this project uses (or used) this path.', 'SLUG_TAKEN');
    await db.query(`UPDATE form_slugs SET is_primary = false WHERE form_id = $1`, [f.id]);
    if (holder) await db.query(`UPDATE form_slugs SET is_primary = true WHERE slug = $1`, [body.slug]);
    else await db.query(`INSERT INTO form_slugs (project_id, slug, form_id, is_primary) VALUES ($1, $2, $3, true)`, [staff.project.id, body.slug, f.id]);
    await db.query(`UPDATE forms SET slug = $2, updated_by = $3 WHERE id = $1`, [f.id, body.slug, staff.id]);
    await audit(db, req, { projectId: staff.project.id, action: 'form.slug_changed', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { from: f.slug, to: body.slug } });
    return ok(await detail(db, f.id), 'Path changed');
  },
);

/* ------------------------------------------------------------------------------------------------ builder (draft) */

api.post(
  '/manage/forms/:id/validate',
  { auth: 'staff', permission: 'forms.view', summary: 'Check a schema without saving it', params: idParams, body: z.object({ schema: z.unknown() }).strict() },
  async ({ db, params, body }) => {
    await formById(db, params.id);
    const schema = parseSchema(body.schema);
    return ok({ issues: schemaIssues(schema, await checkEnv(db, params.id)) });
  },
);

api.put(
  '/manage/forms/:id/draft',
  {
    auth: 'staff',
    permission: 'forms.edit',
    summary: 'Save the draft version (optimistic: give the revision it was based on; 0 = start a new draft)',
    params: idParams,
    body: z.object({ schema: z.unknown(), revision: z.number().int().min(0) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id, true);
    if (f.state === 'ARCHIVED') throw AppError.conflict('An archived form cannot be edited. Unarchive it first.');
    const schema = parseSchema(body.schema);
    /* Other problems only hold back publication; an invalid pattern is not saved at all (the builder refuses it too). */
    const badPatterns = invalidPatterns(schema);
    if (badPatterns.length) {
      const where = (p: (typeof badPatterns)[number]) => `"${p.field.label || p.field.key}"${p.group ? ` (in "${p.group.label || p.group.key}")` : ''}`;
      throw new AppError(
        422,
        `Invalid regular expression in ${where(badPatterns[0]!)}. Please check the syntax.`,
        ERROR_CODES.VALIDATION_ERROR,
        badPatterns.map((p) => ({ field: p.path, message: `${where(p)}: ${p.problem}` })),
      );
    }
    let draft = await draftOf(db, f.id);
    if (!draft) {
      if (body.revision !== 0) throw AppError.conflict('The draft was published or discarded in the meantime. Reload the form.', ERROR_CODES.STALE_REVISION);
      const no = (await one<{ n: number }>(`SELECT coalesce(max(version_no), 0) + 1 AS n FROM form_versions WHERE form_id = $1`, [f.id], db))!.n;
      const v = await one<{ id: string }>(
        `INSERT INTO form_versions (project_id, form_id, version_no, status, schema, created_by) VALUES ($1, $2, $3, 'DRAFT', $4, $5) RETURNING id`,
        [staff.project.id, f.id, no, JSON.stringify(schema), staff.id],
        db,
      );
      draft = { id: v!.id, version_no: no, schema, revision: 1, updated_at: new Date() };
    } else {
      if (body.revision !== draft.revision)
        throw AppError.conflict('Someone else saved this form in the meantime. Reload to see their changes.', ERROR_CODES.STALE_REVISION, { revision: draft.revision });
      await db.query(`UPDATE form_versions SET schema = $2, revision = revision + 1 WHERE id = $1`, [draft.id, JSON.stringify(schema)]);
      draft.revision++;
    }
    await indexFields(db, staff.project.id, f.id, draft.id, draft.version_no, schema);
    await db.query(`UPDATE forms SET updated_by = $2 WHERE id = $1`, [f.id, staff.id]);
    const issues = schemaIssues(schema, await checkEnv(db, f.id));
    await audit(db, req, { projectId: staff.project.id, action: 'form.draft_saved', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { version: draft.version_no, revision: draft.revision, issues: issues.length } });
    return ok({ versionId: draft.id, versionNo: draft.version_no, revision: draft.revision, issues }, 'Draft saved');
  },
);

api.delete('/manage/forms/:id/draft', { auth: 'staff', permission: 'forms.edit', summary: 'Discard the draft version', params: idParams }, async ({ db, staff, params, req }) => {
  const f = await formById(db, params.id, true);
  const draft = await draftOf(db, f.id);
  if (!draft) throw AppError.notFound('There is no draft');
  if (!f.published_version_id) throw AppError.conflict('The first draft of a form that was never published cannot be discarded; delete the form instead.');
  await db.query(`DELETE FROM form_versions WHERE id = $1`, [draft.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'form.draft_discarded', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { version: draft.version_no } });
  return ok(null, 'Draft discarded');
});

/* Publication: all or nothing, under the form's row lock. */
async function publishVersion(db: TxClient, f: FormRow, versionId: string, versionNo: number, schema: FormSchema, staff: StaffContext) {
  const issues: SchemaIssue[] = schemaIssues(schema, await checkEnv(db, f.id));
  if (f.auth_mode === 'OTP_MOBILE' && !smsConfigured()) issues.push({ path: 'settings.authMode', message: 'Mobile OTP needs an SMS provider (not configured)' });
  if (f.closes_at && f.closes_at <= new Date()) issues.push({ path: 'settings.closesAt', message: 'The closing time is in the past: change the schedule first' });
  if (issues.length)
    throw new AppError(422, 'The form cannot be published until its problems are fixed', ERROR_CODES.VALIDATION_ERROR, issues.slice(0, 100).map((i) => ({ field: i.path, message: i.message })), { issues });
  await db.query(`UPDATE form_versions SET status = 'SUPERSEDED' WHERE form_id = $1 AND status = 'PUBLISHED'`, [f.id]);
  await db.query(`UPDATE form_versions SET status = 'PUBLISHED', published_at = now(), published_by = $2 WHERE id = $1`, [versionId, staff.id]);
  await indexFields(db, staff.project.id, f.id, versionId, versionNo, schema);
  await db.query(
    `UPDATE forms SET published_version_id = $2, state = CASE WHEN state = 'DRAFT' THEN 'PUBLISHED' ELSE state END, updated_by = $3 WHERE id = $1`,
    [f.id, versionId, staff.id],
  );
}

api.post(
  '/manage/forms/:id/publish',
  { auth: 'staff', permission: 'forms.publish', summary: 'Publish the draft version', params: idParams, body: z.object({ notes: optionalText('Notes', 500) }).strict() },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id, true);
    if (f.state === 'ARCHIVED') throw AppError.conflict('An archived form cannot be published. Unarchive it first.');
    const draft = await draftOf(db, f.id);
    if (!draft) throw AppError.conflict('There is no draft to publish.');
    await publishVersion(db, f, draft.id, draft.version_no, draft.schema, staff);
    if (body.notes) await db.query(`UPDATE form_versions SET notes = $2 WHERE id = $1`, [draft.id, body.notes]);
    await audit(db, req, { projectId: staff.project.id, action: 'form.published', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { version: draft.version_no, versionId: draft.id } });
    return ok(await detail(db, f.id), `Version ${draft.version_no} published`);
  },
);

api.get('/manage/forms/:id/versions', { auth: 'staff', permission: 'forms.view', summary: 'Version history', params: idParams }, async ({ db, params }) => {
  await formById(db, params.id);
  return ok(
    await rows(
      `SELECT v.id, v.version_no, v.status, v.revision, v.notes, v.created_at, v.updated_at, v.published_at,
              u.name AS published_by_name, c.name AS created_by_name,
              (SELECT count(*) FROM applications a WHERE a.version_id = v.id AND a.deleted_at IS NULL) AS applications,
              (SELECT count(*) FROM form_fields ff WHERE ff.version_id = v.id) AS fields
       FROM form_versions v LEFT JOIN users u ON u.id = v.published_by LEFT JOIN users c ON c.id = v.created_by
       WHERE v.form_id = $1 ORDER BY v.version_no DESC`,
      [params.id],
      db,
    ),
  );
});

const versionParams = z.object({ id: uuid(), versionId: uuid() });
api.get('/manage/forms/:id/versions/:versionId', { auth: 'staff', permission: 'forms.view', summary: 'One version with its schema', params: versionParams }, async ({ db, params }) => {
  const v = await versionById(db, params.versionId);
  if (v.form_id !== params.id) throw AppError.notFound('Form version not found');
  return ok(v);
});

/* Rollback: an earlier version's schema becomes a new version, published at once (history is never rewritten). */
api.post(
  '/manage/forms/:id/versions/:versionId/republish',
  { auth: 'staff', permission: ['forms.publish', 'forms.edit'], summary: 'Publish an earlier version again (as a new version)', params: versionParams },
  async ({ db, staff, params, req }) => {
    const f = await formById(db, params.id, true);
    const source = await versionById(db, params.versionId);
    if (source.form_id !== f.id || source.status === 'DRAFT') throw AppError.notFound('Form version not found');
    const draft = await draftOf(db, f.id);
    if (draft) await db.query(`DELETE FROM form_versions WHERE id = $1`, [draft.id]);
    const no = (await one<{ n: number }>(`SELECT coalesce(max(version_no), 0) + 1 AS n FROM form_versions WHERE form_id = $1`, [f.id], db))!.n;
    const v = await one<{ id: string }>(
      `INSERT INTO form_versions (project_id, form_id, version_no, status, schema, created_by, notes) VALUES ($1, $2, $3, 'DRAFT', $4, $5, $6) RETURNING id`,
      [staff.project.id, f.id, no, JSON.stringify(source.schema), staff.id, `Re-published from version ${source.version_no}`],
      db,
    );
    await publishVersion(db, f, v!.id, no, source.schema, staff);
    await audit(db, req, { projectId: staff.project.id, action: 'form.rolled_back', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { from: source.version_no, version: no, discardedDraft: draft?.version_no ?? null } });
    return ok(await detail(db, f.id), `Version ${source.version_no} published again as version ${no}`);
  },
);

/* --------------------------------------------------------------------------------------------- lifecycle & others */

/* `done`: the action in "cannot be …". */
const ACTIONS = {
  publish: { from: ['DRAFT', 'PAUSED', 'CLOSED'], to: 'PUBLISHED', done: 'published' },
  unpublish: { from: ['PUBLISHED', 'PAUSED', 'CLOSED'], to: 'DRAFT', done: 'unpublished' },
  pause: { from: ['PUBLISHED'], to: 'PAUSED', done: 'paused' },
  resume: { from: ['PAUSED'], to: 'PUBLISHED', done: 'resumed' },
  close: { from: ['PUBLISHED', 'PAUSED'], to: 'CLOSED', done: 'closed' },
  reopen: { from: ['CLOSED'], to: 'PUBLISHED', done: 'reopened' },
  archive: { from: ['DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED'], to: 'ARCHIVED', done: 'archived' },
  unarchive: { from: ['ARCHIVED'], to: 'CLOSED', done: 'unarchived' },
} as const;

api.post(
  '/manage/forms/:id/state',
  {
    auth: 'staff',
    permission: 'forms.activate',
    summary: 'Publish/unpublish, pause/resume, close/reopen, archive/unarchive',
    params: idParams,
    body: z.object({ action: z.enum(Object.keys(ACTIONS) as [keyof typeof ACTIONS, ...(keyof typeof ACTIONS)[]]) }).strict(),
  },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id, true);
    const a = ACTIONS[body.action];
    if (!(a.from as readonly string[]).includes(f.state)) throw AppError.conflict(`${f.state === 'ARCHIVED' ? 'An' : 'A'} ${f.state.toLowerCase()} form cannot be ${a.done}.`);
    if (a.to === 'PUBLISHED' && !f.published_version_id) throw AppError.conflict('Publish a version of the form first.');
    if (body.action === 'reopen' && f.closes_at && f.closes_at <= new Date()) throw AppError.conflict('The closing time has passed: change the schedule to reopen the form.');
    await db.query(`UPDATE forms SET state = $2, updated_by = $3 WHERE id = $1`, [f.id, a.to, staff.id]);
    await audit(db, req, { projectId: staff.project.id, action: `form.${body.action}`, resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { from: f.state, to: a.to } });
    return ok(await detail(db, f.id), 'Saved');
  },
);

api.post(
  '/manage/forms/:id/duplicate',
  { auth: 'staff', permission: 'forms.create', summary: 'Duplicate a form (its current schema as a new draft)', params: idParams, status: 201, body: z.object({ name: text('Name', 150), slug: formSlug.optional() }).strict() },
  async ({ db, staff, params, body, req }) => {
    const f = await formById(db, params.id);
    const draft = await draftOf(db, f.id);
    const schema = draft?.schema ?? (f.published_version_id ? (await versionById(db, f.published_version_id)).schema : emptySchema());
    const id = await createForm(db, staff, { name: body.name, slug: body.slug ?? suggestSlug(body.name), description: f.description, authMode: f.auth_mode, settings: f }, schema);
    await audit(db, req, { projectId: staff.project.id, action: 'form.duplicated', resource: 'form', resourceId: id, actor: staffActor(staff), details: { from: f.id } });
    return created(await detail(db, id), 'Form duplicated');
  },
);

api.post('/manage/forms/:id/default', { auth: 'staff', permission: 'settings.edit', summary: "Make it the project's default form (/projectSlug)", params: idParams }, async ({ db, staff, params, req }) => {
  const f = await formById(db, params.id);
  if (f.state === 'ARCHIVED') throw AppError.conflict('An archived form cannot be the default form.');
  await db.query(`UPDATE projects SET default_form_id = $1 WHERE id = $2`, [f.id, staff.project.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'project.default_form_changed', resource: 'form', resourceId: f.id, actor: staffActor(staff) });
  return ok(null, 'Default form changed');
});

api.delete('/manage/forms/:id', { auth: 'staff', permission: 'forms.delete', summary: 'Delete a form that was never published and has no applications', params: idParams }, async ({ db, staff, params, req }) => {
  const f = await formById(db, params.id, true);
  const counts = (await one<{ applications: number; published: number; candidates: number }>(
    `SELECT (SELECT count(*) FROM applications WHERE form_id = $1) AS applications,
            (SELECT count(*) FROM form_versions WHERE form_id = $1 AND status <> 'DRAFT') AS published,
            (SELECT count(*) FROM candidates WHERE source_form_id = $1) AS candidates`,
    [f.id],
    db,
  ))!;
  const deps = [
    { type: 'applications', count: counts.applications },
    { type: 'published versions', count: counts.published },
    { type: 'registered candidates', count: counts.candidates },
  ].filter((d) => d.count > 0);
  if (deps.length) throw AppError.dependencies(`${f.name} cannot be deleted because it has ${describeDependencies(deps)}. Archive it instead.`, deps);
  await db.query(`UPDATE projects SET default_form_id = NULL WHERE id = $1 AND default_form_id = $2`, [staff.project.id, f.id]);
  await db.query(`DELETE FROM form_versions WHERE form_id = $1`, [f.id]);
  await db.query(`DELETE FROM forms WHERE id = $1`, [f.id]);
  await audit(db, req, { projectId: staff.project.id, action: 'form.deleted', resource: 'form', resourceId: f.id, actor: staffActor(staff), details: { name: f.name, slug: f.slug } });
  return ok(null, 'Form deleted');
});

/* The draft (or published) schema with the master items it needs: the staff preview, never public. */
api.get('/manage/forms/:id/preview', { auth: 'staff', permission: 'forms.view', summary: 'Preview data of the working version', params: idParams }, async ({ db, params }) => {
  const f = await formById(db, params.id);
  const draft = await draftOf(db, f.id);
  const schema = draft?.schema ?? (f.published_version_id ? (await versionById(db, f.published_version_id)).schema : emptySchema());
  return ok({ schema, masters: await mastersFor(db, schema), form: { name: f.name, timezone: f.timezone, messages: f.messages, branding: f.branding } });
});
