import { z } from 'zod';
import { config } from '../config';
import { one, rows, withSystem, type Db } from '../db/pool';
import { env } from '../config/env';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { activeAdminCount, addMember, issueUserToken, projectAdminRoleId, resetUrl, revokeUserSessions } from '../identity/users';
import { changeProjectSlug, createProject, deleteProject, projectStats } from '../identity/projects';
import { isTimeZone } from '../lib/dates';
import { listQuery, offset, pageMeta, contains } from '../lib/paging';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { projectSlug, suggestSlug } from '../lib/slug';
import { color, email, idParams, optionalText, text, uuid } from '../lib/text';
import { signToken } from '../lib/tokens';
import { audit, platformActor } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';

/*
 * The Platform Super Admin (/super-admin): a realm of its own, never a project membership, so project administrators cannot
 * grant themselves platform access. Super Admins manage projects and their first administrators and see aggregate numbers;
 * no endpoint here returns candidates' answers.
 */
export const platformApi = new Api('Platform');
const api = platformApi;

const timezone = z.string().refine(isTimeZone, 'Unknown time zone');
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9-]{1,19}$/, 'Code: 2–20 capital letters, digits or hyphens, starting with a letter');
const limit = z.number().int().positive().max(100_000_000).nullable().optional();
const adminInput = z
  .object({
    name: text('Administrator name', 150),
    email,
    mode: z.enum(['invite', 'password']).default('invite'),
    password: passwordSchema.optional(),
  })
  .strict()
  .refine((a) => a.mode === 'invite' || !!a.password, { message: 'Temporary password is required', path: ['password'] });

async function loginAttempt(db: Db, id: string, okLogin: boolean) {
  if (okLogin) await db.query(`UPDATE platform_admins SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`, [id]);
  else
    await db.query(
      `UPDATE platform_admins SET failed_logins = failed_logins + 1,
         locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) END WHERE id = $1`,
      [id, config.lockout.attempts, config.lockout.lockMinutes],
    );
}

const WRONG = 'Incorrect email or password.';

api.post(
  '/platform/auth/login',
  { auth: 'public', limited: true, summary: 'Super Admin sign-in', body: z.object({ email, password: z.string().min(1).max(200) }).strict() },
  async ({ req, body }) => {
    /* A failed attempt is counted and recorded in a transaction of its own, which commits before the refusal. */
    const result = await withSystem(async (sys) => {
      const a = await one<{ id: string; name: string; email: string; password_hash: string; status: string; locked: boolean }>(
        `SELECT id, name, email, password_hash, status, (locked_until IS NOT NULL AND locked_until > now()) AS locked
         FROM platform_admins WHERE email = $1 FOR UPDATE`,
        [body.email],
        sys,
      );
      const match = await passwordMatches(body.password, a?.password_hash);
      if (!a || a.status !== 'ACTIVE' || a.locked || !match) {
        if (a && !a.locked) await loginAttempt(sys, a.id, false);
        await audit(sys, req, { projectId: null, action: 'platform.login_failed', resource: 'platform_admin', resourceId: a?.id ?? null, actor: { kind: 'PLATFORM', id: a?.id ?? null } });
        return { error: a?.locked ? 'Too many failed attempts. Try again later.' : WRONG } as const;
      }
      await loginAttempt(sys, a.id, true);
      const s = await one<{ id: string }>(
        `INSERT INTO platform_sessions (admin_id, expires_at, ip, user_agent)
         VALUES ($1, now() + make_interval(mins => $2), $3, $4) RETURNING id`,
        [a.id, Math.round(config.platformSessionHours * 60), req.ip ?? null, req.header('user-agent')?.slice(0, 300) ?? null],
        sys,
      );
      const { token, expiresAt } = signToken('platform', { sub: a.id, sid: s!.id }, config.platformSessionHours);
      await audit(sys, req, { projectId: null, action: 'platform.login', resource: 'platform_admin', resourceId: a.id, actor: platformActor(a) });
      return { token, expiresAt, admin: { id: a.id, name: a.name, email: a.email } };
    });
    if ('error' in result) throw AppError.unauthorized(result.error);
    return ok(result, 'Signed in');
  },
);

