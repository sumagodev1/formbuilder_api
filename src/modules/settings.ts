import crypto from 'node:crypto';
import { z } from 'zod';
import { one, rows } from '../db/pool';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { readUpload, singleFile, uploadedFile } from '../http/upload';
import { changeProjectSlug } from '../identity/projects';
import { isTimeZone } from '../lib/dates';
import { detectFileType } from '../lib/file-type';
import { contains, listQuery, offset, pageMeta } from '../lib/paging';
import { projectSlug } from '../lib/slug';
import { color, email, optionalText, text, uuid } from '../lib/text';
import { audit, sameValue, staffActor } from '../services/audit';
import { scanUpload } from '../services/scanner';
import { storage } from '../services/storage';
import { DEFAULT_STATUSES } from './applications';
import { appearanceFields, FONTS } from '../forms/appearance';
import { limitColumns, PLAN_JOIN } from '../subscriptions/plans';
import { optionalRichText } from '../lib/rich-html';

/*
 * Project settings (name, public path, time zone, default form, review statuses), branding (with inheritance: a form's
 * own branding overrides the project's) and the activity log of the project. Rich texts are a safe Markdown subset
 * rendered by the frontend without HTML; uploads are images checked by their content (no SVG).
 */
export const settingsApi = new Api('Project settings');
const api = settingsApi;

export const brandingSchema = z
  .object({
    title: optionalText('Title', 150),
    headline: optionalText('Headline', 200),
    subheadline: optionalText('Sub-headline', 300),
    description: optionalRichText('Description', 5000),
    instructions: optionalText('Instructions', 5000),
    footer: optionalText('Footer', 1000),
    terms: optionalText('Terms', 10000),
    privacy: optionalText('Privacy notice', 10000),
    successMessage: optionalText('Success message', 2000),
    primaryColor: color('Primary colour').nullable().optional(),
    secondaryColor: color('Secondary colour').nullable().optional(),
    backgroundColor: color('Background colour').nullable().optional(),
    buttonColor: color('Button colour').nullable().optional(),
    logoAssetId: uuid().nullable().optional(),
    faviconAssetId: uuid().nullable().optional(),
    bannerAssetId: uuid().nullable().optional(),
    ...appearanceFields,
  })
  .strict();
const contactSchema = z
  .object({ email: email.nullable().optional(), phone: optionalText('Phone', 30), address: optionalText('Address', 500), website: z.string().url().max(300).nullable().optional() })
  .strict();

api.get('/manage/settings', { auth: 'staff', anyPermission: ['settings.view', 'branding.view'], summary: 'Project settings and branding' }, async ({ db, staff }) => {
  const p = await one(
    `SELECT p.id, p.code, p.name, p.slug, p.description, p.timezone, p.default_form_id, p.settings, ${limitColumns()}, p.storage_bytes, p.expires_at, p.plan_id
     FROM projects p ${PLAN_JOIN} WHERE p.id = $1`,
    [staff.project.id],
    db,
  );
  const aliases = await rows(`SELECT slug, is_primary, created_at FROM project_slugs WHERE project_id = $1 ORDER BY is_primary DESC, created_at`, [staff.project.id], db);
  const assets = await rows(`SELECT id, kind, mime_type, size_bytes, created_at FROM project_assets WHERE project_id = $1 ORDER BY created_at DESC`, [staff.project.id], db);
  const settings = (p!.settings ?? {}) as { statuses?: string[] };
  return ok({ ...p, statuses: settings.statuses ?? DEFAULT_STATUSES, aliases, assets, fonts: FONTS });
});

