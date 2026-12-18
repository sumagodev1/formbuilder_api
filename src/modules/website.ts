import crypto from 'node:crypto';
import { z } from 'zod';
import { one, rows, withSystem, withTenant, type Db } from '../db/pool';
import { checkSite, defaultSite, featureIncluded, liveForms, mapRichTexts, siteAssets, SITE_LIMITS, visibleSite, type SiteConfig } from '../engine';
import { availabilityOf, FORM_COLUMNS, type FormRow } from '../forms/service';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { expiredSql, subscriptionsOn } from '../subscriptions/plans';
import { created, ok } from '../http/respond';
import { readUpload, singleFile, uploadedFile } from '../http/upload';
import { detectFileType } from '../lib/file-type';
import { sanitizeRichHtml } from '../lib/rich-html';
import { idParams } from '../lib/text';
import { normaliseSlug } from '../lib/slug';
import { audit, staffActor } from '../services/audit';
import { scanUpload } from '../services/scanner';
import { storage } from '../services/storage';

/*
 * A project's public website. Project administrators (branding.edit) build it from the section catalogue, save drafts
 * with optimistic concurrency, publish, and decide whether /{projectSlug} shows the website (with buttons to the forms)
 * or goes straight to the default form. Every website is checked completely (checkSite) and every picture must be an
 * image of the same project.
 */
export const websiteApi = new Api('Website');
const api = websiteApi;

interface WebsiteRow {
  enabled: boolean;
  draft: SiteConfig;
  published: SiteConfig | null;
  revision: number;
  published_at: string | null;
  updated_at: string;
}