api.post('/platform/auth/logout', { auth: 'platform', summary: 'Sign out' }, async ({ db, admin }) => {
  await db.query(`UPDATE platform_sessions SET revoked_at = now() WHERE id = $1`, [admin.sessionId]);
  return ok(null, 'Signed out');
});

api.get('/platform/auth/me', { auth: 'platform', summary: 'The signed-in Super Admin' }, async ({ admin }) =>
  ok({ id: admin.id, name: admin.name, email: admin.email }),
);

api.post(
  '/platform/auth/password',
  { auth: 'platform', limited: true, summary: 'Change own password', body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }).strict() },
  async ({ db, admin, body, req }) => {
    const row = await one<{ password_hash: string }>(`SELECT password_hash FROM platform_admins WHERE id = $1`, [admin.id], db);
    if (!(await passwordMatches(body.currentPassword, row?.password_hash))) throw AppError.validation([{ field: 'body.currentPassword', message: 'Current password is not correct' }]);
    await db.query(`UPDATE platform_admins SET password_hash = $2 WHERE id = $1`, [admin.id, await hashPassword(body.newPassword)]);
    await db.query(`UPDATE platform_sessions SET revoked_at = now() WHERE admin_id = $1 AND id <> $2 AND revoked_at IS NULL`, [admin.id, admin.sessionId]);
    await audit(db, req, { projectId: null, action: 'platform.password_changed', resource: 'platform_admin', resourceId: admin.id, actor: platformActor(admin) });
    return ok(null, 'Password changed');
  },
);

/* ---------------------------------------------------------------------------------------------------- dashboard */

api.get('/platform/dashboard', { auth: 'platform', summary: 'Platform totals' }, async ({ db }) => {
  const totals = await one(
    `SELECT (SELECT count(*) FROM projects) AS projects,
            (SELECT count(*) FROM projects WHERE status = 'ACTIVE' AND (expires_at IS NULL OR expires_at > now())) AS active_projects,
            (SELECT count(*) FROM projects WHERE status <> 'ACTIVE' OR (expires_at IS NOT NULL AND expires_at <= now())) AS inactive_projects,
            (SELECT count(*) FROM forms WHERE state = 'PUBLISHED') AS published_forms,
            (SELECT count(*) FROM applications WHERE status = 'SUBMITTED' AND deleted_at IS NULL) AS submissions,
            (SELECT count(*) FROM applications WHERE status = 'DRAFT' AND deleted_at IS NULL) AS drafts,
            (SELECT count(*) FROM users WHERE status = 'ACTIVE') AS staff_users,
            (SELECT count(*) FROM applications WHERE status = 'SUBMITTED' AND submitted_at > now() - interval '7 days') AS submissions_7d`,
    [],
    db,
  );
  const top = await rows(
    `SELECT p.id, p.name, p.code, p.status,
            count(a.id) FILTER (WHERE a.status = 'SUBMITTED' AND a.deleted_at IS NULL) AS submissions,
            count(a.id) FILTER (WHERE a.status = 'DRAFT' AND a.deleted_at IS NULL) AS drafts,
            max(a.updated_at) AS last_activity
     FROM projects p LEFT JOIN applications a ON a.project_id = p.id
     GROUP BY p.id ORDER BY submissions DESC, p.name LIMIT 10`,
    [],
    db,
  );
  return ok({ totals, topProjects: top });
});

/* ----------------------------------------------------------------------------------------------------- projects */

const projectBody = z
  .object({
    name: text('Project name', 150),
    code,
    slug: projectSlug.optional(),
    description: optionalText('Description', 2000),
    status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
    timezone: timezone.default(env.APP_TIMEZONE),
    maxSubmissions: limit,
    maxUsers: limit,
    maxStorageMb: limit,
    subscriptionPlan: optionalText('Subscription plan', 60),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    admin: adminInput,
  })
  .strict();