api.patch(
  '/manage/settings',
  {
    auth: 'staff',
    permission: 'settings.edit',
    summary: 'Change project settings',
    body: z
      .object({
        name: text('Name', 150).optional(),
        description: optionalRichText('Description', 2000),
        timezone: z.string().refine(isTimeZone, 'Unknown time zone').optional(),
        slug: projectSlug.optional(),
        statuses: z.array(z.string().trim().min(1).max(40)).min(1).max(20).refine((s) => new Set(s).size === s.length, 'Statuses must be unique').optional(),
        contact: contactSchema.optional(),
      })
      .strict(),
  },
  async ({ db, staff, body, req }) => {
    const before = (await one<{ name: string; description: string | null; timezone: string; slug: string; settings: Record<string, unknown> }>(
      `SELECT name, description, timezone, slug, settings FROM projects WHERE id = $1 FOR UPDATE`,
      [staff.project.id],
      db,
    ))!;
    const settings = { ...before.settings };
    if (body.statuses) settings.statuses = body.statuses;
    if (body.contact) settings.contact = body.contact;
    await db.query(
      `UPDATE projects SET name = coalesce($2, name), description = CASE WHEN $3::boolean THEN $4 ELSE description END, timezone = coalesce($5, timezone), settings = $6 WHERE id = $1`,
      [staff.project.id, body.name ?? null, body.description !== undefined, body.description ?? null, body.timezone ?? null, JSON.stringify(settings)],
    );
    if (body.slug && body.slug !== before.slug) await changeProjectSlug(db, staff.project.id, body.slug);
    /* The page sends every field: the activity log names only those whose value changed. */
    const was: Record<string, unknown> = { name: before.name, description: before.description, timezone: before.timezone, slug: before.slug, statuses: before.settings.statuses ?? DEFAULT_STATUSES, contact: before.settings.contact };
    const changed = Object.keys(body).filter((k) => !sameValue(was[k], (body as Record<string, unknown>)[k]));
    const slugChanged = !!body.slug && body.slug !== before.slug;
    await audit(db, req, { projectId: staff.project.id, action: 'project.settings_changed', resource: 'project', resourceId: staff.project.id, actor: staffActor(staff), details: { changed, ...(slugChanged ? { slugFrom: before.slug, slug: body.slug } : {}) } });
    return ok(null, 'Settings saved');
  },
);

api.put('/manage/branding', { auth: 'staff', permission: 'branding.edit', feature: 'branding', summary: 'Project branding', body: brandingSchema }, async ({ db, staff, body, req }) => {
  for (const k of ['logoAssetId', 'faviconAssetId', 'bannerAssetId'] as const) {
    const id = body[k];
    if (id && !(await one(`SELECT 1 FROM project_assets WHERE id = $1`, [id], db))) throw AppError.validation([{ field: `body.${k}`, message: 'Unknown image' }]);
  }
  const p = (await one<{ settings: Record<string, unknown> }>(`SELECT settings FROM projects WHERE id = $1 FOR UPDATE`, [staff.project.id], db))!;
  const branding = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  await db.query(`UPDATE projects SET settings = $2 WHERE id = $1`, [staff.project.id, JSON.stringify({ ...p.settings, branding })]);
  /* Named in the activity log: the fields set, changed or cleared. */
  const old = (p.settings.branding ?? {}) as Record<string, unknown>;
  const fields = [...new Set([...Object.keys(old), ...Object.keys(branding)])].filter((k) => !sameValue(old[k], branding[k]));
  await audit(db, req, { projectId: staff.project.id, action: 'project.branding_changed', resource: 'project', resourceId: staff.project.id, actor: staffActor(staff), details: { fields } });
  return ok(branding, 'Branding saved');
});

