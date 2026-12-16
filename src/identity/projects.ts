import { one, rows, type Db } from '../db/pool';
import { AppError, describeDependencies, type Dependency } from '../http/errors';
import { RESERVED_SLUGS } from '../lib/slug';
import { DEFAULT_TEMPLATES } from '../notifications/defaults';

/* Projects (tenants): creation, public path changes and dependency-safe deletion. */

export interface ProjectInput {
  name: string;
  slug: string;
  description?: string | null;
  status?: 'ACTIVE' | 'INACTIVE';
  timezone: string;
  maxSubmissions?: number | null;
  maxUsers?: number | null;
  maxStorageMb?: number | null;
  maxForms?: number | null;
  /* The subscription plan (null: none, every module) and when the subscription started. */
  planId?: string | null;
  planStartedAt?: string | null;
  expiresAt?: string | null;
}

export async function slugTaken(db: Db, slug: string, projectId?: string): Promise<boolean> {
  const r = await one<{ project_id: string }>(`SELECT project_id FROM project_slugs WHERE slug = $1`, [slug], db);
  return !!r && r.project_id !== projectId;
}

/* PRJ- and the number, at least four digits: PRJ-0001 … PRJ-9999, then PRJ-10000. */
const formatProjectCode = (n: number): string => `PRJ-${String(n).padStart(4, '0')}`;

/*
 * The next project code, in the caller's transaction (migration 0010). The counter row stays locked until that transaction
 * ends: a creation at the same time waits, then takes the following number; a creation that fails gives its number back.
 * The first use creates the row, after the highest PRJ- code already present. A code that is somehow taken is skipped.
 */
async function nextProjectCode(db: Db): Promise<string> {
  for (;;) {
    const r = await one<{ n: number }>(
      `INSERT INTO project_code_counter (id, next_value)
       SELECT true, coalesce(max(substring(code FROM 5)::int), 0) + 2 FROM projects WHERE code ~ '^PRJ-[0-9]{1,9}$'
       ON CONFLICT (id) DO UPDATE SET next_value = project_code_counter.next_value + 1
       RETURNING next_value - 1 AS n`,
      [],
      db,
    );
    const code = formatProjectCode(r!.n);
    if (!(await one(`SELECT 1 FROM projects WHERE code = $1`, [code], db))) return code;
  }
}

/* The project, its public path and its Project Administrator role, in the caller's transaction. Its code is generated. */
export async function createProject(db: Db, p: ProjectInput, createdBy: string | null): Promise<{ id: string; code: string }> {
  if (RESERVED_SLUGS.has(p.slug)) throw AppError.validation([{ field: 'body.slug', message: 'This path is reserved' }]);
  if (await slugTaken(db, p.slug)) throw AppError.conflict('This public path is already used by another project.', 'SLUG_TAKEN');
  /* Last before the insert: the counter stays locked for the rest of the transaction. */
  const code = await nextProjectCode(db);
  const row = await one<{ id: string }>(
    `INSERT INTO projects (code, name, slug, description, status, timezone, max_submissions, max_users, max_storage_mb,
                           max_forms, plan_id, plan_started_at, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [
      code,
      p.name,
      p.slug,
      p.description ?? null,
      p.status ?? 'ACTIVE',
      p.timezone,
      p.maxSubmissions ?? null,
      p.maxUsers ?? null,
      p.maxStorageMb ?? null,
      p.maxForms ?? null,
      p.planId ?? null,
      p.planId ? (p.planStartedAt ?? new Date().toISOString()) : null,
      p.expiresAt ?? null,
      createdBy,
    ],
    db,
  );
  const id = row!.id;
  await db.query(`INSERT INTO project_slugs (slug, project_id, is_primary) VALUES ($1, $2, true)`, [p.slug, id]);
  await db.query(
    `INSERT INTO roles (project_id, name, description, system_key)
     VALUES ($1, 'Project Administrator', 'Every permission of the project. Cannot be changed or deleted.', 'project_admin')`,
    [id],
  );
  for (const t of DEFAULT_TEMPLATES)
    await db.query(
      `INSERT INTO notification_templates (project_id, event, name, subject, body, enabled, recipients) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, t.event, t.name, t.subject, t.body, t.enabled, JSON.stringify(t.recipients)],
    );
  return { id, code };
}