api.get('/platform/slug-suggestion', { auth: 'platform', summary: 'Suggest a public path from a name', query: z.object({ name: z.string().max(150) }) }, async ({ db, query }) => {
  const base = suggestSlug(query.name);
  let slug = base;
  for (let i = 2; i < 50; i++) {
    const taken = await one(`SELECT 1 FROM project_slugs WHERE slug = $1`, [slug], db);
    if (!taken) break;
    slug = `${base.slice(0, 56)}-${i}`;
  }
  return ok({ slug });
});

const projectsQuery = listQuery(['created_at', 'name', 'code', 'status'] as const).extend({ status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional() });

api.get('/platform/projects', { auth: 'platform', summary: 'Projects with their usage', query: projectsQuery }, async ({ db, query }) => {
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.search) {
    params.push(contains(query.search));
    where.push(`(p.name ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.slug ILIKE $${params.length})`);
  }
  if (query.status) {
    params.push(query.status);
    where.push(`p.status = $${params.length}`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM projects p ${w}`, params, db))!.n;
  const list = await rows<{ id: string }>(
    `SELECT p.id, p.code, p.name, p.slug, p.status, p.timezone, p.expires_at, p.subscription_plan, p.max_submissions, p.max_users,
            p.max_storage_mb, p.storage_bytes, p.created_at, (p.expires_at IS NOT NULL AND p.expires_at <= now()) AS expired
     FROM projects p ${w} ORDER BY p.${query.sortBy} ${query.sortOrder}, p.id LIMIT ${query.limit} OFFSET ${offset(query)}`,
    params,
    db,
  );
  const stats = await projectStats(db, list.map((p) => p.id));
  const byId = new Map(stats.map((s) => [s.project_id, s]));
  return ok(
    list.map((p) => ({ ...p, stats: byId.get(p.id) ?? null })),
    'Projects',
    pageMeta(query, total),
  );
});

api.post('/platform/projects', { auth: 'platform', summary: 'Create a project with its first administrator', body: projectBody, status: 201 }, async ({ db, admin, body, req }) => {
  const slug = body.slug ?? suggestSlug(body.name);
  const projectId = await createProject(
    db,
    {
      name: body.name,
      code: body.code,
      slug,
      description: body.description,
      status: body.status,
      timezone: body.timezone,
      maxSubmissions: body.maxSubmissions,
      maxUsers: body.maxUsers,
      maxStorageMb: body.maxStorageMb,
      subscriptionPlan: body.subscriptionPlan,
      expiresAt: body.expiresAt,
    },
    admin.id,
  );
  const roleId = await projectAdminRoleId(db, projectId);
  const member = await addMember(db, projectId, body.name, body.admin, [roleId], null);
  await audit(db, req, {
    projectId,
    action: 'project.created',
    resource: 'project',
    resourceId: projectId,
    actor: platformActor(admin),
    details: { code: body.code, slug, adminUserId: member.userId, adminMode: body.admin.mode, existingUser: !member.created },
  });
  return created({ id: projectId, slug, admin: { userId: member.userId, existingUser: !member.created, inviteUrl: member.inviteUrl } }, 'Project created');
});

async function projectDetail(db: Db, id: string) {
  const p = await one<Record<string, unknown>>(
    `SELECT id, code, name, slug, description, status, timezone, max_submissions, max_users, max_storage_mb, storage_bytes,
            subscription_plan, expires_at, created_at, updated_at, (expires_at IS NOT NULL AND expires_at <= now()) AS expired
     FROM projects WHERE id = $1`,
    [id],
    db,
  );
  if (!p) throw AppError.notFound('Project not found');
  const [stats] = await projectStats(db, [id]);
  const admins = await rows(
    `SELECT u.id AS user_id, u.name, u.email, u.status AS user_status, m.status AS membership_status, u.last_login_at
     FROM project_memberships m JOIN users u ON u.id = m.user_id
     JOIN membership_roles mr ON mr.membership_id = m.id JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
     WHERE m.project_id = $1 ORDER BY u.name`,
    [id],
    db,
  );
  const aliases = await rows(`SELECT slug, is_primary, created_at FROM project_slugs WHERE project_id = $1 ORDER BY is_primary DESC, created_at`, [id], db);
  return { ...p, stats, admins, aliases };
}

api.get('/platform/projects/:id', { auth: 'platform', summary: 'A project with its statistics and administrators', params: idParams }, async ({ db, params }) =>
  ok(await projectDetail(db, params.id)),
);

api.patch(
  '/platform/projects/:id',
  {
    auth: 'platform',
    summary: 'Change a project (name, status, limits, subscription, public path)',
    params: idParams,
    body: z
      .object({
        name: text('Project name', 150).optional(),
        description: optionalText('Description', 2000),
        status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional(),
        timezone: timezone.optional(),
        slug: projectSlug.optional(),
        maxSubmissions: limit,
        maxUsers: limit,
        maxStorageMb: limit,
        subscriptionPlan: optionalText('Subscription plan', 60),
        expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const before = await one<Record<string, unknown>>(`SELECT name, status, slug, max_submissions, max_users, max_storage_mb, expires_at FROM projects WHERE id = $1 FOR UPDATE`, [params.id], db);
    if (!before) throw AppError.notFound('Project not found');
    const map: Record<string, string> = {
      name: 'name',
      description: 'description',
      status: 'status',
      timezone: 'timezone',
      maxSubmissions: 'max_submissions',
      maxUsers: 'max_users',
      maxStorageMb: 'max_storage_mb',
      subscriptionPlan: 'subscription_plan',
      expiresAt: 'expires_at',
    };
    const sets: string[] = [];
    const values: unknown[] = [params.id];
    for (const [k, col] of Object.entries(map)) {
      const v = (body as Record<string, unknown>)[k];
      if (v === undefined) continue;
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    }
    if (sets.length) await db.query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $1`, values);
    if (body.slug && body.slug !== before.slug) await changeProjectSlug(db, params.id, body.slug);
    const changed = Object.keys(body);
    const action = body.status && body.status !== before.status ? `project.${body.status.toLowerCase()}` : 'project.updated';
    await audit(db, req, { projectId: params.id, action, resource: 'project', resourceId: params.id, actor: platformActor(admin), details: { changed, statusBefore: before.status } });
    return ok(await projectDetail(db, params.id), 'Project updated');
  },
);