api.post(
  '/manage/branding/assets',
  { auth: 'staff', permission: 'branding.edit', feature: 'branding', summary: 'Upload a logo, favicon or banner (PNG, JPEG, WEBP; max 2 MB)', multipart: { receive: singleFile(2), description: 'file + kind' }, status: 201 },
  async ({ db, staff, req }) => {
    const file = uploadedFile(req);
    const kind = String((req.body as Record<string, unknown> | undefined)?.kind ?? '').toUpperCase();
    if (!['LOGO', 'FAVICON', 'BANNER'].includes(kind)) throw AppError.validation([{ field: 'kind', message: 'Kind must be LOGO, FAVICON or BANNER' }]);
    if (!file) throw AppError.validation([{ field: 'file', message: 'Choose an image' }]);
    const data = await readUpload(file);
    const type = detectFileType(data, file.originalname || 'image');
    if (!type || !['png', 'jpg', 'webp'].includes(type.kind)) throw AppError.validation([{ field: 'file', message: 'Use a PNG, JPEG or WEBP image' }]);
    await scanUpload(data, 'file');
    const key = storage.brandingKey(staff.project.id, type.ext);
    await storage.write(key, data, type.mime);
    const row = await one<{ id: string }>(
      `INSERT INTO project_assets (project_id, kind, storage_key, mime_type, size_bytes) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [staff.project.id, kind, key, type.mime, data.length],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'project.asset_uploaded', resource: 'asset', resourceId: row!.id, actor: staffActor(staff), details: { kind, sha256: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16) } });
    return created({ id: row!.id, kind, url: `/api/v1/assets/${row!.id}` }, 'Image uploaded');
  },
);

/* ------------------------------------------------------------------------------------------------- activity log */

/* The kinds of activity the log filters by (the page offers the same ones). */
const ACTIVITY_KINDS = {
  applications: `l.action LIKE 'application.%' OR l.action = 'document.opened'`,
  forms: `l.action LIKE 'form.%' OR l.action IN ('project.default_form_changed', 'dashboard.config_changed')`,
  team: `l.action LIKE 'member.%' OR l.action LIKE 'role.%' OR l.action LIKE 'project.admin\\_%'`,
  masters: `l.action LIKE 'master.%'`,
  notifications: `l.action LIKE 'notification.%'`,
  website: `l.action LIKE 'website.%'`,
  settings: `l.action IN ('project.settings_changed', 'project.branding_changed', 'project.asset_uploaded')`,
  exports: `l.action LIKE 'applications.export\\_%' OR l.action = 'report.downloaded'`,
  signins: `l.action LIKE 'staff.%' OR l.action LIKE 'candidate.%'`,
  subscription: `l.actor_kind = 'PLATFORM' AND l.action LIKE 'project.%' AND l.action NOT LIKE 'project.admin\\_%'`,
} as const;
type ActivityKind = keyof typeof ACTIVITY_KINDS;

const UUID_TEXT = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

/*
 * What a record's ids name, as they are now: every id in its details or its resource, looked up among the project's
 * forms, roles, members, master lists and items, applications (by number), notification templates and exports. Never an
 * applicant's name or e-mail address: viewing the log does not give access to applications. And the labels of the
 * fields an edit of an application changed.
 */
const ACTIVITY_REFS = `
  LEFT JOIN LATERAL (
    SELECT array_agg(DISTINCT x::uuid) AS v FROM (
      SELECT jsonb_path_query(COALESCE(l.details, '{}'::jsonb), 'lax $.**') #>> '{}' AS x
      UNION ALL SELECT l.resource_id
    ) s WHERE x ~* ${UUID_TEXT}
  ) ids ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(n.id, n.ref) AS refs FROM (
      SELECT f.id::text AS id, jsonb_build_object('kind', 'form', 'name', f.name) AS ref FROM forms f WHERE f.id = ANY(ids.v)
      UNION ALL SELECT r.id::text, jsonb_build_object('kind', 'role', 'name', r.name) FROM roles r WHERE r.id = ANY(ids.v)
      UNION ALL SELECT m.id::text, jsonb_build_object('kind', 'member', 'name', u.name, 'email', u.email)
        FROM project_memberships m JOIN users u ON u.id = m.user_id WHERE m.id = ANY(ids.v)
      UNION ALL SELECT u.id::text, jsonb_build_object('kind', 'user', 'name', u.name, 'email', u.email)
        FROM users u WHERE u.id = ANY(ids.v) AND EXISTS (SELECT 1 FROM project_memberships pm WHERE pm.user_id = u.id)
      UNION ALL SELECT ml.id::text, jsonb_build_object('kind', 'list', 'name', ml.name) FROM master_lists ml WHERE ml.id = ANY(ids.v)
      UNION ALL SELECT mi.id::text, jsonb_build_object('kind', 'item', 'name', mi.label, 'code', mi.code) FROM master_items mi WHERE mi.id = ANY(ids.v)
      UNION ALL SELECT a.id::text, jsonb_build_object('kind', 'application', 'name', a.application_number, 'form', a.form_id, 'formName', af.name)
        FROM applications a JOIN forms af ON af.id = a.form_id WHERE a.id = ANY(ids.v)
      UNION ALL SELECT t.id::text, jsonb_build_object('kind', 'template', 'name', t.name, 'event', t.event) FROM notification_templates t WHERE t.id = ANY(ids.v)
      UNION ALL SELECT e.id::text, jsonb_build_object('kind', 'export', 'format', e.format, 'rows', e.row_count) FROM export_jobs e WHERE e.id = ANY(ids.v)
    ) n
  ) names ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(ff.key, ff.label) AS labels
    FROM applications a JOIN form_fields ff ON ff.version_id = a.version_id
    WHERE l.resource = 'application' AND l.resource_id ~* ${UUID_TEXT} AND a.id = l.resource_id::uuid
      AND ff.key IN (SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.details->'fields') = 'array' THEN l.details->'fields' ELSE '[]'::jsonb END))
  ) fields ON true`;

api.get(
  '/manage/audit',
  {
    auth: 'staff',
    permission: 'audit.view',
    summary: 'Activity log of the project (read-only), newest first; by kind, person, time and text',
    query: listQuery(['created_at'] as const).extend({
      kind: z.enum(Object.keys(ACTIVITY_KINDS) as [ActivityKind, ...ActivityKind[]]).optional(),
      action: z.string().max(80).optional(),
      resource: z.string().max(60).optional(),
      actorKind: z.enum(['PLATFORM', 'STAFF', 'CANDIDATE', 'SYSTEM']).optional(),
      actorId: uuid('Person').optional(),
      /* From (inclusive) and to (exclusive): moments, so the page decides in which time zone a day starts. */
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    }),
  },
  async ({ db, query }) => {
    const where = ['true'];
    const values: unknown[] = [];
    const add = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };
    if (query.kind) where.push(`(${ACTIVITY_KINDS[query.kind]})`);
    if (query.action) where.push(`l.action LIKE ${add(`${query.action}%`)}`);
    if (query.resource) where.push(`l.resource = ${add(query.resource)}`);
    if (query.actorKind) where.push(`l.actor_kind = ${add(query.actorKind)}`);
    if (query.actorId) where.push(`l.actor_id = ${add(query.actorId)}`);
    if (query.from) where.push(`l.created_at >= ${add(query.from)}`);
    if (query.to) where.push(`l.created_at < ${add(query.to)}`);
    if (query.search) {
      /* A person, an IP address, a name kept in the record, or a form or application (by number) it is about. */
      const n = add(contains(query.search));
      const forms = `(SELECT id::text FROM forms WHERE name ILIKE ${n})`;
      const apps = `(SELECT id::text FROM applications WHERE application_number ILIKE ${n})`;
      where.push(
        `(l.actor_label ILIKE ${n} OR l.ip ILIKE ${n} OR l.details->>'name' ILIKE ${n} OR l.details->>'number' ILIKE ${n} OR l.details->>'email' ILIKE ${n}
          OR (l.resource = 'form' AND l.resource_id IN ${forms}) OR l.details->>'formId' IN ${forms}
          OR (l.resource = 'application' AND l.resource_id IN ${apps}) OR l.details->>'applicationId' IN ${apps})`,
      );
    }
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${w}`, values, db))!.n;
    /* The page of records first, then the names of what they are about (for those 50 only). */
    const list = await rows(
      `SELECT l.id, l.actor_kind, l.actor_id, l.actor_label, l.action, l.resource, l.resource_id, l.details, l.ip, l.user_agent, l.created_at,
              COALESCE(names.refs, '{}'::jsonb) AS refs, COALESCE(fields.labels, '{}'::jsonb) AS field_labels
       FROM (SELECT * FROM audit_logs l WHERE ${w} ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit} OFFSET ${offset(query)}) l
       ${ACTIVITY_REFS}
       ORDER BY l.created_at DESC, l.id DESC`,
      values,
      db,
    );
    return ok(list, 'Activity', pageMeta(query, total));
  },
);

/* The team members who appear in the log, for its "who" filter (named as they were when they last did something). */
api.get('/manage/audit/people', { auth: 'staff', permission: 'audit.view', summary: 'The team members who appear in the activity log' }, async ({ db }) =>
  ok(
    await rows(
      `SELECT id, label FROM (
         SELECT DISTINCT ON (actor_id) actor_id AS id, actor_label AS label FROM audit_logs
         WHERE actor_kind = 'STAFF' AND actor_id IS NOT NULL AND actor_label IS NOT NULL ORDER BY actor_id, created_at DESC
       ) p ORDER BY lower(label)`,
      [],
      db,
    ),
  ),
);