/*
 * A new public path. The old one stays an alias of the same project (a redirect to the new path), so a link already shared
 * keeps working and the old path is never given to another project. A path that is an alias of this project becomes the
 * primary again.
 */
export async function changeProjectSlug(db: Db, projectId: string, slug: string): Promise<void> {
  if (RESERVED_SLUGS.has(slug)) throw AppError.validation([{ field: 'body.slug', message: 'This path is reserved' }]);
  const holder = await one<{ project_id: string }>(`SELECT project_id FROM project_slugs WHERE slug = $1 FOR UPDATE`, [slug], db);
  if (holder && holder.project_id !== projectId)
    throw AppError.conflict('This public path is already used by another project.', 'SLUG_TAKEN');
  await db.query(`UPDATE project_slugs SET is_primary = false WHERE project_id = $1 AND is_primary`, [projectId]);
  if (holder) await db.query(`UPDATE project_slugs SET is_primary = true WHERE slug = $1`, [slug]);
  else await db.query(`INSERT INTO project_slugs (slug, project_id, is_primary) VALUES ($1, $2, true)`, [slug, projectId]);
  await db.query(`UPDATE projects SET slug = $2 WHERE id = $1`, [projectId, slug]);
}

export async function projectDependencies(db: Db, projectId: string): Promise<Dependency[]> {
  const r = await one<{ forms: number; members: number; applications: number; candidates: number; masters: number }>(
    `SELECT (SELECT count(*) FROM forms WHERE project_id = $1) AS forms,
            (SELECT count(*) FROM project_memberships WHERE project_id = $1) AS members,
            (SELECT count(*) FROM applications WHERE project_id = $1) AS applications,
            (SELECT count(*) FROM candidates WHERE project_id = $1) AS candidates,
            (SELECT count(*) FROM master_lists WHERE project_id = $1) AS masters`,
    [projectId],
    db,
  );
  return [
    { type: 'forms', count: r!.forms },
    { type: 'memberships', count: r!.members },
    { type: 'applications', count: r!.applications },
    { type: 'candidates', count: r!.candidates },
    { type: 'master lists', count: r!.masters },
  ].filter((d) => d.count > 0);
}

/* Permanent deletion of an empty project only; anything that belongs to it blocks (archive or deactivate instead). */
export async function deleteProject(db: Db, projectId: string): Promise<void> {
  await one(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [projectId], db);
  const deps = await projectDependencies(db, projectId);
  if (deps.length)
    throw AppError.dependencies(
      `This project cannot be deleted because it has ${describeDependencies(deps)}. Deactivate or archive it instead.`,
      deps,
    );
  await db.query(`DELETE FROM roles WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM project_assets WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
}

export async function projectStats(db: Db, projectIds: string[]) {
  return rows<{
    project_id: string;
    forms: number;
    published_forms: number;
    members: number;
    submitted: number;
    drafts: number;
    candidates: number;
  }>(
    `SELECT p.id AS project_id,
            (SELECT count(*) FROM forms f WHERE f.project_id = p.id AND f.state <> 'ARCHIVED') AS forms,
            (SELECT count(*) FROM forms f WHERE f.project_id = p.id AND f.state = 'PUBLISHED') AS published_forms,
            (SELECT count(*) FROM project_memberships m WHERE m.project_id = p.id AND m.status = 'ACTIVE') AS members,
            (SELECT count(*) FROM applications a WHERE a.project_id = p.id AND a.status = 'SUBMITTED' AND a.deleted_at IS NULL) AS submitted,
            (SELECT count(*) FROM applications a WHERE a.project_id = p.id AND a.status = 'DRAFT' AND a.deleted_at IS NULL) AS drafts,
            (SELECT count(*) FROM candidates c WHERE c.project_id = p.id) AS candidates
     FROM projects p WHERE p.id = ANY($1::uuid[])`,
    [projectIds],
    db,
  );
}