api.delete('/platform/projects/:id', { auth: 'platform', summary: 'Delete an empty project permanently', params: idParams }, async ({ db, admin, params, req }) => {
  await deleteProject(db, params.id);
  await audit(db, req, { projectId: null, action: 'project.deleted', resource: 'project', resourceId: params.id, actor: platformActor(admin) });
  return ok(null, 'Project deleted');
});

api.post(
  '/platform/projects/:id/admins',
  { auth: 'platform', summary: 'Add a project administrator', params: idParams, body: adminInput, status: 201 },
  async ({ db, admin, params, body, req }) => {
    const p = await one<{ name: string }>(`SELECT name FROM projects WHERE id = $1`, [params.id], db);
    if (!p) throw AppError.notFound('Project not found');
    const member = await addMember(db, params.id, p.name, body, [await projectAdminRoleId(db, params.id)], null);
    await audit(db, req, { projectId: params.id, action: 'project.admin_added', resource: 'user', resourceId: member.userId, actor: platformActor(admin), details: { mode: body.mode, existingUser: !member.created } });
    return created({ userId: member.userId, existingUser: !member.created, inviteUrl: member.inviteUrl }, 'Administrator added');
  },
);

/* A secure credential reset: an e-mailed one-time link (no password is shown or stored in clear); open sessions end. */
api.post(
  '/platform/projects/:id/admins/:userId/reset',
  { auth: 'platform', summary: "Send a project administrator a password reset link", params: z.object({ id: uuid(), userId: uuid() }) },
  async ({ db, admin, params, req }) => {
    const u = await one<{ id: string; name: string; email: string; status: string }>(
      `SELECT u.id, u.name, u.email, u.status FROM users u JOIN project_memberships m ON m.user_id = u.id AND m.project_id = $1
       JOIN membership_roles mr ON mr.membership_id = m.id JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
       WHERE u.id = $2`,
      [params.id, params.userId],
      db,
    );
    if (!u) throw AppError.notFound('Administrator not found');
    const kind = u.status === 'INVITED' ? 'INVITE' : 'RESET';
    const token = await issueUserToken(db, u.id, kind);
    const url = kind === 'INVITE' ? `${config.appUrl}/manage/accept-invite#token=${token}` : resetUrl(token);
    const p = await one<{ name: string }>(`SELECT name FROM projects WHERE id = $1`, [params.id], db);
    const mail = kind === 'INVITE' ? systemMail.invitation(u.email, u.name, p!.name, url) : systemMail.passwordReset(u.email, u.name, url);
    if (kind === 'RESET') await revokeUserSessions(db, u.id);
    db.afterCommit(() => sendMail(mail));
    await audit(db, req, { projectId: params.id, action: 'project.admin_credentials_reset', resource: 'user', resourceId: u.id, actor: platformActor(admin), details: { kind } });
    return ok({ sent: true, link: !config.smtp.host ? url : null }, kind === 'INVITE' ? 'Invitation sent again' : 'Reset link sent');
  },
);

