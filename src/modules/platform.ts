import { z } from 'zod';
import { config } from '../config';
import { one, rows, withSystem, type Db } from '../db/pool';
import { env } from '../config/env';
import { Api } from '../http/api';
import { AppError } from '../http/errors';
import { created, ok } from '../http/respond';
import { activeAdminCount, addMember, issueUserToken, projectAdminRoleId, resetUrl } from '../identity/users';
import { endProjectSessions, endUserSessions, SESSION_END } from '../identity/security';
import { changeProjectSlug, createProject, deleteProject, projectStats } from '../identity/projects';
import { isTimeZone, utcToZoned, zonedToUtc } from '../lib/dates';
import { listQuery, offset, pageMeta, contains } from '../lib/paging';
import { hashPassword, passwordMatches, passwordSchema } from '../lib/passwords';
import { optionalRichText } from '../lib/rich-html';
import { projectSlug, RESERVED_SLUGS, suggestSlug } from '../lib/slug';
import { color, email, enteredPassword, idParams, localTime, optionalPhone, optionalText, personName, text, uuid } from '../lib/text';
import { signToken } from '../lib/tokens';
import { audit, platformActor, sameValue } from '../services/audit';
import { sendMail, systemMail } from '../services/mailer';
import { expiredSql, limitColumns, PLAN_JOIN, subscriptionOf, subscriptionsOn, unexpiredSql } from '../subscriptions/plans';

/*
 * The Platform Super Admin (/super-admin): a realm of its own, never a project membership, so project administrators cannot
 * grant themselves platform access. Super Admins manage projects and their first administrators and see aggregate numbers;
 * no endpoint here returns candidates' answers.
 */
export const platformApi = new Api('Platform');
const api = platformApi;

const timezone = z.string().refine(isTimeZone, 'Unknown time zone');
const limit = z.number().int().positive().max(100_000_000).nullable().optional();
/* The expiry as wall-clock time in the project's time zone (as form schedules are given), or as an ISO moment. */
const expiryFields = {
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  expiresLocal: localTime().nullable().optional(),
};
const FUTURE_EXPIRY = 'Choose a future expiry date and time';

/*
 * The expiry a request asks for: undefined = not given, null = no expiry. A new expiry must lie in the future; the one the
 * project has now may be sent back unchanged (an expired project can still be edited in its other fields).
 */
function requestedExpiry(body: { expiresAt?: string | null; expiresLocal?: string | null }, timeZone: string, current: Date | null = null): Date | null | undefined {
  if (body.expiresAt !== undefined && body.expiresLocal !== undefined)
    throw AppError.validation([{ field: 'body.expiresLocal', message: 'Send either expiresAt or expiresLocal' }]);
  const field = body.expiresLocal !== undefined ? 'body.expiresLocal' : 'body.expiresAt';
  let next: Date | null | undefined;
  if (body.expiresLocal !== undefined) next = body.expiresLocal === null ? null : zonedToUtc(body.expiresLocal, timeZone);
  else if (body.expiresAt !== undefined) next = body.expiresAt === null ? null : new Date(body.expiresAt);
  if (!next) return next;
  const unchanged =
    current !== null &&
    (body.expiresLocal ? utcToZoned(current, timeZone) === body.expiresLocal : current.getTime() === next.getTime());
  if (unchanged) return undefined;
  if (next.getTime() <= Date.now()) throw AppError.validation([{ field, message: FUTURE_EXPIRY }]);
  return next;
}

/* A plan to give a project: it exists and is active (an inactive or cancelled plan stays only with the projects that have it). */
async function choosablePlan(db: Db, planId: string, current: string | null = null) {
  const plan = await one<{ id: string; name: string; status: string; duration_days: number | null }>(
    `SELECT id, name, status, duration_days FROM subscription_plans WHERE id = $1`,
    [planId],
    db,
  );
  if (!plan) throw AppError.validation([{ field: 'body.planId', message: 'This plan does not exist' }]);
  if (plan.status !== 'ACTIVE' && plan.id !== current)
    throw AppError.validation([
      { field: 'body.planId', message: plan.status === 'INACTIVE' ? `The plan ${plan.name} is inactive: activate it or choose another plan` : `The plan ${plan.name} is cancelled: choose another plan` },
    ]);
  return plan;
}