const websiteRow = (db: Db, projectId: string, lock = false) =>
  one<WebsiteRow>(`SELECT enabled, draft, published, revision, published_at, updated_at FROM project_websites WHERE project_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [projectId], db);

/*
 * A website as the server accepts it: complete, within limits, every rich text cleaned to the editor's vocabulary,
 * pictures (also those inside rich texts) of this project only. Returns the cleaned website, which is what is stored.
 */
async function assertSite(db: Db, site: unknown): Promise<SiteConfig> {
  const issues = checkSite(site);
  if (issues.length) throw AppError.validation(issues.map((i) => ({ field: `body.site.${i.path}`, message: i.message })), 'The website has settings that cannot be saved');
  if (JSON.stringify(site).length > SITE_LIMITS.bytes) throw AppError.validation([{ field: 'body.site', message: 'The website is too large; remove some sections or texts' }]);
  const s = mapRichTexts(site as SiteConfig, sanitizeRichHtml);
  const { images, documents } = siteAssets(s);
  const all = [...new Set([...images, ...documents])];
  if (all.length) {
    /* Row-Level Security limits this to the project's own files. */
    const found = await rows<{ id: string; kind: string }>(`SELECT id, kind FROM project_assets WHERE id = ANY($1::uuid[])`, [all], db);
    const kindOf = new Map(found.map((f) => [f.id, f.kind]));
    if (images.some((id) => !kindOf.has(id) || kindOf.get(id) === 'DOCUMENT')) throw AppError.validation([{ field: 'body.site', message: 'A picture of the website does not exist any more; choose it again' }]);
    if (documents.some((id) => !kindOf.has(id))) throw AppError.validation([{ field: 'body.site', message: 'A document of the website does not exist any more; choose it again' }]);
  }
  return s;
}

/*
 * The project's forms that buttons, countdowns and live numbers may use: path, name, sign-in mode, state, opening and
 * closing times. Counts (submissions, hard cap, target) only for `withCounts` (aggregate numbers, never answers).
 */
async function formsOf(db: Db, project: { status: string; expired: boolean }, withCounts: (slug: string) => boolean = () => true) {
  const list = await rows<FormRow>(`SELECT ${FORM_COLUMNS} FROM forms WHERE state <> 'ARCHIVED' ORDER BY name`, [], db);
  return list.map((f) => {
    const a = availabilityOf(f, project);
    return {
      slug: f.slug,
      name: f.name,
      authMode: f.auth_mode,
      published: !!a.state,
      open: a.state === 'OPEN',
      state: a.state,
      opensAt: f.opens_at,
      closesAt: f.closes_at,
      ...(withCounts(f.slug) ? { submitted: f.submitted_count, cap: f.hard_cap, target: f.target_count } : {}),
    };
  });
}

/* Keeps a publication in the history (the newest 30). */
async function keepVersion(db: Db, projectId: string, site: SiteConfig, by: string) {
  const v = await one<{ version_no: number }>(
    `INSERT INTO project_website_versions (project_id, version_no, site, published_by)
     VALUES ($1, coalesce((SELECT max(version_no) FROM project_website_versions WHERE project_id = $1), 0) + 1, $2, $3) RETURNING version_no`,
    [projectId, JSON.stringify(site), by],
    db,
  );
  await db.query(
    `DELETE FROM project_website_versions WHERE project_id = $1 AND version_no <= (SELECT max(version_no) - 30 FROM project_website_versions WHERE project_id = $1)`,
    [projectId],
  );
  return v!.version_no;
}

/* ------------------------------------------------------------------------------------------------- workspace */

api.get('/manage/website', { auth: 'staff', feature: 'website', anyPermission: ['branding.view', 'branding.edit'], summary: 'The project website: draft, publication and settings' }, async ({ db, staff }) => {
  const w = await websiteRow(db, staff.project.id);
  const p = (await one<{ default_form_id: string | null; status: string; expired: boolean; settings: Record<string, unknown> }>(
    `SELECT default_form_id, status, ${expiredSql('')} AS expired, settings FROM projects WHERE id = $1`,
    [staff.project.id],
    db,
  ))!;
  const def = p.default_form_id ? await one<{ slug: string }>(`SELECT slug FROM forms WHERE id = $1`, [p.default_form_id], db) : null;
  return ok({
    enabled: w?.enabled ?? false,
    draft: w?.draft ?? defaultSite(staff.project.name),
    saved: !!w,
    published: !!w?.published,
    publishedAt: w?.published_at ?? null,
    /* The draft differs from what visitors see. */
    changed: !w?.published || JSON.stringify(w.published) !== JSON.stringify(w.draft),
    revision: w?.revision ?? 0,
    updatedAt: w?.updated_at ?? null,
    project: { name: staff.project.name, slug: staff.project.slug, contact: p.settings.contact ?? null },
    defaultForm: def?.slug ?? null,
    forms: await formsOf(db, p),
  });
});

const revision = z.number().int().min(0);

api.put(
  '/manage/website',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Save the website draft', body: z.object({ site: z.unknown(), revision }).strict() },
  async ({ db, staff, body }) => {
    const site = await assertSite(db, body.site);
    const w = await websiteRow(db, staff.project.id, true);
    if ((w?.revision ?? 0) !== body.revision) throw AppError.conflict('Someone else changed the website in the meantime. Reload to see their changes.', 'REVISION_CONFLICT');
    const saved = await one<{ revision: number; updated_at: string }>(
      `INSERT INTO project_websites (project_id, draft, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (project_id) DO UPDATE SET draft = EXCLUDED.draft, revision = project_websites.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING revision, updated_at`,
      [staff.project.id, JSON.stringify(site), staff.id],
      db,
    );
    /* The stored draft: rich texts as cleaned by the server (the builder takes them over when they differ). */
    return ok({ revision: saved!.revision, updatedAt: saved!.updated_at, changed: !w?.published || JSON.stringify(w.published) !== JSON.stringify(site), draft: site }, 'Draft saved');
  },
);

api.post(
  '/manage/website/publish',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Publish the saved draft', body: z.object({ revision }).strict() },
  async ({ db, staff, body, req }) => {
    const w = await websiteRow(db, staff.project.id, true);
    if (!w) throw AppError.validation([{ field: 'body', message: 'Save the website first' }]);
    if (w.revision !== body.revision) throw AppError.conflict('Save your latest changes (or reload) before publishing.', 'REVISION_CONFLICT');
    await assertSite(db, w.draft);
    const r = await one<{ published_at: string }>(`UPDATE project_websites SET published = draft, published_at = now(), published_by = $2 WHERE project_id = $1 RETURNING published_at`, [staff.project.id, staff.id], db);
    const versionNo = await keepVersion(db, staff.project.id, w.draft, staff.id);
    await audit(db, req, { projectId: staff.project.id, action: 'website.published', resource: 'website', resourceId: staff.project.id, actor: staffActor(staff), details: { revision: w.revision, version: versionNo, sections: w.draft.sections.length } });
    return ok({ publishedAt: r!.published_at, changed: false, version: versionNo }, 'Website published');
  },
);

api.patch(
  '/manage/website/settings',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Show the website before the forms, or go straight to the default form', body: z.object({ enabled: z.boolean() }).strict() },
  async ({ db, staff, body, req }) => {
    const w = await websiteRow(db, staff.project.id, true);
    if (body.enabled && !w?.published) throw AppError.validation([{ field: 'body.enabled', message: 'Publish the website before showing it to visitors' }]);
    if (w) await db.query(`UPDATE project_websites SET enabled = $2 WHERE project_id = $1`, [staff.project.id, body.enabled]);
    await audit(db, req, { projectId: staff.project.id, action: body.enabled ? 'website.enabled' : 'website.disabled', resource: 'website', resourceId: staff.project.id, actor: staffActor(staff) });
    return ok({ enabled: body.enabled }, body.enabled ? 'Visitors now see the website first' : 'Visitors now go straight to the form');
  },
);

api.post(
  '/manage/website/reset',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Start the draft again from a template (the published website stays)', body: z.object({ template: z.enum(['programme', 'blank']), revision }).strict() },
  async ({ db, staff, body, req }) => {
    const w = await websiteRow(db, staff.project.id, true);
    if ((w?.revision ?? 0) !== body.revision) throw AppError.conflict('Someone else changed the website in the meantime. Reload to see their changes.', 'REVISION_CONFLICT');
    const site = defaultSite(staff.project.name, body.template);
    const saved = await one<{ revision: number }>(
      `INSERT INTO project_websites (project_id, draft, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (project_id) DO UPDATE SET draft = EXCLUDED.draft, revision = project_websites.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING revision`,
      [staff.project.id, JSON.stringify(site), staff.id],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'website.reset', resource: 'website', resourceId: staff.project.id, actor: staffActor(staff), details: { template: body.template } });
    return ok({ draft: site, revision: saved!.revision }, 'Draft replaced');
  },
);

api.get('/manage/website/images', { auth: 'staff', feature: 'website', anyPermission: ['branding.view', 'branding.edit'], summary: 'Pictures and documents the website may use' }, async ({ db }) =>
  ok(
    (await rows<{ id: string; kind: string; size_bytes: number; created_at: string; file_name: string | null; mime_type: string }>(`SELECT id, kind, size_bytes, created_at, file_name, mime_type FROM project_assets ORDER BY created_at DESC`, [], db)).map((a) => ({
      ...a,
      url: `/api/v1/assets/${a.id}`,
    })),
  ),
);

api.post(
  '/manage/website/documents',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Upload a PDF for the website (notices, downloads; max 10 MB)', multipart: { receive: singleFile(10), description: 'file' }, status: 201 },
  async ({ db, staff, req }) => {
    const file = uploadedFile(req);
    if (!file) throw AppError.validation([{ field: 'file', message: 'Choose a PDF' }]);
    const data = await readUpload(file);
    const type = detectFileType(data, file.originalname || 'document.pdf');
    if (!type || type.kind !== 'pdf') throw AppError.validation([{ field: 'file', message: 'Use a PDF document' }]);
    await scanUpload(data, 'file');
    const name = (file.originalname || 'document.pdf').replace(/[\\/]/g, '_').slice(-200);
    const key = storage.brandingKey(staff.project.id, type.ext);
    await storage.write(key, data, type.mime);
    const row = await one<{ id: string; created_at: string }>(
      `INSERT INTO project_assets (project_id, kind, storage_key, mime_type, size_bytes, file_name) VALUES ($1, 'DOCUMENT', $2, $3, $4, $5) RETURNING id, created_at`,
      [staff.project.id, key, type.mime, data.length, name],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'project.asset_uploaded', resource: 'asset', resourceId: row!.id, actor: staffActor(staff), details: { kind: 'DOCUMENT', name, sha256: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16) } });
    return created({ id: row!.id, kind: 'DOCUMENT', size_bytes: data.length, created_at: row!.created_at, file_name: name, mime_type: type.mime, url: `/api/v1/assets/${row!.id}` }, 'Document uploaded');
  },
);

api.get('/manage/website/versions', { auth: 'staff', feature: 'website', anyPermission: ['branding.view', 'branding.edit'], summary: 'Published versions of the website' }, async ({ db }) =>
  ok(
    await rows(
      `SELECT v.id, v.version_no, v.published_at, u.name AS published_by, jsonb_array_length(v.site->'sections') AS sections
       FROM project_website_versions v LEFT JOIN users u ON u.id = v.published_by ORDER BY v.version_no DESC`,
      [],
      db,
    ),
  ),
);

api.post(
  '/manage/website/versions/:id/restore',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Copy a published version into the draft (publish it to make it live)', params: idParams, body: z.object({ revision }).strict() },
  async ({ db, staff, params, body, req }) => {
    const v = await one<{ site: SiteConfig; version_no: number }>(`SELECT site, version_no FROM project_website_versions WHERE id = $1`, [params.id], db);
    if (!v) throw AppError.notFound('Version not found');
    const w = await websiteRow(db, staff.project.id, true);
    if ((w?.revision ?? 0) !== body.revision) throw AppError.conflict('Someone else changed the website in the meantime. Reload to see their changes.', 'REVISION_CONFLICT');
    /* Pictures may have been removed since; the draft must still be a valid website. */
    const site = await assertSite(db, v.site);
    const saved = await one<{ revision: number }>(
      `INSERT INTO project_websites (project_id, draft, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (project_id) DO UPDATE SET draft = EXCLUDED.draft, revision = project_websites.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING revision`,
      [staff.project.id, JSON.stringify(site), staff.id],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'website.version_restored', resource: 'website', resourceId: staff.project.id, actor: staffActor(staff), details: { version: v.version_no } });
    return ok({ draft: site, revision: saved!.revision }, `Version ${v.version_no} copied into the draft`);
  },
);

api.post(
  '/manage/website/images',
  { auth: 'staff', feature: 'website', permission: 'branding.edit', summary: 'Upload a picture for the website (PNG, JPEG, WEBP; max 5 MB)', multipart: { receive: singleFile(5), description: 'file' }, status: 201 },
  async ({ db, staff, req }) => {
    const file = uploadedFile(req);
    if (!file) throw AppError.validation([{ field: 'file', message: 'Choose a picture' }]);
    const data = await readUpload(file);
    const type = detectFileType(data, file.originalname || 'image');
    if (!type || !['png', 'jpg', 'webp'].includes(type.kind)) throw AppError.validation([{ field: 'file', message: 'Use a PNG, JPEG or WEBP picture' }]);
    await scanUpload(data, 'file');
    const key = storage.brandingKey(staff.project.id, type.ext);
    await storage.write(key, data, type.mime);
    const row = await one<{ id: string; created_at: string }>(
      `INSERT INTO project_assets (project_id, kind, storage_key, mime_type, size_bytes) VALUES ($1, 'IMAGE', $2, $3, $4) RETURNING id, created_at`,
      [staff.project.id, key, type.mime, data.length],
      db,
    );
    await audit(db, req, { projectId: staff.project.id, action: 'project.asset_uploaded', resource: 'asset', resourceId: row!.id, actor: staffActor(staff), details: { kind: 'IMAGE', sha256: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16) } });
    return created({ id: row!.id, kind: 'IMAGE', size_bytes: data.length, created_at: row!.created_at, url: `/api/v1/assets/${row!.id}` }, 'Picture uploaded');
  },
);

/* ------------------------------------------------------------------------------------------------------- public */

/*
 * What /{projectSlug} shows: the published website when the project switched it on, otherwise "form" (the page then
 * loads the default form as before). Unknown, inactive and expired projects do not exist for visitors.
 */
api.get(
  '/public/site/:projectSlug',
  { auth: 'public', summary: 'The public website of a project, or where to go instead', params: z.object({ projectSlug: z.string().max(80) }) },
  async ({ params }) => {
    const slug = normaliseSlug(params.projectSlug);
    if (!/^[a-z0-9-]{1,60}$/.test(slug)) throw AppError.notFound('This page does not exist.');
    const p = await withSystem((db) =>
      one<{ project_id: string; is_primary: boolean; slug: string; name: string; status: string; expired: boolean; plan_features: Record<string, unknown> | null }>(
        `SELECT ps.project_id, ps.is_primary, p.slug, p.name, p.status, ${expiredSql('p')} AS expired,
                sp.features AS plan_features
         FROM project_slugs ps JOIN projects p ON p.id = ps.project_id LEFT JOIN subscription_plans sp ON sp.id = p.plan_id
         WHERE ps.slug = $1`,
        [slug],
        db,
      ),
    );
    if (!p || p.status !== 'ACTIVE' || p.expired) throw AppError.notFound('This page does not exist.');
    const redirectTo = p.is_primary ? null : `/${p.slug}`;
    /* A plan without the website: visitors go straight to the default form. */
    if (subscriptionsOn() && !featureIncluded(p.plan_features, 'website')) return ok({ mode: 'form' as const, redirectTo });
    return withTenant(p.project_id, async (db) => {
      const w = await one<{ enabled: boolean; published: SiteConfig | null }>(`SELECT enabled, published FROM project_websites WHERE project_id = $1`, [p.project_id], db);
      if (!w?.enabled || !w.published) return ok({ mode: 'form' as const, redirectTo });
      const project = (await one<{ default_form_id: string | null; settings: Record<string, unknown> }>(`SELECT default_form_id, settings FROM projects WHERE id = $1`, [p.project_id], db))!;
      const def = project.default_form_id ? await one<{ slug: string }>(`SELECT slug FROM forms WHERE id = $1`, [project.default_form_id], db) : null;
      /* Sections and the announcement outside their schedule are not sent at all. */
      const site = visibleSite(w.published);
      /* Counts only for the forms the website's live numbers show. */
      const counted = new Set(liveForms(site).map((slug) => slug || def?.slug || ''));
      const forms = (await formsOf(db, { status: p.status, expired: p.expired }, (slug) => counted.has(slug))).filter((f) => f.published).map(({ published: _p, ...f }) => f);
      return ok({ mode: 'website' as const, redirectTo, site, project: { name: p.name, slug: p.slug, contact: project.settings.contact ?? null }, defaultForm: def?.slug ?? null, forms });
    });
  },
);