/* The administrator assignments of a project: deactivate or reactivate one (the last active one is protected). */
api.patch(
  '/platform/projects/:id/admins/:userId',
  {
    auth: 'platform',
    summary: "Activate or deactivate a project administrator's membership",
    params: z.object({ id: uuid(), userId: uuid() }),
    body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const m = await one<{ id: string; status: string }>(
      `SELECT m.id, m.status FROM project_memberships m
       JOIN membership_roles mr ON mr.membership_id = m.id JOIN roles r ON r.id = mr.role_id AND r.system_key = 'project_admin'
       WHERE m.project_id = $1 AND m.user_id = $2 FOR UPDATE OF m`,
      [params.id, params.userId],
      db,
    );
    if (!m) throw AppError.notFound('Administrator not found');
    if (body.status === 'INACTIVE' && (await activeAdminCount(db, params.id, m.id)) === 0)
      throw AppError.conflict('The project must keep at least one active Project Administrator. Add another one first.');
    await db.query(`UPDATE project_memberships SET status = $2 WHERE id = $1`, [m.id, body.status]);
    await audit(db, req, {
      projectId: params.id,
      action: body.status === 'ACTIVE' ? 'project.admin_activated' : 'project.admin_deactivated',
      resource: 'membership',
      resourceId: m.id,
      actor: platformActor(admin),
      details: { userId: params.userId },
    });
    return ok(await projectDetail(db, params.id), 'Saved');
  },
);

/* ---------------------------------------------------------------------------------------------- platform settings */

/* How the platform presents itself: name, colours of the workspace and console, support, landing page. */
export const PLATFORM_DEFAULTS = {
  name: 'Forms Platform',
  tagline: 'Registrations, admissions and applications — configured, not coded',
  primaryColor: '#b5551c',
  accentColor: '#e88c2c',
  sidebarColor: '#3f1b06',
  supportEmail: null as string | null,
  supportPhone: null as string | null,
  landingHeadline: null as string | null,
  landingText: null as string | null,
  loginNote: null as string | null,
};
const platformSettings = z
  .object({
    name: text('Platform name', 80).optional(),
    tagline: optionalText('Tagline', 160),
    primaryColor: color('Main colour').optional(),
    accentColor: color('Accent colour').optional(),
    sidebarColor: color('Sidebar colour').optional(),
    supportEmail: email.nullable().optional(),
    supportPhone: optionalText('Support phone', 30),
    landingHeadline: optionalText('Landing page headline', 160),
    landingText: optionalText('Landing page text', 600),
    loginNote: optionalText('Note on the sign-in pages', 300),
  })
  .strict();

const readPlatform = async (db: Db) => {
  const row = await one<{ settings: Record<string, unknown> }>(`SELECT settings FROM platform_settings WHERE id`, [], db);
  return { ...PLATFORM_DEFAULTS, ...(row?.settings ?? {}) };
};

