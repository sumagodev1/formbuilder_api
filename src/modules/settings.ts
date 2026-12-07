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
import { listQuery, offset, pageMeta } from '../lib/paging';
import { projectSlug } from '../lib/slug';
import { color, email, optionalText, text, uuid } from '../lib/text';
import { audit, staffActor } from '../services/audit';
import { scanUpload } from '../services/scanner';
import { storage } from '../services/storage';
import { DEFAULT_STATUSES } from './applications';
import { appearanceFields, FONTS } from '../forms/appearance';
import { LIMIT_COLUMNS, PLAN_JOIN } from '../subscriptions/plans';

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
    description: optionalText('Description', 5000),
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
    `SELECT p.id, p.code, p.name, p.slug, p.description, p.timezone, p.default_form_id, p.settings, ${LIMIT_COLUMNS}, p.storage_bytes, p.expires_at, p.plan_id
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
        description: optionalText('Description', 2000),
        timezone: z.string().refine(isTimeZone, 'Unknown time zone').optional(),
        slug: projectSlug.optional(),
        statuses: z.array(z.string().trim().min(1).max(40)).min(1).max(20).refine((s) => new Set(s).size === s.length, 'Statuses must be unique').optional(),
        contact: contactSchema.optional(),
      })
      .strict(),
  },
  async ({ db, staff, body, req }) => {
    const before = (await one<{ slug: string; settings: Record<string, unknown> }>(`SELECT slug, settings FROM projects WHERE id = $1 FOR UPDATE`, [staff.project.id], db))!;
    const settings = { ...before.settings };
    if (body.statuses) settings.statuses = body.statuses;
    if (body.contact) settings.contact = body.contact;
    await db.query(
      `UPDATE projects SET name = coalesce($2, name), description = CASE WHEN $3::boolean THEN $4 ELSE description END, timezone = coalesce($5, timezone), settings = $6 WHERE id = $1`,
      [staff.project.id, body.name ?? null, body.description !== undefined, body.description ?? null, body.timezone ?? null, JSON.stringify(settings)],
    );
    if (body.slug && body.slug !== before.slug) await changeProjectSlug(db, staff.project.id, body.slug);
    await audit(db, req, { projectId: staff.project.id, action: 'project.settings_changed', resource: 'project', resourceId: staff.project.id, actor: staffActor(staff), details: { changed: Object.keys(body), slugFrom: body.slug ? before.slug : undefined } });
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
  await audit(db, req, { projectId: staff.project.id, action: 'project.branding_changed', resource: 'project', resourceId: staff.project.id, actor: staffActor(staff), details: { fields: Object.keys(branding) } });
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

api.get(
  '/manage/audit',
  {
    auth: 'staff',
    permission: 'audit.view',
    summary: 'Activity log of the project (read-only)',
    query: listQuery(['created_at'] as const).extend({ action: z.string().max(80).optional(), resource: z.string().max(60).optional(), actorKind: z.enum(['PLATFORM', 'STAFF', 'CANDIDATE', 'SYSTEM']).optional() }),
  },
  async ({ db, query }) => {
    const where = ['true'];
    const values: unknown[] = [];
    if (query.action) {
      values.push(`${query.action}%`);
      where.push(`action LIKE $${values.length}`);
    }
    if (query.resource) {
      values.push(query.resource);
      where.push(`resource = $${values.length}`);
    }
    if (query.actorKind) {
      values.push(query.actorKind);
      where.push(`actor_kind = $${values.length}`);
    }
    if (query.search) {
      values.push(`%${query.search}%`);
      where.push(`(actor_label ILIKE $${values.length} OR action ILIKE $${values.length})`);
    }
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM audit_logs WHERE ${w}`, values, db))!.n;
    const list = await rows(
      `SELECT id, actor_kind, actor_label, action, resource, resource_id, details, ip, created_at FROM audit_logs WHERE ${w}
       ORDER BY created_at DESC, id DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      values,
      db,
    );
    return ok(list, 'Activity', pageMeta(query, total));
  },
);