/* When a subscription that starts now ends, by its plan (null: never). */
const planEnd = (durationDays: number | null, from = new Date()) => (durationDays ? new Date(from.getTime() + durationDays * 86_400_000) : null);

const adminInput = z
  .object({
    name: personName('Name', 150),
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
  { auth: 'public', limited: true, summary: 'Super Admin sign-in', body: z.object({ email, password: enteredPassword() }).strict() },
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
        /* Why it failed, for the activity list; never what was typed. */
        const reason = !a ? 'UNKNOWN_ACCOUNT' : a.locked ? 'LOCKED' : a.status !== 'ACTIVE' ? 'INACTIVE' : 'WRONG_PASSWORD';
        await audit(sys, req, { projectId: null, action: 'platform.login_failed', resource: 'platform_admin', resourceId: a?.id ?? null, actor: { kind: 'PLATFORM', id: a?.id ?? null }, details: { reason } });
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

/* `subscriptions`: whether subscription plans are switched on (off, the console shows no plans, expiry or limits). */
api.get('/platform/auth/me', { auth: 'platform', summary: 'The signed-in Super Admin' }, async ({ admin }) =>
  ok({ id: admin.id, name: admin.name, email: admin.email, subscriptions: subscriptionsOn() }),
);

api.post(
  '/platform/auth/password',
  { auth: 'platform', limited: true, summary: 'Change own password', body: z.object({ currentPassword: enteredPassword('Current password'), newPassword: passwordSchema }).strict() },
  async ({ db, admin, body, req }) => {
    const row = await one<{ password_hash: string }>(`SELECT password_hash FROM platform_admins WHERE id = $1`, [admin.id], db);
    if (!(await passwordMatches(body.currentPassword, row?.password_hash))) throw AppError.validation([{ field: 'body.currentPassword', message: 'Current password is not correct' }]);
    await db.query(`UPDATE platform_admins SET password_hash = $2 WHERE id = $1`, [admin.id, await hashPassword(body.newPassword)]);
    /* Every session ends, this one too: the console signs in again with the new password. */
    await db.query(`UPDATE platform_sessions SET revoked_at = now() WHERE admin_id = $1 AND revoked_at IS NULL`, [admin.id]);
    await audit(db, req, { projectId: null, action: 'platform.password_changed', resource: 'platform_admin', resourceId: admin.id, actor: platformActor(admin) });
    return ok(null, 'Password changed successfully. Please sign in with your new password.');
  },
);

/* ---------------------------------------------------------------------------------------------------- dashboard */

/*
 * The groups of projects the dashboard counts, as conditions on projects `p`. The project list filters by the same
 * conditions (scope), so a dashboard card opens exactly the projects it counted. While subscriptions are off nothing
 * expires: active and inactive go by the status alone, and no plan is expiring.
 */
const projectScopes = () =>
  ({
    active: `p.status = 'ACTIVE' AND ${unexpiredSql('p')}`,
    inactive: `(p.status <> 'ACTIVE' OR ${expiredSql('p')})`,
    expiring: subscriptionsOn() ? `p.plan_id IS NOT NULL AND p.expires_at > now() AND p.expires_at <= now() + interval '30 days'` : 'false',
  }) as const;

api.get('/platform/dashboard', { auth: 'platform', summary: 'Platform totals' }, async ({ db }) => {
  const PROJECT_SCOPES = projectScopes();
  const totals = await one(
    `SELECT (SELECT count(*) FROM projects) AS projects,
            (SELECT count(*) FROM projects p WHERE ${PROJECT_SCOPES.active}) AS active_projects,
            (SELECT count(*) FROM projects p WHERE ${PROJECT_SCOPES.inactive}) AS inactive_projects,
            (SELECT count(*) FROM forms WHERE state = 'PUBLISHED') AS published_forms,
            (SELECT count(*) FROM forms WHERE state = 'DRAFT') AS draft_forms,
            (SELECT count(*) FROM applications WHERE status = 'SUBMITTED' AND deleted_at IS NULL) AS submissions,
            (SELECT count(*) FROM applications WHERE status = 'DRAFT' AND deleted_at IS NULL) AS drafts,
            (SELECT count(*) FROM users WHERE status = 'ACTIVE') AS staff_users,
            (SELECT count(*) FROM applications WHERE status = 'SUBMITTED' AND submitted_at > now() - interval '7 days') AS submissions_7d,
            (SELECT count(*) FROM projects p WHERE ${PROJECT_SCOPES.expiring}) AS expiring_30d,
            (SELECT count(*) FROM subscription_plans WHERE status = 'ACTIVE') AS plans`,
    [],
    db,
  );
  const top = await rows(
    `SELECT p.id, p.name, p.code, p.status, ${expiredSql('p')} AS expired,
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
    /* Ignored: the code is generated (PRJ-0001, …). Still accepted, so a console that sends one keeps working. */
    code: z.string().max(100).optional(),
    slug: projectSlug.optional(),
    description: optionalRichText('Description', 2000),
    status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
    timezone: timezone.default(env.APP_TIMEZONE),
    maxSubmissions: limit,
    maxUsers: limit,
    maxStorageMb: limit,
    maxForms: limit,
    /* The subscription plan (null or left out: none, every module). Without an expiry, the plan's duration sets it. */
    planId: uuid('Plan').nullable().optional(),
    ...expiryFields,
    admin: adminInput,
  })
  .strict();

/* A path from a name that can be used as it is: neither reserved for the platform ("support" → "support-2") nor taken. */
async function freeSlug(db: Db, name: string): Promise<string> {
  const base = suggestSlug(name);
  let slug = base;
  for (let i = 2; i < 50; i++) {
    const taken = RESERVED_SLUGS.has(slug) || (await one(`SELECT 1 FROM project_slugs WHERE slug = $1`, [slug], db));
    if (!taken) break;
    slug = `${base.slice(0, 56)}-${i}`;
  }
  return slug;
}

api.get('/platform/slug-suggestion', { auth: 'platform', summary: 'Suggest a public path from a name', query: z.object({ name: z.string().max(150) }) }, async ({ db, query }) =>
  ok({ slug: await freeSlug(db, query.name) }),
);

/*
 * The status of a project as the console shows it, exactly one each. Inactive and archived are set by a Super Admin and
 * win over the expiry; an active project whose expiry has passed is expired (closed until renewed). ACTIVE is the
 * dashboard's active scope; EXPIRED, INACTIVE and ARCHIVED together are its inactive scope.
 */
const projectStatuses = () =>
  ({
    ACTIVE: projectScopes().active,
    EXPIRED: `p.status = 'ACTIVE' AND ${expiredSql('p')}`,
    INACTIVE: `p.status = 'INACTIVE'`,
    ARCHIVED: `p.status = 'ARCHIVED'`,
  }) as const;

const projectsQuery = listQuery(['created_at', 'name', 'code', 'status'] as const).extend({
  /* ACTIVE: active and not expired; EXPIRED: active but past its expiry; INACTIVE and ARCHIVED whatever the expiry. */
  status: z.enum(['ACTIVE', 'EXPIRED', 'INACTIVE', 'ARCHIVED']).optional(),
  /* One of the groups the dashboard counts (active and not expired, inactive or expired, plan expiring in 30 days). */
  scope: z.enum(['active', 'inactive', 'expiring']).optional(),
  /* A subscription plan's id, or "none": the projects without a plan. */
  planId: z.union([z.literal('none'), uuid('Plan')]).optional(),
});

api.get('/platform/projects', { auth: 'platform', summary: 'Projects with their usage', query: projectsQuery }, async ({ db, query }) => {
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.search) {
    params.push(contains(query.search));
    where.push(`(p.name ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.slug ILIKE $${params.length})`);
  }
  /* Fixed conditions, chosen by an enum: no client text reaches the SQL. */
  if (query.status) where.push(`(${projectStatuses()[query.status]})`);
  if (query.scope) where.push(`(${projectScopes()[query.scope]})`);
  if (query.planId === 'none') where.push('p.plan_id IS NULL');
  else if (query.planId) {
    params.push(query.planId);
    where.push(`p.plan_id = $${params.length}`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await one<{ n: number }>(`SELECT count(*) AS n FROM projects p ${w}`, params, db))!.n;
  const list = await rows<{ id: string }>(
    `SELECT p.id, p.code, p.name, p.slug, p.status, p.timezone, p.expires_at, p.plan_id, sp.status AS plan_status, ${limitColumns()},
            p.storage_bytes, p.created_at, ${expiredSql('p')} AS expired
     FROM projects p ${PLAN_JOIN} ${w} ORDER BY p.${query.sortBy} ${query.sortOrder}, p.id LIMIT ${query.limit} OFFSET ${offset(query)}`,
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
  /* A path typed by the Super Admin is used as it is (refused when taken); without one, a free one is chosen. */
  const slug = body.slug ?? (await freeSlug(db, body.name));
  const plan = body.planId ? await choosablePlan(db, body.planId) : null;
  let expiresAt = requestedExpiry(body, body.timezone);
  if (expiresAt === undefined && plan) expiresAt = planEnd(plan.duration_days);
  const { id: projectId, code } = await createProject(
    db,
    {
      name: body.name,
      slug,
      description: body.description,
      status: body.status,
      timezone: body.timezone,
      maxSubmissions: body.maxSubmissions,
      maxUsers: body.maxUsers,
      maxStorageMb: body.maxStorageMb,
      maxForms: body.maxForms,
      planId: plan?.id ?? null,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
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
    details: { code, slug, plan: plan?.name ?? null, adminUserId: member.userId, adminMode: body.admin.mode, existingUser: !member.created },
  });
  return created({ id: projectId, code, slug, admin: { userId: member.userId, existingUser: !member.created, inviteUrl: member.inviteUrl } }, 'Project created');
});

async function projectDetail(db: Db, id: string) {
  const p = await one<Record<string, unknown>>(
    `SELECT id, code, name, slug, description, status, timezone, max_submissions, max_users, max_storage_mb, max_forms, storage_bytes,
            plan_id, plan_started_at, expires_at, created_at, updated_at, ${expiredSql('')} AS expired
     FROM projects WHERE id = $1`,
    [id],
    db,
  );
  if (!p) throw AppError.notFound('Project not found');
  /* The expiry also as wall-clock time of the project's time zone, the way the console edits it. */
  const expiresLocal = p.expires_at ? utcToZoned(p.expires_at as Date, p.timezone as string) : null;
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
  const subscription = await subscriptionOf(db, id);
  /* Reminder days passed together got one e-mail (for the nearest): one entry. */
  const reminders = await rows(
    `SELECT expires_at, min(days_before) AS days_before, sent_at, max(recipients) AS recipients FROM subscription_reminders
     WHERE project_id = $1 GROUP BY expires_at, sent_at ORDER BY sent_at DESC LIMIT 10`,
    [id],
    db,
  );
  return { ...p, expires_local: expiresLocal, stats, admins, aliases, subscription: { ...subscription, reminders } };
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
        description: optionalRichText('Description', 2000),
        status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional(),
        timezone: timezone.optional(),
        slug: projectSlug.optional(),
        maxSubmissions: limit,
        maxUsers: limit,
        maxStorageMb: limit,
        maxForms: limit,
        /* Another plan starts a new subscription: without an expiry, it lasts the plan's duration from now. null: no plan. */
        planId: uuid('Plan').nullable().optional(),
        ...expiryFields,
      })
      .strict(),
  },
  async ({ db, admin, params, body, req }) => {
    const before = await one<{
      name: string;
      description: string | null;
      status: string;
      slug: string;
      timezone: string;
      expires_at: Date | null;
      plan_id: string | null;
      max_submissions: number | null;
      max_users: number | null;
      max_storage_mb: number | null;
      max_forms: number | null;
    }>(
      `SELECT name, description, status, slug, timezone, expires_at, plan_id, max_submissions, max_users, max_storage_mb, max_forms
       FROM projects WHERE id = $1 FOR UPDATE`,
      [params.id],
      db,
    );
    if (!before) throw AppError.notFound('Project not found');
    let expiresAt = requestedExpiry(body, body.timezone ?? before.timezone, before.expires_at);
    const planChanged = body.planId !== undefined && body.planId !== before.plan_id;
    const plan = planChanged && body.planId ? await choosablePlan(db, body.planId, before.plan_id) : null;
    if (planChanged && plan && expiresAt === undefined) expiresAt = planEnd(plan.duration_days);
    const map: Record<string, string> = {
      name: 'name',
      description: 'description',
      status: 'status',
      timezone: 'timezone',
      maxSubmissions: 'max_submissions',
      maxUsers: 'max_users',
      maxStorageMb: 'max_storage_mb',
      maxForms: 'max_forms',
    };
    const sets: string[] = [];
    const values: unknown[] = [params.id];
    for (const [k, col] of Object.entries(map)) {
      const v = (body as Record<string, unknown>)[k];
      if (v === undefined) continue;
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    }
    if (expiresAt !== undefined) {
      values.push(expiresAt);
      sets.push(`expires_at = $${values.length}`);
    }
    if (planChanged) {
      values.push(plan?.id ?? null);
      sets.push(`plan_id = $${values.length}`, `plan_started_at = ${plan ? 'now()' : 'NULL'}`);
    }
    if (sets.length) await db.query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $1`, values);
    if (body.slug && body.slug !== before.slug) await changeProjectSlug(db, params.id, body.slug);
    /* The form sends every field: the activity list names only those whose value changed. */
    const was: Record<string, unknown> = {
      name: before.name,
      description: before.description,
      status: before.status,
      timezone: before.timezone,
      slug: before.slug,
      maxSubmissions: before.max_submissions,
      maxUsers: before.max_users,
      maxStorageMb: before.max_storage_mb,
      maxForms: before.max_forms,
      planId: before.plan_id,
    };
    const expiryChanged = expiresAt !== undefined && (expiresAt?.getTime() ?? null) !== (before.expires_at?.getTime() ?? null);
    const changed = Object.keys(body).filter((k) => k in was && !sameValue(was[k], (body as Record<string, unknown>)[k]));
    if (expiryChanged) changed.push('expiresAt');
    const action = body.status && body.status !== before.status ? `project.${body.status.toLowerCase()}` : planChanged ? 'project.plan_changed' : 'project.updated';
    await audit(db, req, {
      projectId: params.id,
      action,
      resource: 'project',
      resourceId: params.id,
      actor: platformActor(admin),
      details: {
        changed,
        statusBefore: before.status,
        ...(planChanged ? { planBefore: before.plan_id, plan: plan?.name ?? null } : {}),
        ...(expiryChanged ? { expiresBefore: before.expires_at, expiresAt } : {}),
      },
    });
    return ok(await projectDetail(db, params.id), 'Project updated');
  },
);

api.delete('/platform/projects/:id', { auth: 'platform', summary: 'Delete an empty project permanently', params: idParams }, async ({ db, admin, params, req }) => {
  /* The project's name is kept in the record: the project itself is gone. */
  const gone = await one<{ name: string; code: string }>(`SELECT name, code FROM projects WHERE id = $1`, [params.id], db);
  await deleteProject(db, params.id);
  await audit(db, req, { projectId: null, action: 'project.deleted', resource: 'project', resourceId: params.id, actor: platformActor(admin), details: gone ? { name: gone.name, code: gone.code } : undefined });
  return ok(null, 'Project deleted');
});

/*
 * Renew the subscription: it ends `expiresLocal` when given, otherwise one plan duration after its current end (or after
 * now, when it has ended already). A renewed subscription is reminded again before its new end. A cancelled plan is not
 * renewed: the project gets another plan instead.
 */
api.post(
  '/platform/projects/:id/subscription/renew',
  { auth: 'platform', summary: "Renew a project's subscription", params: idParams, body: z.object(expiryFields).strict() },
  async ({ db, admin, params, body, req }) => {
    const p = await one<{ timezone: string; expires_at: Date | null; plan_id: string | null; duration_days: number | null; plan_name: string | null; plan_status: string | null }>(
      `SELECT p.timezone, p.expires_at, p.plan_id, sp.duration_days, sp.name AS plan_name, sp.status AS plan_status FROM projects p ${PLAN_JOIN} WHERE p.id = $1 FOR UPDATE OF p`,
      [params.id],
      db,
    );
    if (!p) throw AppError.notFound('Project not found');
    if (!p.plan_id) throw AppError.conflict('This project has no plan: choose a plan first.');
    if (p.plan_status === 'CANCELLED') throw AppError.conflict(`The plan ${p.plan_name} is cancelled and cannot be renewed: give the project another plan.`);
    let expiresAt = requestedExpiry(body, p.timezone);
    if (expiresAt === undefined) {
      if (!p.duration_days) throw AppError.validation([{ field: 'body.expiresLocal', message: `The plan ${p.plan_name} has no duration: choose the new expiry` }]);
      const from = p.expires_at && p.expires_at.getTime() > Date.now() ? p.expires_at : new Date();
      expiresAt = planEnd(p.duration_days, from);
    }
    await db.query(`UPDATE projects SET expires_at = $2 WHERE id = $1`, [params.id, expiresAt]);
    await audit(db, req, { projectId: params.id, action: 'project.subscription_renewed', resource: 'project', resourceId: params.id, actor: platformActor(admin), details: { from: p.expires_at, to: expiresAt } });
    return ok(await projectDetail(db, params.id), 'Subscription renewed');
  },
);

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
    if (kind === 'RESET') await endUserSessions(db, u.id, SESSION_END.PASSWORD_RESET);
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
    /* Their sessions in this project end at once (sessions in their other projects go on). */
    if (body.status === 'INACTIVE') await endProjectSessions(db, params.userId, params.id, SESSION_END.ACCESS_REMOVED);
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
  primaryColor: '#4f46e5',
  accentColor: '#0284c7',
  sidebarColor: '#1e1b4b',
  /* The Super Admin console's sidebar: white (LIGHT) or in the sidebar colour (COLOURED). */
  consoleTheme: 'LIGHT' as 'LIGHT' | 'COLOURED',
  /* The project workspace's sidebar, the same choice. */
  workspaceTheme: 'LIGHT' as 'LIGHT' | 'COLOURED',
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
    consoleTheme: z.enum(['LIGHT', 'COLOURED']).optional(),
    workspaceTheme: z.enum(['LIGHT', 'COLOURED']).optional(),
    supportEmail: email.nullable().optional(),
    supportPhone: optionalPhone('Support phone', 'Enter a valid support phone number'),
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
  /* The page sends every field: the activity list names only those whose value changed (a default counts as set). */
  const was: Record<string, unknown> = { ...PLATFORM_DEFAULTS, ...current };
  const now: Record<string, unknown> = { ...PLATFORM_DEFAULTS, ...next };
  const fields = Object.keys(body).filter((k) => !sameValue(was[k], now[k]));
  await audit(db, req, { projectId: null, action: 'platform.settings_changed', resource: 'platform', resourceId: null, actor: platformActor(admin), details: { fields } });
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

/* The kinds of activity the list filters by (the page offers the same ones). */
const ACTIVITY_KINDS = {
  signins: `l.action IN ('platform.login', 'platform.login_failed', 'platform.password_changed')`,
  failed: `l.action = 'platform.login_failed'`,
  projects: `l.action LIKE 'project.%' AND l.action NOT LIKE 'project.admin\\_%'`,
  project_admins: `l.action LIKE 'project.admin\\_%'`,
  plans: `l.action LIKE 'plan.%'`,
  super_admins: `l.action LIKE 'platform.admin\\_%'`,
  settings: `l.action = 'platform.settings_changed'`,
  people: `(l.action LIKE 'people.%' OR (l.action = 'document.opened' AND l.details->>'from' = 'people'))`,
} as const;

/*
 * Each record with the names of what it is about, as they are now: the Super Admin, administrator or plan it concerns,
 * a new project's first administrator, and the plan a project had before. A name recorded in the details (a deleted
 * plan or project) is in the details.
 */
const ACTIVITY_FROM = `
  FROM audit_logs l
  LEFT JOIN projects p ON p.id = l.project_id
  LEFT JOIN platform_admins pa ON l.resource = 'platform_admin' AND pa.id::text = l.resource_id
  LEFT JOIN users u ON u.id::text = CASE l.resource WHEN 'user' THEN l.resource_id WHEN 'membership' THEN l.details->>'userId' END
  LEFT JOIN subscription_plans sp ON l.resource = 'subscription_plan' AND sp.id::text = l.resource_id
  LEFT JOIN users au ON l.action = 'project.created' AND au.id::text = l.details->>'adminUserId'
  LEFT JOIN subscription_plans pb ON pb.id::text = l.details->>'planBefore'`;

api.get(
  '/platform/audit',
  {
    auth: 'platform',
    summary: 'Platform activity (actions of Super Admins), newest first; by kind, Super Admin, time and text',
    query: listQuery(['created_at'] as const).extend({
      kind: z.enum(Object.keys(ACTIVITY_KINDS) as [keyof typeof ACTIVITY_KINDS, ...(keyof typeof ACTIVITY_KINDS)[]]).optional(),
      adminId: uuid('Super Admin').optional(),
      /* From (inclusive) and to (exclusive): moments, so the page decides in which time zone a day starts. */
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    }),
  },
  async ({ db, query }) => {
    const where = [`l.actor_kind = 'PLATFORM'`];
    const params: unknown[] = [];
    if (query.kind) where.push(`(${ACTIVITY_KINDS[query.kind]})`);
    if (query.adminId) {
      /* A failed sign-in has no one signed in: it counts for the account it was tried on. */
      params.push(query.adminId);
      where.push(`(l.actor_id = $${params.length} OR (l.action = 'platform.login_failed' AND l.resource_id = $${params.length}::text))`);
    }
    if (query.from) {
      params.push(query.from);
      where.push(`l.created_at >= $${params.length}`);
    }
    if (query.to) {
      params.push(query.to);
      where.push(`l.created_at < $${params.length}`);
    }
    if (query.search) {
      params.push(contains(query.search));
      const n = `$${params.length}`;
      where.push(
        `(l.actor_label ILIKE ${n} OR p.name ILIKE ${n} OR p.code ILIKE ${n} OR pa.name ILIKE ${n} OR pa.email ILIKE ${n} OR u.name ILIKE ${n} OR u.email ILIKE ${n}
          OR sp.name ILIKE ${n} OR l.details->>'name' ILIKE ${n} OR l.ip ILIKE ${n})`,
      );
    }
    const w = where.join(' AND ');
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n ${ACTIVITY_FROM} WHERE ${w}`, params, db))!.n;
    const list = await rows(
      `SELECT l.id, l.project_id, p.name AS project_name, l.actor_id, l.actor_label, l.action, l.resource, l.resource_id, l.details, l.ip, l.user_agent, l.created_at,
              COALESCE(pa.name, u.name, sp.name) AS target_name, COALESCE(pa.email, u.email) AS target_email,
              au.name AS admin_name, au.email AS admin_email, pb.name AS plan_before_name
       ${ACTIVITY_FROM}
       WHERE ${w} ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit} OFFSET ${offset(query)}`,
      params,
      db,
    );
    return ok(list, 'Activity', pageMeta(query, total));
  },
);