api.get('/public/platform', { auth: 'public', summary: 'Name, colours and support contact of the platform' }, async ({ db }) => ok(await readPlatform(db)));

api.put('/platform/settings', { auth: 'platform', summary: 'Change the platform settings', body: platformSettings }, async ({ db, admin, body, req }) => {
  const current = (await one<{ settings: Record<string, unknown> }>(`SELECT settings FROM platform_settings WHERE id FOR UPDATE`, [], db))?.settings ?? {};
  const next = Object.fromEntries(Object.entries({ ...current, ...body }).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  await db.query(`INSERT INTO platform_settings (id, settings, updated_by) VALUES (true, $1, $2) ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now(), updated_by = EXCLUDED.updated_by`, [JSON.stringify(next), admin.id]);
  await audit(db, req, { projectId: null, action: 'platform.settings_changed', resource: 'platform', resourceId: null, actor: platformActor(admin), details: { fields: Object.keys(body) } });
  return ok(await readPlatform(db), 'Platform settings saved');
});

/* ------------------------------------------------------------------------------------------ admins & platform audit */

api.get('/platform/admins', { auth: 'platform', summary: 'Super Admins' }, async ({ db }) =>
  ok(await rows(`SELECT id, name, email, status, last_login_at, created_at FROM platform_admins ORDER BY name`, [], db)),
);

api.post(
  '/platform/admins',
  { auth: 'platform', summary: 'Create a Super Admin', status: 201, body: z.object({ name: text('Name', 150), email, password: passwordSchema }).strict() },
  async ({ db, admin, body, req }) => {
    if (await one(`SELECT 1 FROM platform_admins WHERE email = $1`, [body.email], db)) throw AppError.conflict('A Super Admin with this e-mail exists.');
    const row = await one<{ id: string }>(`INSERT INTO platform_admins (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id`, [body.name, body.email, await hashPassword(body.password)], db);
    await audit(db, req, { projectId: null, action: 'platform.admin_created', resource: 'platform_admin', resourceId: row!.id, actor: platformActor(admin) });
    return created({ id: row!.id }, 'Super Admin created');
  },
);

api.patch(
  '/platform/admins/:id',
  { auth: 'platform', summary: 'Activate or deactivate a Super Admin', params: idParams, body: z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).strict() },
  async ({ db, admin, params, body, req }) => {
    if (params.id === admin.id && body.status === 'INACTIVE') throw AppError.conflict('You cannot deactivate yourself.');
    if (body.status === 'INACTIVE') {
      const others = await one<{ n: number }>(`SELECT count(*) AS n FROM platform_admins WHERE status = 'ACTIVE' AND id <> $1`, [params.id], db);
      if (!others?.n) throw AppError.conflict('The last active Super Admin cannot be deactivated.');
    }
    const r = await db.query(`UPDATE platform_admins SET status = $2 WHERE id = $1`, [params.id, body.status]);
    if (!r.rowCount) throw AppError.notFound('Super Admin not found');
    if (body.status === 'INACTIVE') await db.query(`UPDATE platform_sessions SET revoked_at = now() WHERE admin_id = $1 AND revoked_at IS NULL`, [params.id]);
    await audit(db, req, { projectId: null, action: `platform.admin_${body.status.toLowerCase()}`, resource: 'platform_admin', resourceId: params.id, actor: platformActor(admin) });
    return ok(null, 'Saved');
  },
);

api.get(
  '/platform/audit',
  { auth: 'platform', summary: 'Platform activity (actions of Super Admins)', query: listQuery(['created_at'] as const) },
  async ({ db, query }) => {
    const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM audit_logs WHERE actor_kind = 'PLATFORM'`, [], db))!.n;
    const list = await rows(
      `SELECT l.id, l.project_id, p.name AS project_name, l.actor_label, l.action, l.resource, l.resource_id, l.details, l.ip, l.created_at
       FROM audit_logs l LEFT JOIN projects p ON p.id = l.project_id
       WHERE l.actor_kind = 'PLATFORM' ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      [],
      db,
    );
    return ok(list, 'Activity', pageMeta(query, total));
  },
);
